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
import { connectedRun, leaseEnd, runRefOf } from "./refs";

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

/**
 * Takes a place for each limit the call was let in under, held until it
 * ends. The same call asked again keeps the place it has, and the lease it
 * started with; one whose lease ran out starts again.
 */
export async function holdCalls(
  context: RuntimeContext,
  beat: Beat,
  admitted: { limit: RunLimit; value: string }[],
) {
  if (!admitted.length) return;
  const call = callDigest({ call: beat.call!, session: beat.session });
  const runId = await connectedRun(context, beat.run);
  for (const { limit, value } of admitted) {
    await context.manager.query(
      `DELETE FROM nodrail.active_calls
       WHERE workspace_id = $1 AND installation_id = $2
         AND call_digest = $3 AND limit_id = $4
         AND lease_expires_at <= clock_timestamp()`,
      [context.workspaceId, context.installationId, call, limit.id],
    );
    await context.manager.query(
      `INSERT INTO nodrail.active_calls
         (workspace_id, environment_id, installation_id, agent_id, project_id,
          limit_id, value_digest, call_digest, session_ref, subagent_ref,
          run_ref, run_id, lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
               ${leaseEnd(CALL_LEASE_SECONDS)})
       ON CONFLICT (workspace_id, installation_id, call_digest, limit_id)
       DO NOTHING`,
      [
        context.workspaceId,
        context.environmentId,
        context.installationId,
        context.agentId,
        context.enrollmentProjectId ?? null,
        limit.id,
        value,
        call,
        beat.session,
        beat.subagent ?? null,
        runRefOf(beat.run),
        runId,
      ],
    );
  }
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
