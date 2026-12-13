import { randomUUID } from "node:crypto";
import {
  accessReply,
  accessResult,
  unanswered,
  unavailable,
  type Asked,
} from "./access-reply.ts";
import { nonEmptyText } from "./actions.ts";
import { SESSION_HEARTBEAT_EVENTS } from "./coordination-rules.ts";
import { callKey } from "./decision-report.ts";
import { callerCandidate } from "./hook-caller.ts";
import { MAIN_AGENT as SESSION_AGENT } from "./runs.ts";
import { dispatchEnd } from "./host-dispatch.ts";
import { dispatchValues, fullOnMachine } from "./hook-run-limit.ts";
import { combined } from "./limit-values.ts";
import { sharedCalls, type SharedCallsSent } from "./shared-calls.ts";
import type { PolicyDocument } from "./policies.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import { policyRefusal } from "./hook-policy-error.ts";
import { parseEvent } from "./local-hook.ts";
import { runKey, type Environment } from "./run-key.ts";
import { currentKeys } from "./hook-keys.ts";
import { sharedKeys, type KeyDeclarations } from "./keys.ts";
import { sessionRef } from "./session-ref.ts";
import type { WatchedDenial } from "./run-watched.ts";
import type { HostDenial } from "./host-denial.ts";
import { ask, reachRef, Unanswered, type Reach } from "./hook-unreachable.ts";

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

/**
 * Where a call is: its run, its session's hash, the heartbeat event and the
 * run's keys declared `share: cloud`, each as `key.<name>`.
 */
type Place = {
  run?: string;
  session?: string;
  event?: string;
  [key: `key.${string}`]: string;
  /** Digests of a dispatch's brief fields that limits count by. */
  [field: `brief.${string}`]: string;
  /** "1" on a call that starts a dispatch a limit counts. */
  dispatch?: "1";
  /** "1" on a SessionStart that resumes the session in a new process. */
  resume?: "1";
} & SharedCallsSent;

/** What the access check lets a call do, and what it says of it. */
type Accessed = {
  caller?: string;
  accessRefusal?: string;
  accessDenial?: HostDenial;
  /** A run limit that only warns is full: said, never refused. */
  accessWarning?: string;
  /** Watched: the full run limit the call goes ahead past. */
  watchedDenial?: WatchedDenial;
  pausedAgents?: string[];
  admission?: { id: string; call: string };
  /**
   * Unanswered, the call goes ahead past these entries marked
   * `unreachable: allow`: present (maybe empty) only then.
   */
  unanswered?: string[];
  /** The control plane may hold a place for this call's limits. */
  mayHold?: true;
};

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
    timeoutMs = ACCESS_TIMEOUT_MS,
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
      return {
        accessRefusal: `Nodrail: the run for this call couldn't be named (${(error as Error).message}), so whether it is stopped is unknown and this call is blocked.`,
      };
    }
    // A run is counted by its session: without one it can't take a slot.
    if (runLimited && !place.session) return { accessRefusal: unplaced };
    return checkAccess(config, settings, {
      call,
      agent,
      place,
      reach,
      watch,
      calls,
      timeoutMs,
    });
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

/** How long the access check may take. */
const ACCESS_TIMEOUT_MS = 3_000;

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
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const run = runKey(cwd, session, env, { pin: false });
  if (!run) return {};
  // Only keys declared `share: cloud` leave the machine.
  const shared = sharedKeys(currentKeys(cwd, run, env, keys), keys);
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

/**
 * Asks, and reads the answer. `mayHold`: the control plane said it counted
 * the call, or may have before its answer was lost.
 */
async function checkAccess(
  config: RemoteConfig,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    call,
    agent,
    place,
    reach,
    watch,
    calls,
    timeoutMs,
  }: {
    call: string;
    agent?: string;
    place: Place;
    reach: Reach | null;
    watch: boolean;
    calls: Asked;
    timeoutMs: number;
  },
): Promise<Accessed> {
  const query = new URLSearchParams({
    call,
    policy_digest: settings.policy_digest,
    workspace_revision: settings.workspace_revision,
    ...(agent ? { agent } : {}),
    ...place,
  });
  const sent = Date.now();
  const held = { mayHold: true as const };
  const lost = calls.limits.length ? held : {};
  let response: Response;
  try {
    response = await ask(
      reach,
      (signal) =>
        (config.fetch ?? fetch)(
          `${config.url}/api/v1/runtime/access?${query}`,
          {
            headers: { authorization: `Bearer ${config.token}` },
            cache: "no-store",
            redirect: "error",
            signal,
          },
        ),
      {
        timeoutMs,
        // Giving a place back waits too little to say it can't be reached.
        timeoutOpens: timeoutMs === ACCESS_TIMEOUT_MS,
      },
    );
  } catch (error) {
    return error instanceof Unanswered
      ? { ...unanswered(reach, { agent, run: place.run, calls }), ...lost }
      : { accessRefusal: unavailable, ...lost };
  }
  try {
    if (!response.ok)
      return { accessRefusal: (await policyRefusal(response)) ?? unavailable };
    const reply = accessReply.parse(await response.json());
    const result = accessResult(reply, settings, {
      call,
      run: place.run ?? null,
      watch,
      calls,
    });
    // A full run limit stops neither the run nor its agent; another
    // project's credential says nothing about either.
    if (reach && agent)
      reach.told(
        reachRef(place.run, agent),
        !reply.run_stopped && !reply.paused && "caller" in result,
        sent,
      );
    return reply.calls_counted?.length ? { ...result, ...held } : result;
  } catch {
    return { accessRefusal: unavailable, ...lost };
  }
}
