import "server-only";
import { createHash } from "node:crypto";
import { countsCalls, limitCount, limitPer, type RunLimit } from "@nodrail/sdk";
import type { RuntimeContext } from "@/server/db/context";
import type { Beat } from "./heartbeat";
import { runRefOf } from "./refs";

// What fills a (limit, value) now, and the lock a new holder queues on.

/**
 * A value as kept: the sha256 of the workspace's id and the value (for a
 * brief field, the digest the hook sent), so one workspace's digests can't
 * be matched against a table made for another's.
 */
export const digest = (context: RuntimeContext, value: string) =>
  createHash("sha256")
    .update(`${context.workspaceId}\n${value}`, "utf8")
    .digest("hex");

export type Holder = {
  unit: string;
  run_key: string | null;
  run_ref: string;
  /** Its recorded run, which has a page in the console. */
  run_id: string | null;
  project_id: string | null;
  idle_seconds: number;
  expires_in_seconds: number;
};

/** Where in the limit's scope: the enrolled project's, or the environment's. */
export const scoped = (limit: RunLimit, context: RuntimeContext) => [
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
export const sameRun = (row: string) =>
  `r.workspace_id = ${row}.workspace_id
   AND r.environment_id = ${row}.environment_id
   AND r.installation_id = ${row}.installation_id
   AND r.key_ref = ${row}.run_ref`;

/**
 * The live holders of a (limit, value), oldest first: runs or sessions of
 * the registry, with the value's key when `per` is one, or dispatches, or
 * calls. A stopped run's are left out: its calls are refused anyway.
 */
export async function holders(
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
              d.run_ref, r.id AS run_id, d.project_id,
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
            (array_agg(r.id ORDER BY s.started_at, s.id))[1] AS run_id,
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
 * When a place frees at the latest, for a limit that counts calls: a call's
 * lease is never renewed, so as many of `ahead` as must end for this call to
 * have room have ended by then. No estimate from how long calls take: an
 * ended call leaves no record here. Other leases are renewed while their
 * session works, so nothing is said of them.
 */
export function retryAfter(limit: RunLimit, ahead: readonly Holder[]) {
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
 * The advisory locks a new holder of a (limit, value) takes, held until its
 * transaction ends. One counted across a project also shares the
 * environment's lock, which a host pinned to a version that counts it
 * across the environment takes alone: that host counts this project's calls
 * too. Projects don't wait for each other.
 */
function locksOf(context: RuntimeContext, limit: RunLimit, value: string) {
  const project =
    limit.across === "project" ? context.enrollmentProjectId : null;
  const name = (scope: string) =>
    `run-limit:${context.workspaceId}:${context.environmentId}:${limit.id}:${scope}:${digest(context, value)}`;
  return [
    ...(project ? [{ name: name(""), shared: true }] : []),
    { name: name(project ?? ""), shared: false },
  ];
}

/** Queues on each (limit, value), in the order given, in one statement. */
export async function queueOn(
  context: RuntimeContext,
  taken: readonly { limit: RunLimit; value: string }[],
) {
  const locks = taken.flatMap(({ limit, value }) =>
    locksOf(context, limit, value),
  );
  await context.manager.query(
    `SELECT CASE WHEN shared
                 THEN pg_advisory_xact_lock_shared(hashtextextended(name, 0))
                 ELSE pg_advisory_xact_lock(hashtextextended(name, 0)) END
     FROM unnest($1::text[], $2::boolean[]) WITH ORDINALITY AS l(name, shared, n)
     ORDER BY n`,
    [locks.map(({ name }) => name), locks.map(({ shared }) => shared)],
  );
}
