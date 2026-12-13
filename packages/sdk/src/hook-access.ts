import { randomUUID } from "node:crypto";
import { z } from "zod";
import { nonEmptyText } from "./actions.ts";
import {
  limitCount,
  runLimitCounts,
  runLimitReason,
  runLimitScope,
  SESSION_HEARTBEAT_EVENTS,
} from "./coordination-rules.ts";
import { callKey } from "./decision-report.ts";
import { callerCandidate } from "./hook-caller.ts";
import { MAIN_AGENT as SESSION_AGENT } from "./runs.ts";
import { dispatchEnd } from "./host-dispatch.ts";
import { dispatchValues, pastLimit } from "./hook-run-limit.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import { policyRefusal } from "./hook-policy-error.ts";
import { parseEvent } from "./local-hook.ts";
import { runKey, type Environment } from "./run-key.ts";
import { currentKeys } from "./hook-keys.ts";
import { sharedKeys, type KeyDeclarations } from "./keys.ts";
import { sessionRef } from "./session-ref.ts";
import { stopRefusal } from "./run-stop.ts";
import type { WatchedDenial } from "./run-watched.ts";
import { stopDenial, type HostDenial } from "./host-denial.ts";
import {
  ask,
  reachRef,
  Unanswered,
  unansweredReasons,
  type Reach,
} from "./hook-unreachable.ts";
import { unansweredRunLimits } from "./unreachable-entries.ts";

/** A full run limit, as the access check answers it. */
const fullLimit = z.object({
  id: z.string(),
  max: z.number().int().positive(),
  active: z.number().int().nonnegative(),
  across: runLimitScope,
  per: z.string().optional(),
  count: z.enum(runLimitCounts).optional(),
  value: z.string().optional(),
  holder: z
    .object({
      run: z.string().nullable(),
      idle_seconds: z.number().nonnegative(),
      expires_in_seconds: z.number().nonnegative(),
    })
    .optional(),
  missing_value: z.boolean().optional(),
});

const accessReply = z.object({
  agent: z.string().min(1),
  paused: z.boolean(),
  admission_id: z.string().optional(),
  paused_agents: z.array(z.string()).optional(),
  reason: z.string().optional(),
  workspace: z.string(),
  environment: z.string(),
  project_id: z.uuid().nullable(),
  /** The run named by `run`, when a person or a loop guard stopped it. */
  run_stopped: z
    .object({
      at: z.string(),
      reason: z.string().min(1),
      by: z.enum(["person", "guard"]),
      guard: z.string().optional(),
    })
    .nullable()
    .optional(),
  run_limit: fullLimit.nullable().optional(),
  /** A full run limit with `mode: warn`: the call goes ahead, told so. */
  run_limit_warning: fullLimit.nullable().optional(),
});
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
};
type AccessReply = z.infer<typeof accessReply>;

const unavailable =
  "Nodrail: fresh agent access status is unavailable, so this connected call is blocked. Restore connectivity to the control plane.";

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
  }: AccessHost = {},
) {
  return async (
    stdin: string,
  ): Promise<{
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
  }> => {
    if (!config || settings?.decide !== "cloud") return {};
    const event = parseEvent(stdin) ?? {};
    // The configured entry names the root session; without one it is the
    // session agent, as the local hook names it, which a Team without an
    // entry declares and lets start any member. An unnamed delegate has no
    // declared identity.
    const agent =
      callerCandidate(event) ??
      (event.agent_id ? undefined : (entry ?? SESSION_AGENT));
    const call = callKey(host, event) ?? `${host}:${randomUUID()}`;
    let place: Place;
    try {
      place = runOf(event, env, keys);
      if (document) {
        const dispatch = dispatchValues(stdin, { document, host });
        if (dispatch.dispatch)
          place = { ...place, ...dispatch.brief, dispatch: "1" };
      }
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
    });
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

async function checkAccess(
  config: RemoteConfig,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    call,
    agent,
    place,
    reach,
    watch,
  }: {
    call: string;
    agent?: string;
    place: Place;
    reach: Reach | null;
    watch: boolean;
  },
) {
  const query = new URLSearchParams({
    call,
    policy_digest: settings.policy_digest,
    workspace_revision: settings.workspace_revision,
    ...(agent ? { agent } : {}),
    ...place,
  });
  const sent = Date.now();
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
      { timeoutMs: 3_000, timeoutOpens: true },
    );
  } catch (error) {
    if (!(error instanceof Unanswered)) return { accessRefusal: unavailable };
    return unanswered(reach, { agent, run: place.run });
  }
  try {
    if (!response.ok)
      return { accessRefusal: (await policyRefusal(response)) ?? unavailable };
    const reply = accessReply.parse(await response.json());
    const result = accessResult(reply, settings, {
      call,
      run: place.run ?? null,
      watch,
    });
    // A full run limit stops neither the run nor its agent; another
    // project's credential says nothing about either.
    if (reach && agent)
      reach.told(
        reachRef(place.run, agent),
        !reply.run_stopped && !reply.paused && "caller" in result,
        sent,
      );
    return result;
  } catch {
    return { accessRefusal: unavailable };
  }
}

/**
 * A call the control plane didn't answer: blocked, unless the policy marks
 * entries `unreachable: allow`, the run and agent were said to be neither
 * stopped nor paused within the grace, and every run limit that can deny
 * goes ahead unanswered. Its agent is then the one the hook names.
 */
function unanswered(
  reach: Reach | null,
  { agent, run }: { agent?: string; run?: string },
) {
  // A call in no run leaves no record of going ahead: it never does.
  if (!reach || !agent || !run) return { accessRefusal: unavailable };
  if (!reach.recentlyClear(reachRef(run, agent)))
    return { accessRefusal: unansweredReasons.unconfirmed };
  const limits = unansweredRunLimits(reach.document);
  if (limits.holding)
    return { accessRefusal: unansweredReasons.runLimit(limits.holding) };
  return { caller: agent, unanswered: limits.allowed };
}

/** What a full run limit that only warns says, as the call goes ahead. */
const warningOf = (access: AccessReply) =>
  access.run_limit_warning
    ? {
        accessWarning: runLimitReason({
          ...access.run_limit_warning,
          mode: "warn",
          connected: true,
        }),
      }
    : {};

/** The run limit the control plane found full for the call, and how it says so. */
function fullRunLimit({ run_limit: full }: AccessReply) {
  if (!full) return null;
  const { id, active, max } = full;
  return {
    refusal: runLimitReason({ ...full, connected: true }),
    denial: { kind: "run_limit", id, active, max } as HostDenial,
  };
}

/**
 * Why the call is refused, if it is: a full run limit first, then a pause.
 * Watched, a full limit holds nothing back, and a pause, which a person
 * decided, still does.
 */
function refusalOf(access: AccessReply, watch: boolean) {
  const full = fullRunLimit(access);
  if (full && !watch)
    return { accessRefusal: full.refusal, accessDenial: full.denial };
  if (!access.paused)
    return full ? { watchedDenial: pastLimit(full.refusal, full.denial) } : {};
  return {
    pausedAgents: access.paused_agents?.length
      ? access.paused_agents
      : [access.agent],
    accessRefusal: `Nodrail: ${access.reason ?? `access for ${access.agent} is paused.`}`,
  };
}

/** What the reply lets the call do: bound elsewhere, stopped, limited, paused or admitted. */
function accessResult(
  access: AccessReply,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  { call, run, watch }: { call: string; run: string | null; watch: boolean },
) {
  if (
    access.workspace !== settings.workspace ||
    access.environment !== settings.environment ||
    (access.project_id !== null && access.project_id !== settings.project_id)
  )
    return {
      accessRefusal:
        "Nodrail: this credential belongs to a different project or environment. Run nodrail apply.",
    };
  // The control plane's proof that it answered this call, so the denial is
  // recorded in its run, whatever refused it.
  const admission = access.admission_id
    ? { admission: { id: access.admission_id, call } }
    : {};
  // A stopped run is refused first, before a run limit or a paused agent.
  if (access.run_stopped && run)
    return {
      caller: access.agent,
      ...admission,
      accessRefusal: stopRefusal(run, access.run_stopped),
      accessDenial: stopDenial(access.run_stopped),
    };
  return {
    caller: access.agent,
    ...admission,
    ...warningOf(access),
    ...refusalOf(access, watch),
  };
}

/**
 * Tells the control plane a dispatch it counted has ended, so its place is
 * free now: at the dispatch's outcome, or, denied here after the control
 * plane admitted it, as a call that failed. Only a policy that counts
 * dispatches has any; never blocks the call.
 */
export async function endDispatch(
  stdin: string,
  input: {
    document: PolicyDocument;
    access: (stdin: string) => Promise<unknown>;
    denied?: boolean;
  },
) {
  if (
    !runLimitsOf(input.document).some(
      (limit) => limitCount(limit) === "dispatches",
    )
  )
    return;
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (!event) return;
  const ended =
    input.denied && event.hook_event_name === "PreToolUse"
      ? { ...event, hook_event_name: "PostToolUseFailure" }
      : event;
  if (!dispatchEnd(ended)) return;
  try {
    await input.access(JSON.stringify(ended));
  } catch {
    // Not given back now, its place runs out with its session's lease.
  }
}
