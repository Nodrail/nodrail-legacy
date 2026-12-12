import "server-only";
import { createHash } from "node:crypto";
import {
  countsCalls,
  limitCount,
  limitPer,
  type RunLimit,
  type RunLimitCount,
} from "@nodrail/sdk";
import { DISPATCH_LEASE_SECONDS } from "@/contracts/v1/coordination";
import type { RuntimeContext } from "@/server/db/context";
import { liveRunPolicy } from "@/server/modules/runs/history";
import {
  liveRevision,
  pinnedRevision,
} from "@/server/modules/runtime/policy-revision";
import type { Beat } from "./heartbeat";
import { callDigest, callLimits, countedHere, holdCalls } from "./calls";
import { connectedRun, leaseEnd, runRefOf, shownRun } from "./refs";

// One admission for every run limit, by (limit, value): the value of its
// `per` (a key's, or a dispatch brief field's digest), or none. What it
// counts is live in the registry: runs and sessions from active_sessions
// (a run's sessions count once), dispatches from active_dispatches, calls
// from active_calls. A limit across a machine is counted there, by its
// hooks, and not here. Within
// the limit's scope (the enrolled project, or the environment), the first
// `max` holders by start keep their place; a new one queues on the
// (limit, value)'s advisory lock, so two can't both take the last place.
// Nothing is reserved, so nothing outlives the registry.

/** What the access check answers when a run limit is full. */
export type RunLimitRefusal = {
  id: string;
  max: number;
  active: number;
  across: RunLimit["across"];
  per?: string;
  count?: RunLimitCount;
  /** Per key: the value whose holders fill the limit. */
  value?: string;
  /** The oldest of them, which holds its place. */
  holder?: {
    run: string | null;
    idle_seconds: number;
    expires_in_seconds: number;
  };
  /** When a place frees at the latest: a lease that nothing renews ends. */
  retry_after?: { seconds: number; lease: true };
  /** With `missing: deny`: the call has no value for `per`. */
  missing_value?: true;
};

/** Whether the run is let in: the limit that refuses it, and one that only warns. */
export type Admission = {
  refused: RunLimitRefusal | null;
  warned: RunLimitRefusal | null;
  /**
   * The limits that count calls the hook named, each decided here: the hook
   * takes none it isn't told of for counted.
   */
  calls: string[];
};

const ADMITTED: Admission = { refused: null, warned: null, calls: [] };

/** The policy a host decides with: the one it pinned, or the live one. */
async function runLimitsFor(
  context: RuntimeContext,
  pinned: { digest: string | null; workspaceRevision?: string | null },
) {
  const revision = pinned.digest
    ? await pinnedRevision(
        context,
        pinned.digest,
        pinned.workspaceRevision ?? undefined,
      )
    : await liveRevision(context);
  const policy = revision ? liveRunPolicy(revision.run_policy) : null;
  return countedHere(policy?.run_limits ?? []);
}

/**
 * A value as kept: the sha256 of the workspace's id and the value (for a
 * brief field, the digest the hook sent), so one workspace's digests can't
 * be matched against a table made for another's.
 */
const digest = (context: RuntimeContext, value: string) =>
  createHash("sha256")
    .update(`${context.workspaceId}\n${value}`, "utf8")
    .digest("hex");

/** A limit's value for this call: none to count by, or missing. */
function valueOf(limit: RunLimit, beat: Beat): string | null {
  const per = limitPer(limit);
  if (!per) return "";
  const value =
    per.key !== undefined ? beat.keys?.[per.key] : beat.brief?.[per.brief];
  return value ?? null;
}

type Holder = {
  unit: string;
  run_key: string | null;
  run_ref: string;
  project_id: string | null;
  idle_seconds: number;
  expires_in_seconds: number;
};

/** Where in the limit's scope: the enrolled project's, or the environment's. */
const scoped = (limit: RunLimit, context: RuntimeContext) => [
  limit.across === "project",
  context.enrollmentProjectId ?? null,
];

/**
 * The run a session or dispatch row is in, by what names a run: its
 * installation and key (`runs.key_ref` is `run_ref`). Never by `run_id`:
 * only a heartbeat that found the run fills that in, so a session whose one
 * call came before its run was recorded has none, and a stop would never
 * reach its place.
 */
const sameRun = (row: string) =>
  `r.workspace_id = ${row}.workspace_id
   AND r.environment_id = ${row}.environment_id
   AND r.installation_id = ${row}.installation_id
   AND r.key_ref = ${row}.run_ref`;

/**
 * The live holders of a (limit, value), oldest first: runs or sessions of
 * the registry, with the value's key when `per` is one, or dispatches, or
 * calls. A stopped run's are left out: its calls are refused anyway.
 */
async function holders(
  context: RuntimeContext,
  limit: RunLimit,
  value: string,
  beat: Beat,
): Promise<Holder[]> {
  const { manager, workspaceId, environmentId } = context;
  const count = limitCount(limit);
  const timing = (table: string, seen: string) =>
    `EXTRACT(EPOCH FROM clock_timestamp() - ${seen})::float8 AS idle_seconds,
     EXTRACT(EPOCH FROM ${table}.lease_expires_at - clock_timestamp())::float8 AS expires_in_seconds`;
  if (count === "dispatches" || count === "calls") {
    const [table, call] =
      count === "calls"
        ? (["active_calls", "call_digest"] as const)
        : (["active_dispatches", "call_key"] as const);
    return manager.query(
      `SELECT d.installation_id || ':' || d.${call} AS unit, r.key AS run_key,
              d.run_ref, d.project_id,
              ${timing("d", "COALESCE(s.last_seen_at, d.started_at)")}
       FROM nodrail.${table} d
       LEFT JOIN nodrail.active_sessions s
         ON s.workspace_id = d.workspace_id
        AND s.installation_id = d.installation_id
        AND s.session_ref = d.session_ref
       LEFT JOIN nodrail.runs r ON ${sameRun("d")}
       WHERE d.workspace_id = $1 AND d.environment_id = $2
         AND d.limit_id = $3 AND d.value_digest = $4
         AND d.lease_expires_at > clock_timestamp()
         AND (NOT $5::boolean OR d.project_id IS NOT DISTINCT FROM $6::uuid)
         AND r.stopped_at IS NULL
       ORDER BY d.started_at, d.id`,
      [
        workspaceId,
        environmentId,
        limit.id,
        digest(context, value),
        ...scoped(limit, context),
      ],
    );
  }
  const key = limitPer(limit)?.key;
  // The call's own session is matched by its session first: in its run as
  // the call names it now, so one whose run key changed keeps its place.
  const unit =
    count === "runs"
      ? `CASE WHEN s.installation_id = $6::uuid AND s.session_ref = $7::text
              THEN $8::text ELSE s.run_ref END`
      : "s.installation_id || ':' || s.session_ref";
  return manager.query(
    `SELECT ${unit} AS unit,
            (array_agg(r.key ORDER BY s.started_at, s.id))[1] AS run_key,
            (array_agg(s.run_ref ORDER BY s.started_at, s.id))[1] AS run_ref,
            (array_agg(s.project_id ORDER BY s.started_at, s.id))[1] AS project_id,
            min(EXTRACT(EPOCH FROM clock_timestamp() - s.last_seen_at))::float8 AS idle_seconds,
            max(EXTRACT(EPOCH FROM s.lease_expires_at - clock_timestamp()))::float8 AS expires_in_seconds
     FROM nodrail.active_sessions s
     LEFT JOIN nodrail.runs r ON ${sameRun("s")}
     WHERE s.workspace_id = $1 AND s.environment_id = $2
       AND s.ended_at IS NULL AND s.lease_expires_at > clock_timestamp()
       AND (NOT $3::boolean OR s.project_id IS NOT DISTINCT FROM $4::uuid)
       AND ($5::jsonb IS NULL OR s.keys @> $5::jsonb)
       AND r.stopped_at IS NULL
     GROUP BY 1
     ORDER BY min(s.started_at), 1`,
    [
      workspaceId,
      environmentId,
      ...scoped(limit, context),
      key === undefined ? null : { [key]: value },
      ...(count === "runs"
        ? [context.installationId, beat.session, runRefOf(beat.run)]
        : []),
    ],
  );
}

/**
 * Queues on a (limit, value) until the call commits; a busy one fails it.
 * One counted across a project also shares the environment's lock, which a
 * host pinned to a version that counts it across the environment takes
 * alone: that host counts this project's calls too. Projects don't wait for
 * each other.
 */
async function queue(context: RuntimeContext, limit: RunLimit, value: string) {
  const project =
    limit.across === "project" ? context.enrollmentProjectId : null;
  const lock = (scope: string, shared = "") =>
    context.manager.query(
      `SELECT pg_advisory_xact_lock${shared}(hashtextextended($1, 0))`,
      [
        `run-limit:${context.workspaceId}:${context.environmentId}:${limit.id}:${scope}:${digest(context, value)}`,
      ],
    );
  if (project) await lock("", "_shared");
  await lock(project ?? "");
}

/**
 * How a holder's run is named to the host: not at all when it is another
 * project's, whose runs a host enrolled for one project can't see.
 */
const namedTo = (context: RuntimeContext, holder: Holder) =>
  context.enrollmentProjectId &&
  holder.project_id !== context.enrollmentProjectId
    ? null
    : shownRun(holder.run_key, holder.run_ref);

/**
 * When a place frees at the latest, for a limit that counts calls: a call's
 * lease is never renewed, so as many of `ahead` as must end for this call to
 * have room have ended by then. No estimate from how long calls take: an
 * ended call leaves no record here. Other leases are renewed while their
 * session works, so nothing is said of them.
 */
function retryAfter(limit: RunLimit, ahead: readonly Holder[]) {
  if (!countsCalls(limit)) return {};
  const ends = ahead.map((each) => each.expires_in_seconds);
  const enough = ends.sort((a, b) => a - b)[ahead.length - limit.max];
  return enough === undefined
    ? {}
    : {
        retry_after: {
          seconds: Math.max(0, Math.floor(enough)),
          lease: true as const,
        },
      };
}

/**
 * Null when the call has room under the limit, else the limit full, with
 * the oldest of what fills it. A holder among the first `max` keeps its
 * place without queueing; a new one queues first.
 */
async function standing(
  context: RuntimeContext,
  input: { limit: RunLimit; value: string; mine: string; beat: Beat },
): Promise<RunLimitRefusal | null> {
  const { limit, value, mine, beat } = input;
  const ahead = async () => {
    const live = await holders(context, limit, value, beat);
    const at = live.findIndex((holder) => holder.unit === mine);
    return { held: at >= 0, ahead: at < 0 ? live : live.slice(0, at) };
  };
  let found = await ahead();
  if (!found.held && found.ahead.length < limit.max) {
    await queue(context, limit, value);
    found = await ahead();
  }
  if (found.ahead.length < limit.max) return null;
  const [oldest] = found.ahead;
  const per = limitPer(limit);
  return {
    ...said(limit),
    active: found.ahead.length,
    ...(per?.key !== undefined ? { value } : {}),
    ...(oldest
      ? {
          holder: {
            run: namedTo(context, oldest),
            idle_seconds: Math.max(0, Math.round(oldest.idle_seconds)),
            expires_in_seconds: Math.max(
              0,
              Math.round(oldest.expires_in_seconds),
            ),
          },
        }
      : {}),
    ...retryAfter(limit, found.ahead),
  };
}

/** A limit as a refusal names it. */
const said = (limit: RunLimit): RunLimitRefusal => ({
  id: limit.id,
  max: limit.max,
  active: 0,
  across: limit.across,
  ...(limit.per ? { per: limit.per } : {}),
  ...(limit.count ? { count: limit.count } : {}),
});

/** Takes a place for each dispatch admitted, held until it ends. */
async function holdDispatches(
  context: RuntimeContext,
  beat: Beat,
  admitted: { limit: RunLimit; value: string }[],
) {
  if (!admitted.length) return;
  const runId = await connectedRun(context, beat.run);
  for (const { limit, value } of admitted)
    await context.manager.query(
      `INSERT INTO nodrail.active_dispatches
         (workspace_id, environment_id, installation_id, agent_id, project_id,
          limit_id, value_digest, call_key, session_ref, run_ref, run_id,
          lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               ${leaseEnd(DISPATCH_LEASE_SECONDS)})
       ON CONFLICT (workspace_id, installation_id, call_key, limit_id)
       DO UPDATE SET lease_expires_at = EXCLUDED.lease_expires_at`,
      [
        context.workspaceId,
        context.environmentId,
        context.installationId,
        context.agentId,
        context.enrollmentProjectId ?? null,
        limit.id,
        digest(context, value),
        beat.call,
        beat.session,
        runRefOf(beat.run),
        runId,
      ],
    );
}

/**
 * A session refused for its own run or session (not one dispatch) holds no
 * place at all: it does no work. Its row is ended, so it no longer counts
 * on the value it held; its next admitted call starts it again.
 */
async function letGo(context: RuntimeContext, beat: Beat) {
  await context.manager.query(
    `UPDATE nodrail.active_sessions SET ended_at = clock_timestamp()
     WHERE workspace_id = $1 AND installation_id = $2 AND session_ref = $3
       AND ended_at IS NULL`,
    [context.workspaceId, context.installationId, beat.session],
  );
}

/** What a call holds a place by: its dispatch, itself, its run or its session. */
function unitOf(context: RuntimeContext, beat: Beat, count: RunLimitCount) {
  if (count === "dispatches") return `${context.installationId}:${beat.call}`;
  if (count === "calls")
    return `${context.installationId}:${callDigest({ call: beat.call!, session: beat.session })}`;
  if (count === "runs") return runRefOf(beat.run);
  return `${context.installationId}:${beat.session}`;
}

/** One limit's answer to the call: full or not, and the value it counts. */
async function check(context: RuntimeContext, beat: Beat, limit: RunLimit) {
  const value = valueOf(limit, beat);
  if (value === null)
    return {
      value,
      full:
        limit.missing === "deny"
          ? { ...said(limit), missing_value: true as const }
          : null,
    };
  const mine = unitOf(context, beat, limitCount(limit));
  return {
    value,
    full: await standing(context, { limit, value, mine, beat }),
  };
}

/** Whether the call starts a dispatch a limit can count. */
const startsDispatch = (beat: Beat) =>
  beat.event === "PreToolUse" && !!beat.dispatch && !!beat.call;

/** Events that start nothing to count: they only give back. */
const ENDS = new Set(["SessionEnd", "PostToolUse", "PostToolUseFailure"]);

/**
 * Admits a call under every run limit of the host's policy, or names the
 * first one that is full. Limits that count dispatches say nothing of a
 * call that starts none, nor limits that count calls of one the hook
 * doesn't say they match. A full limit with `mode: warn` lets it in, and is
 * named as a warning. Limits are taken in id order, and a busy one fails
 * this check: the hook denies with a reason the agent can retry.
 */
export async function admitRun(
  context: RuntimeContext,
  beat: Beat,
  pinned: { digest: string | null; workspaceRevision?: string | null },
): Promise<Admission> {
  if (ENDS.has(beat.event ?? "")) return ADMITTED;
  const limits = await runLimitsFor(context, pinned);
  // Refused before anything is asked: a call that can't say what it matches.
  const calls = callLimits(beat, limits);
  if (!limits.length) return ADMITTED;
  // Queueing on a (limit, value) waits briefly; the rest of the request
  // keeps its own lock timeout. A busy lock aborts the transaction, which
  // ends the setting with it.
  const [{ lock_timeout: before }] = await context.manager.query(
    "SELECT current_setting('lock_timeout') AS lock_timeout",
  );
  await context.manager.query("SET LOCAL lock_timeout = '250ms'");
  const admission = await admitUnder(context, beat, { limits, calls });
  await context.manager.query("SELECT set_config('lock_timeout', $1, true)", [
    before,
  ]);
  return admission;
}

/** A limit whose places one call holds, not its session: a full one ends no session. */
const perCall = (limit: RunLimit) =>
  ["dispatches", "calls"].includes(limitCount(limit));

/** Whether a limit says anything of this call: one it counts, or a session's own. */
function covers(limit: RunLimit, beat: Beat, calls: ReadonlySet<string>) {
  if (!perCall(limit)) return true;
  return countsCalls(limit) ? calls.has(limit.id) : startsDispatch(beat);
}

/** The admission under each limit, in id order: the first that refuses wins. */
async function admitUnder(
  context: RuntimeContext,
  beat: Beat,
  { limits, calls }: { limits: RunLimit[]; calls: ReadonlySet<string> },
): Promise<Admission> {
  const sorted = limits
    .filter((limit) => covers(limit, beat, calls))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const warned: RunLimitRefusal[] = [];
  const dispatches: { limit: RunLimit; value: string }[] = [];
  const held: typeof dispatches = [];
  for (const limit of sorted) {
    const counted = limitCount(limit);
    const { value, full } = await check(context, beat, limit);
    if (full && limit.mode !== "warn") {
      if (!perCall(limit)) await letGo(context, beat);
      return { refused: full, warned: null, calls: [] };
    }
    if (full) warned.push(full);
    if (value !== null && counted === "dispatches")
      dispatches.push({ limit, value });
    if (value !== null && counted === "calls")
      held.push({ limit, value: digest(context, value) });
  }
  await holdDispatches(context, beat, dispatches);
  await holdCalls(context, beat, held);
  return { refused: null, warned: warned[0] ?? null, calls: [...calls] };
}

/** Whether the host's policy (pinned, or live) has run limits. */
export async function limitsRuns(
  context: RuntimeContext,
  pinned: { digest: string | null; workspaceRevision?: string | null },
) {
  return (await runLimitsFor(context, pinned)).length > 0;
}
