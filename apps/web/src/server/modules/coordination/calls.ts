import "server-only";
import { createHash } from "node:crypto";
import {
  countedByServer,
  countsCalls,
  CALL_LEASE_SECONDS,
  type RunLimit,
} from "@nodrail/sdk";
import { AppError, type RuntimeContext } from "@/server/db/context";
import type { Beat } from "./heartbeat";
import { digest, sameRun } from "./holders";
import { leaseEnd, runRefOf } from "./refs";

// Calls a run limit counts (`count: calls`). The hook says which limits a
// call matches, by id, and what it said it counted is answered by name, so
// a hook never takes a limit it wasn't told of for one counted. What the
// call runs never comes here.

/**
 * What a call holds its places by: the sha256 of its key, which names the
 * host and hashes its session with its id for the call, and its session. A
 * host that judges one call in parts (`…#0`, `…#1`) holds one place for it.
 */
export const callDigest = (beat: { call: string; session: string }) =>
  createHash("sha256")
    .update(`${beat.call.replace(/#\d+$/, "")}\n${beat.session}`, "utf8")
    .digest("hex");

/**
 * The limits a starting call holds a place of, as its hook named them. A
 * policy that has such limits needs every call to say which it matches, even
 * none: a hook that doesn't say can't be taken to have matched none. Either
 * way the policy and the hook don't agree, said with the one code whose
 * message every hook shows (hook-policy-error.ts).
 */
export function callLimits(beat: Beat, limits: readonly RunLimit[]) {
  if (beat.event !== "PreToolUse") return new Set<string>();
  const counted = limits.filter(countsCalls).map(({ id }) => id);
  if (counted.length && beat.calls === undefined)
    throw new AppError(
      "RULE_CHANGED",
      "This policy limits active calls, so the access check must say which limits the call matches. Update the Nodrail hook.",
    );
  const named = new Set(beat.calls);
  for (const id of named)
    if (!counted.includes(id))
      throw new AppError(
        "RULE_CHANGED",
        `Run limit ${id} doesn't count calls in this policy. Run nodrail plan.`,
      );
  if (named.size && !beat.call)
    throw new AppError(
      "INVALID_INPUT",
      "A call counted by a run limit needs its call key.",
    );
  return named;
}

/** A place a call is still to take, under a limit that counts calls. */
export type Open = { limit: RunLimit; value: string };

const digestOf = (beat: Beat) =>
  callDigest({ call: beat.call!, session: beat.session });

/** A call asked again after its lease ran out starts again. */
export async function forgetExpired(context: RuntimeContext, beat: Beat) {
  await context.manager.query(
    `DELETE FROM nodrail.active_calls
     WHERE workspace_id = $1 AND installation_id = $2 AND call_digest = $3
       AND lease_expires_at <= clock_timestamp()`,
    [context.workspaceId, context.installationId, digestOf(beat)],
  );
}

/**
 * Takes the call's place under each limit, held until it ends, if every one
 * has room, and names those that are full. Counted and taken in one
 * statement, as the limits' locks are held by now (queueOn) and every other
 * call waits for them. A part of the same call that came first keeps its
 * place and the lease it started with.
 */
export async function placeCalls(
  context: RuntimeContext,
  beat: Beat,
  { open, runId }: { open: readonly Open[]; runId: string | null },
): Promise<(Open & { active: number })[]> {
  const rows: { n: number; active: number }[] = await context.manager.query(
    `WITH counted AS (
       SELECT a.*,
              (SELECT count(*)::int
               FROM nodrail.active_calls d
               LEFT JOIN nodrail.runs r ON ${sameRun("d")}
               WHERE d.workspace_id = $1 AND d.environment_id = $2
                 AND d.limit_id = a.limit_id AND d.value_digest = a.value_digest
                 AND d.lease_expires_at > clock_timestamp()
                 AND (NOT a.in_project OR d.project_id IS NOT DISTINCT FROM $5::uuid)
                 AND r.stopped_at IS NULL
                 AND NOT (d.installation_id = $3 AND d.call_digest = $6)
              ) AS active,
              EXISTS (SELECT 1 FROM nodrail.active_calls d
                      WHERE d.workspace_id = $1 AND d.installation_id = $3
                        AND d.call_digest = $6 AND d.limit_id = a.limit_id) AS held
       FROM unnest($11::text[], $12::text[], $13::int[], $14::boolean[], $15::boolean[])
            WITH ORDINALITY AS a(limit_id, value_digest, max, warns, in_project, n)
     ), filled AS (
       SELECT * FROM counted WHERE active >= max AND NOT held
     ), placed AS (
       INSERT INTO nodrail.active_calls
         (workspace_id, environment_id, installation_id, agent_id, project_id,
          limit_id, value_digest, call_digest, session_ref, subagent_ref,
          run_ref, run_id, lease_expires_at)
       SELECT $1, $2, $3, $4, $5, limit_id, value_digest, $6, $7, $8, $9, $10,
              ${leaseEnd(CALL_LEASE_SECONDS)}
       FROM counted
       WHERE NOT EXISTS (SELECT 1 FROM filled WHERE NOT warns)
       ON CONFLICT (workspace_id, installation_id, call_digest, limit_id)
       DO NOTHING
     )
     SELECT n::int, active FROM filled ORDER BY n`,
    [
      context.workspaceId,
      context.environmentId,
      context.installationId,
      context.agentId,
      context.enrollmentProjectId ?? null,
      digestOf(beat),
      beat.session,
      beat.subagent ?? null,
      runRefOf(beat.run),
      runId,
      open.map(({ limit }) => limit.id),
      open.map(({ value }) => digest(context, value)),
      open.map(({ limit }) => limit.max),
      open.map(({ limit }) => limit.mode === "warn"),
      open.map(({ limit }) => limit.across === "project"),
    ],
  );
  return rows.map(({ n, active }) => ({ ...open[n - 1]!, active }));
}

/**
 * Gives back what the hook says has ended, of its own session on its own
 * installation only: one call at its outcome, the main agent's as its turn
 * ends, a subagent's as it stops, or all of a session's. Which events say
 * so is its host adapter's; a session's end always does.
 */
export async function endCalls(context: RuntimeContext, beat: Beat) {
  const ended = beat.event === "SessionEnd" ? "session" : beat.ended;
  if (!ended) return;
  const { where, value } = endedBy(beat, ended);
  if (value === undefined) return;
  await context.manager.query(
    `DELETE FROM nodrail.active_calls
     WHERE workspace_id = $1 AND installation_id = $2 AND session_ref = $3
       AND ${where}`,
    [
      context.workspaceId,
      context.installationId,
      beat.session,
      ...(value === null ? [] : [value]),
    ],
  );
}

/** What of a session's calls ended; no value when it can't be told. */
function endedBy(
  beat: Beat,
  ended: NonNullable<Beat["ended"]>,
): { where: string; value?: string | null } {
  switch (ended) {
    case "session":
      return { where: "true", value: null };
    case "turn":
      return { where: "subagent_ref IS NULL", value: null };
    case "subagent":
      return { where: "subagent_ref = $4", value: beat.subagent };
    case "call":
      return {
        where: "call_digest = $4",
        value:
          beat.call && callDigest({ call: beat.call, session: beat.session }),
      };
  }
}

/** The limits this server counts: one across a machine is its hooks'. */
export const countedHere = (limits: readonly RunLimit[]) =>
  limits.filter(countedByServer);
