import "server-only";
import { z } from "zod";
import {
  UNANSWERED_CALLS_PER_DAY,
  UNANSWERED_CALLS_SHOWN,
  unansweredInput,
  type RunUnansweredDto,
  type UnansweredStoredDto,
} from "@/contracts/v1/unanswered";
import {
  parseInput,
  parseRows,
  type RuntimeContext,
  type WorkspaceContext,
} from "@/server/db/context";
import { touch } from "@/server/modules/runtime/touch";

/**
 * Keeps the calls a hook let by while this server couldn't answer. The
 * workspace, environment, installation and agent come from the credential,
 * and when each arrived from the database. A call told again is the same
 * row. Past the day's room (`UNANSWERED_CALLS_PER_DAY`) new ones aren't
 * kept, and the answer counts only what is: refusing the request instead
 * would hold up everything the hook reports after it. One request of a
 * machine at a time: each then sees what the one before it kept.
 */
export async function recordUnanswered(
  context: RuntimeContext,
  rawInput: unknown,
): Promise<UnansweredStoredDto> {
  const input = parseInput(unansweredInput, rawInput);
  await touch(context);
  const { manager, workspaceId, environmentId, installationId } = context;
  // A statement of its own: the next one then sees what was kept meanwhile.
  await manager.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('unanswered-calls:' || $1::text, 0))",
    [installationId],
  );
  const [row]: { recorded: number }[] = await manager.query(
    `WITH told AS (
       SELECT DISTINCT ON (call->>'digest') call, place
       FROM jsonb_array_elements($7::jsonb) WITH ORDINALITY AS t(call, place)
       ORDER BY call->>'digest', place
     ), fresh AS (
       SELECT told.* FROM told WHERE NOT EXISTS (
         SELECT 1 FROM nodrail.unanswered_calls kept
         WHERE kept.workspace_id = $1 AND kept.installation_id = $3
           AND kept.event_digest = told.call->>'digest')
     ), room AS (
       SELECT GREATEST($8::int - count(*)::int, 0) AS left FROM (
         SELECT 1 FROM nodrail.unanswered_calls
         WHERE workspace_id = $1 AND installation_id = $3
           AND received_at > clock_timestamp() - interval '24 hours'
         LIMIT $8::int) AS today
     ), added AS (
       INSERT INTO nodrail.unanswered_calls
         (workspace_id, environment_id, installation_id, agent_id, project_id,
          run_ref, event_digest, tool, operation, entries, occurred_at)
       SELECT $1, $2, $3, $4, $5::uuid, $6, call->>'digest', call->>'tool',
              call->>'operation', call->'entries', (call->>'at')::timestamptz
       FROM fresh ORDER BY place LIMIT (SELECT "left" FROM room)
       ON CONFLICT ON CONSTRAINT unanswered_calls_once DO NOTHING
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM told)::int - (SELECT count(*) FROM fresh)::int
            + (SELECT count(*) FROM added)::int AS recorded`,
    [
      workspaceId,
      environmentId,
      installationId,
      context.agentId,
      context.enrollmentProjectId ?? null,
      input.run_ref,
      JSON.stringify(input.calls),
      UNANSWERED_CALLS_PER_DAY,
    ],
  );
  return { recorded: row?.recorded ?? 0 };
}

const callRow = z.object({
  tool: z.string(),
  operation: z.string(),
  entries: z.array(z.string()),
  occurred_at: z.date(),
  received_at: z.date(),
  total: z.number(),
});

/**
 * What a run's machine told of its calls that went ahead unanswered, or
 * null when it told none. The last received first, by this server's clock:
 * a machine whose clock is wrong moves none of them.
 */
export async function runUnansweredCalls(
  context: WorkspaceContext,
  runId: string,
): Promise<RunUnansweredDto | null> {
  const rows = parseRows(
    callRow,
    await context.manager.query(
      `SELECT c.tool, c.operation, c.entries, c.occurred_at, c.received_at,
              count(*) OVER ()::int AS total
       FROM nodrail.runs r
       JOIN nodrail.unanswered_calls c
         ON c.workspace_id = r.workspace_id AND c.environment_id = r.environment_id
        AND c.run_ref = r.key_ref AND c.installation_id = r.installation_id
       WHERE r.workspace_id = $1 AND r.id = $2
       ORDER BY c.received_at DESC, c.id
       LIMIT ${UNANSWERED_CALLS_SHOWN}`,
      [context.workspaceId, runId],
    ),
  );
  if (!rows[0]) return null;
  return {
    total: rows[0].total,
    calls: rows.map((row) => ({
      tool: row.tool,
      operation: row.operation,
      entries: row.entries,
      at: row.occurred_at.toISOString(),
      receivedAt: row.received_at.toISOString(),
    })),
  };
}
