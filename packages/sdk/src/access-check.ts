// One access check of a connected call: the question, and what its answer,
// or none, lets the call do (access-reply.ts).
import {
  accessReply,
  accessResult,
  unanswered,
  unavailable,
  type AccessReply,
  type Asked,
} from "./access-reply.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import type { HookConnection } from "./hook-connection.ts";
import { policyRefusal } from "./hook-policy-error.ts";
import {
  ask,
  reachRef,
  Unanswered,
  unansweredReasons,
  type Reach,
} from "./hook-unreachable.ts";
import type { HostDenial } from "./host-denial.ts";
import type { LimitWait } from "./run-waited.ts";
import type { WatchedDenial } from "./run-watched.ts";
import type { SharedCallsSent } from "./shared-calls.ts";
import type { Tried } from "./shared-wait.ts";
import { proofOf, provable, type Proving } from "./signed-access.ts";

/**
 * Where a call is: its run, its session's hash, the heartbeat event and the
 * run's keys declared `share: cloud`, each as `key.<name>`.
 */
export type Place = {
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
export type Accessed = {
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

/** How long the access check may take. */
export const ACCESS_TIMEOUT_MS = 3_000;

/** One check: how it stands for a wait, and what it lets the call do. */
export type Checked = Tried & {
  /** The answer, saying how long the call waited for it, if it did. */
  say: (wait: LimitWait | null) => Accessed;
};

type Asking = {
  call: string;
  agent?: string;
  place: Place;
  reach: Reach | null;
  watch: boolean;
  calls: Asked;
  /** A limit counts the call there, so it is never cut short (`ask`). */
  counts: boolean;
  timeoutMs: number;
};

/** What the check sends; `signed` asks for an answer that can be kept. */
function queryOf(
  settings: Extract<HookConnection, { decide: "cloud" }>,
  { call, agent, place }: Asking,
  proving: Proving | null,
) {
  const { policy_digest, workspace_revision, project_id } = settings;
  return new URLSearchParams({
    call,
    policy_digest,
    workspace_revision,
    ...(agent ? { agent } : {}),
    ...place,
    ...(proving
      ? { signed: "1", ...(project_id ? { project: project_id } : {}) }
      : {}),
  });
}

/**
 * Asks, and reads the answer. `mayHold`: the control plane said it counted
 * the call, or may have before its answer was lost.
 */
export async function checkAccess(
  config: RemoteConfig,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  asking: Asking,
): Promise<Checked> {
  const { agent, place, reach, calls, counts, timeoutMs } = asking;
  const proving = provable(config, settings, asking);
  const query = queryOf(settings, asking, proving);
  const lost = calls.limits.length ? { mayHold: true as const } : {};
  const refusing = (accessRefusal: string, held = {}): Checked => ({
    say: () => ({ accessRefusal, ...held }),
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
      {
        timeoutMs: Math.min(timeoutMs, ACCESS_TIMEOUT_MS),
        // Giving a place back, or a wait's last look, waits too little to
        // say it can't be reached.
        timeoutOpens: timeoutMs >= ACCESS_TIMEOUT_MS,
        counts,
      },
    );
  } catch (error) {
    if (!(error instanceof Unanswered)) return refusing(unavailable, lost);
    // Busy, it answered: nothing goes ahead as in an outage.
    if (error.because === "busy")
      return { undecided: "busy", ...refusing(unansweredReasons.busy) };
    const short = error.because === "timeout" && timeoutMs < ACCESS_TIMEOUT_MS;
    return {
      ...(short ? { undecided: "cut" as const } : {}),
      unanswered: true,
      say: () => ({
        ...unanswered(reach, {
          agent,
          run: place.run,
          calls,
          about: proving?.about,
        }),
        ...lost,
      }),
    };
  }
  if (!response.ok) {
    const said = await policyRefusal(response);
    return {
      ...(said?.code === "LIMIT_BUSY" ? { undecided: "busy" as const } : {}),
      ...refusing(said?.message ?? unavailable),
    };
  }
  try {
    const reply = accessReply.parse(await response.json());
    return answered(reply, settings, { ...asking, proving, sent });
  } catch {
    return refusing(unavailable, lost);
  }
}

/** What an answer lets the call do. */
function answered(
  reply: AccessReply,
  settings: Extract<HookConnection, { decide: "cloud" }>,
  {
    call,
    agent,
    place,
    reach,
    watch,
    calls,
    proving,
    sent,
  }: Asking & { proving: Proving | null; sent: number },
): Checked {
  const resultAfter = (wait: LimitWait | null) =>
    accessResult(reply, settings, {
      call,
      run: place.run ?? null,
      watch,
      calls,
      ...(wait ? { waited: Math.round(wait.waited_ms / 1000) } : {}),
    });
  const result = resultAfter(null);
  // A full run limit stops neither the run nor its agent; another
  // project's credential says nothing about either.
  const clear = !reply.run_stopped && !reply.paused && "caller" in result;
  // A stop or pause is kept whoever signed it: believing one only blocks.
  const proof = clear ? proofOf(reply, proving) : undefined;
  // Counted there, and refused here: its place is given back.
  const held = reply.calls_counted?.length ? { mayHold: true as const } : {};
  if (proof && "refused" in proof)
    return { say: () => ({ accessRefusal: proof.refused, ...held }) };
  if (reach && agent)
    reach.told(reachRef(place.run, agent), clear, sent, proof);
  const full = fullFor(reply, result);
  return {
    ...(full === undefined ? {} : { full }),
    ...("accessRefusal" in result ? {} : { admitted: true as const }),
    say: (wait) => ({ ...resultAfter(wait), ...held }),
  };
}

/** The full limit that alone refuses the call, so a slot would let it in. */
function fullFor(reply: AccessReply, result: Accessed) {
  const { run_limit: full } = reply;
  const denial = result.accessDenial;
  return full &&
    !full.missing_value &&
    denial?.kind === "run_limit" &&
    denial.id === full.id
    ? full.id
    : undefined;
}
