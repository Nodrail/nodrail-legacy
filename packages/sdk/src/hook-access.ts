import { randomUUID } from "node:crypto";
import {
  ACCESS_TIMEOUT_MS,
  checkAccess,
  type Accessed,
  type Checked,
  type Place,
} from "./access-check.ts";
import type { Asked } from "./access-reply.ts";
import { nonEmptyText } from "./actions.ts";
import {
  countedByServer,
  countsCalls,
  limitCount,
  SESSION_HEARTBEAT_EVENTS,
} from "./coordination-rules.ts";
import { callKey } from "./decision-report.ts";
import { callerCandidate } from "./hook-caller.ts";
import { hookTimeLeft } from "./hook-guard.ts";
import { MAIN_AGENT as SESSION_AGENT } from "./runs.ts";
import { dispatchEnd } from "./host-dispatch.ts";
import { dispatchValues, fullOnMachine } from "./hook-run-limit.ts";
import { combined } from "./limit-values.ts";
import { sharedCalls, type SharedCallsSent } from "./shared-calls.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import { recordWait } from "./record-wait.ts";
import { ledgerDirectory } from "./ledger.ts";
import { askWaiting } from "./shared-wait.ts";
import type { LimitWait } from "./run-waited.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import { parseEvent } from "./local-hook.ts";
import {
  asSent,
  callFolder,
  callRun,
  mayBeInTwoRuns,
  type Environment,
} from "./run-key.ts";
import { currentKeys } from "./hook-keys.ts";
import { sharedKeys, type KeyDeclarations } from "./keys.ts";
import { sessionRef } from "./session-ref.ts";
import type { Reach } from "./hook-unreachable.ts";

/**
 * Which host asks, the environment its run key is read from, and whether
 * the policy has run limits, which need every call's run.
 */
export type AccessHost = {
  host?: string;
  env?: Environment;
  runLimited?: boolean;
  /** The policy's declared keys: how a run's values are read. */
  keys?: Readonly<KeyDeclarations>;
  /** The policy, whose limits per brief field read a dispatch's brief. */
  document?: PolicyDocument;
  /** With entries marked `unreachable: allow`: what goes ahead unanswered. */
  reach?: Reach | null;
  /** The hook only watches: a full run limit is said, never refused. */
  watch?: boolean;
  now?: Date;
};
/** The hook events the control plane keeps a session's heartbeat by. */
const HEARTBEATS = new Set<unknown>([
  ...SESSION_HEARTBEAT_EVENTS,
  "PreToolUse",
  "SubagentStart",
]);

/** A run limit counts runs: a call whose run can't be named isn't let through. */
const unplaced =
  "Nodrail: this policy limits active runs, but this call's run can't be told (it has no session id or working folder, or git didn't answer), so it is blocked.";

export function accessChecks(
  config: RemoteConfig | null | undefined,
  settings: HookConnection | null,
  entry?: string,
  {
    host = "claude-code",
    env = process.env,
    runLimited = false,
    keys = {},
    document,
    reach = null,
    watch = false,
    now,
  }: AccessHost = {},
) {
  return async (
    stdin: string,
    {
      timeoutMs = ACCESS_TIMEOUT_MS,
      waits,
    }: {
      timeoutMs?: number;
      /** A call starting: a full limit's `wait` may hold it. */
      waits?: boolean;
    } = {},
  ): Promise<Accessed> => {
    if (!config || settings?.decide !== "cloud") return {};
    const event = parseEvent(stdin) ?? {};
    const agent = agentOf(event, entry);
    const call = callKey(host, event) ?? `${host}:${randomUUID()}`;
    let place: Place;
    let calls: Asked = { limits: [], answer: {} };
    try {
      place = runOf(event, env, keys);
      if (document)
        ({ place, calls } = countedBy(stdin, place, {
          document,
          host,
          env,
          now: now ?? new Date(),
        }));
    } catch (error) {
      // The run couldn't be named (git timed out, say): asked without it,
      // the control plane couldn't say it is stopped, so the call is blocked.
      return { accessRefusal: unnamed(error) };
    }
    // A run is counted by its session: without one it can't take a slot.
    if (runLimited && !place.session) return { accessRefusal: unplaced };
    const limits = covering(document, place, calls);
    // Not for limits that count runs: without an answer, a call goes ahead
    // only in a run let in within the last 30 seconds, which is counted.
    const counts = limits.some((limit) => limitCount(limit) !== "runs");
    const asking = { call, agent, place, reach, watch, calls, counts };
    const answer = settled(
      await askWaiting(
        (within = timeoutMs) =>
          checkAccess(config, settings, { ...asking, timeoutMs: within }),
        // Watched, a full limit refuses nothing, so nothing waits for it.
        waits ? limits : [],
      ),
      event,
      { place, env, host, now },
    );
    if (answer.accessRefusal) return answer;
    const there = runThere(event, { env, host, counted: place.run });
    return stoppedThere(answer, there, async (run) =>
      (
        await checkAccess(config, settings, {
          ...asking,
          place: { run },
          calls: { limits: [], answer: {} },
          counts: false,
          timeoutMs: Math.max(
            1,
            Math.min(timeoutMs, Math.floor(hookTimeLeft() - 1_000)),
          ),
        })
      ).say(null),
    );
  };
}

/**
 * The limits the control plane counts this call under: those that count
 * calls it matches, dispatches when it starts one, and any run or session.
 */
function covering(
  document: PolicyDocument | undefined,
  place: Place,
  { limits }: Asked,
) {
  if (!document) return [];
  const matched = new Set(limits.map(({ id }) => id));
  return runLimitsOf(document).filter((limit) => {
    if (!countedByServer(limit)) return false;
    if (countsCalls(limit)) return matched.has(limit.id);
    return limitCount(limit) !== "dispatches" || !!place.dispatch;
  });
}

/** What the last answer lets the call do, its wait recorded, if it waited. */
function settled(
  { tried, wait, cut }: Awaited<ReturnType<typeof askWaiting<Checked>>>,
  event: Record<string, unknown>,
  by: Parameters<typeof noteWait>[2],
): Accessed {
  const accessed = {
    ...tried.say(wait),
    // The look that was cut short may have taken a place.
    ...(cut ? { mayHold: true as const } : {}),
  };
  const note = wait && noteWait(event, wait, by);
  return note ? withNote(accessed, note) : accessed;
}

/** Records the wait in the call's run; what kept it from being, or null. */
function noteWait(
  event: Record<string, unknown>,
  wait: LimitWait,
  by: { place: Place; env: Environment; host: string; now?: Date },
) {
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  try {
    return recordWait(event, wait, {
      ledger: ledgerDirectory(cwd, by.env),
      run: by.place.run!,
      host: by.host,
      at: new Date((by.now ?? new Date()).getTime() + wait.waited_ms),
    });
  } catch {
    // No ledger to keep it in: the call's decision says so itself.
    return null;
  }
}

/** The decision, and beside it what wasn't recorded. */
function withNote(accessed: Accessed, note: string): Accessed {
  const said = accessed.accessRefusal ? "accessRefusal" : "accessWarning";
  return {
    ...accessed,
    [said]: [accessed[said], note].filter(Boolean).join("\n"),
  };
}

/**
 * The configured entry names the root session; without one it is the
 * session agent, as the local hook names it, which a Team without an entry
 * declares and lets start any member. An unnamed delegate has no declared
 * identity.
 */
const agentOf = (event: Record<string, unknown>, entry: string | undefined) =>
  callerCandidate(event) ??
  (event.agent_id ? undefined : (entry ?? SESSION_AGENT));

/** The place with what its limits count the event by: a dispatch, and its calls. */
function countedBy(
  stdin: string,
  place: Place,
  by: Parameters<typeof askedCalls>[1],
): { place: Place; calls: Asked } {
  const dispatch = dispatchValues(stdin, by);
  const { sent, calls } = askedCalls(parseEvent(stdin) ?? {}, by);
  return {
    place: {
      ...place,
      ...(dispatch.dispatch
        ? { ...dispatch.brief, dispatch: "1" as const }
        : {}),
      // With a session only: without one the control plane counts nothing.
      ...(place.session ? sent : {}),
    },
    calls,
  };
}

/**
 * What the access check says of calls, and the limits it asks for. One this
 * machine already refuses (a limit across it is full) asks for none, so no
 * place is taken for a call that won't run.
 */
function askedCalls(
  event: Record<string, unknown>,
  place: {
    document: PolicyDocument;
    host: string;
    env: Environment;
    now: Date;
  },
): { sent: SharedCallsSent & { event?: string }; calls: Asked } {
  const { sent, asked, answer } = sharedCalls(event, place);
  const full = asked.length ? fullOnMachine(event, place) : {};
  const refused = !!(answer.refusal ?? full.refusal);
  return {
    sent: {
      ...sent,
      ...(refused ? { calls: "" } : {}),
      // Its outcome is a sign of life, and counts nothing again.
      ...(sent.ended === "call"
        ? { event: String(event.hook_event_name) }
        : {}),
    },
    calls: {
      limits: refused ? [] : asked,
      answer: full.refusal ? combined([answer, full]) : answer,
    },
  };
}

/**
 * The answer, unless the call's other run, where it runs, is stopped. Asked
 * without a session, so it takes no place there.
 */
async function stoppedThere<T extends { accessRefusal?: string }>(
  answer: T,
  there: string | { accessRefusal: string } | null,
  ask: (run: string) => Promise<T>,
) {
  if (there === null) return answer;
  const stopped = typeof there === "string" ? await ask(there) : there;
  return stopped.accessRefusal
    ? { ...answer, accessRefusal: stopped.accessRefusal }
    : answer;
}

/** The run the call is in where it runs, when it is counted in another one. */
function runThere(
  event: Record<string, unknown>,
  {
    env,
    host,
    counted,
  }: { env: Environment; host: string; counted: string | undefined },
) {
  try {
    // Codex's sessions can also be in another run than the one their folder pins.
    if (host !== "codex" && !mayBeInTwoRuns(event, env)) return null;
    const run = callRun(asSent(event), env, { pin: false });
    return run === (counted ?? null) ? null : run;
  } catch (error) {
    return { accessRefusal: unnamed(error) };
  }
}

const unnamed = (error: unknown) =>
  `Nodrail: the run for this call couldn't be named (${(error as Error).message}), so whether it is stopped is unknown and this call is blocked.`;

/**
 * The call's run and session: the run's raw key, as the ledger names it
 * (never pinned from here), so the control plane can say whether the run is
 * stopped; with a session, its hash, so measured usage joins the run and the
 * session is kept among the active runs, and the hook event as its
 * heartbeat. None: the call is in no run; without a session only the run is
 * sent. Throws when the key can't be computed.
 */
function runOf(
  event: Record<string, unknown>,
  env: Environment,
  keys: Readonly<KeyDeclarations>,
): Place {
  const session = nonEmptyText(event.session_id);
  const run = callRun(event, env, { pin: false });
  if (!run) return {};
  // Only keys declared `share: cloud` leave the machine.
  const shared = sharedKeys(
    currentKeys(callFolder(event), run, env, keys),
    keys,
  );
  const named: Place = { run };
  for (const [name, value] of Object.entries(shared))
    named[`key.${name}`] = value;
  if (!session) return named;
  const name = event.hook_event_name;
  // A subagent's Stop ends no turn; a dispatch's outcome gives its place back.
  const beats =
    typeof name === "string" &&
    (HEARTBEATS.has(name) || dispatchEnd(event) !== null) &&
    !(name === "Stop" && event.agent_id !== undefined);
  return {
    ...named,
    session: sessionRef(session),
    ...(beats ? { event: name } : {}),
    // Resumed in a new process: what the earlier one dispatched is over.
    ...(name === "SessionStart" && event.source === "resume"
      ? { resume: "1" as const }
      : {}),
  };
}
