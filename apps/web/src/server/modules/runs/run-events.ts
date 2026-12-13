import "server-only";
import { MAIN_AGENT, type RunEvent } from "@nodrail/sdk";
import type { EntityManager } from "typeorm";
import { z } from "zod";
import { AppError, parseRows } from "@/server/db/context";

// A run's history as Cloud keeps it, read as the engine reads a ledger: its
// steps, its calls (keyed, with their input digest, for loop guards) and,
// for a `failures` guard, what the client said became of each call.

type Scope = { manager: EntityManager; workspaceId: string };

/** A receipt read against its declared contract, as a run event carries it. */
export type ReceiptRecord = NonNullable<
  Extract<RunEvent, { type: "step.finished" }>["receipt"]
>;

/** Past this, a run is too long to decide on; the integration starts another. */
export const MAX_EVENTS = 20_000;

/** A finished step's receipt, as run_steps keeps it. */
export const storedReceipt = z.object({
  findings: z.array(z.string()).optional(),
  usage: z
    .object({ tokens: z.number().optional(), usd: z.number().optional() })
    .optional(),
  /** Read against a declared receipt contract, as the engine records it. */
  contract: z.custom<ReceiptRecord>().optional(),
});

const eventRow = z.object({
  kind: z.enum(["started", "action", "finished", "result"]),
  id: z.string().nullable(),
  digest: z.string().nullable(),
  at: z.date(),
  step_key: z.string().nullable(),
  agent: z.string().nullable(),
  verdict: z.string().nullable(),
  receipt: storedReceipt.nullable(),
  tool_key: z.string().nullable(),
  operation_key: z.string().nullable(),
  initial_evaluation: z.string().nullable(),
  change: z.boolean().nullable(),
});

const outcomeOf: Record<
  string,
  Extract<RunEvent, { type: "action" }>["outcome"]
> = {
  ready: "allow",
  denied: "deny",
};

/**
 * A call Cloud keeps, by the key loop guards join its result on. Its input
 * digest is the descriptor's: the same call, with the same parameters.
 */
export const cloudCallKey = (actionId: string) => `cloud:${actionId}`;

type EventRow = z.infer<typeof eventRow>;

/** What the client said became of a call Cloud keeps. */
const resultEvent = (row: EventRow, agent: string, at: string): RunEvent => ({
  type: "action.result",
  step: row.step_key,
  agent,
  at,
  key: cloudCallKey(row.id ?? ""),
  execution: row.verdict === "success" ? "succeeded" : "failed",
});

/** A call, keyed and with its input digest when Cloud keeps it. */
const actionEvent = (row: EventRow, agent: string, at: string): RunEvent => ({
  type: "action",
  step: row.step_key,
  agent,
  at,
  tool: row.tool_key ?? "",
  operation: row.operation_key ?? "",
  outcome: outcomeOf[row.initial_evaluation ?? ""] ?? "none",
  change: row.change === true,
  ...(row.id ? { key: cloudCallKey(row.id) } : {}),
  ...(row.digest ? { input_sha256: row.digest } : {}),
});

const finishedEvent = (row: EventRow, agent: string, at: string): RunEvent => ({
  type: "step.finished",
  step: row.step_key ?? "",
  agent,
  at,
  verdict: row.verdict,
  findings: row.receipt?.findings ?? [],
  usage: row.receipt?.usage ?? {},
  ...(row.receipt?.contract ? { receipt: row.receipt.contract } : {}),
});

function toEvent(row: EventRow): RunEvent {
  const at = row.at.toISOString();
  const agent = row.agent ?? MAIN_AGENT;
  switch (row.kind) {
    case "result":
      return resultEvent(row, agent, at);
    case "action":
      return actionEvent(row, agent, at);
    case "started":
      return { type: "step.started", step: row.step_key ?? "", agent, at };
    default:
      return finishedEvent(row, agent, at);
  }
}

/** The agent an action is recorded under, as runs read it. */
const actionAgent = `CASE WHEN to_jsonb(i)->>'enrollment_project_id' IS NULL THEN s.agent ELSE a.external_key END`;

/**
 * Everything recorded in a run, in the order it was recorded: by its place in
 * the run, never by a clock. Deciding an action that is already recorded
 * counts only the actions before it, and every step up to now. `results`
 * (a `failures` loop guard): each action's first reported outcome too, after
 * the rest; a guard joins it to its action by key, not by place.
 *
 * Where the run misses something (`unrecorded_seq`), steps begun before it
 * come without their start. A gate takes no finish whose start it doesn't
 * see, so what is missing, a change or a later `fail`, can't open one: the
 * review has to be done again.
 */
export async function runEvents(
  { manager, workspaceId }: Scope,
  runId: string,
  beforeActionId: string | null = null,
  { results = false }: { results?: boolean } = {},
): Promise<RunEvent[]> {
  const rows = parseRows(
    eventRow,
    await manager.query(
      `SELECT kind, id, digest, at, step_key, agent, verdict, receipt, tool_key,
              operation_key, initial_evaluation, change
       FROM (
         SELECT 'started' AS kind, NULL::text AS id, NULL AS digest,
                s.started_seq AS seq, s.started_at AS at,
                s.step_key, s.agent, NULL AS verdict, NULL::jsonb AS receipt,
                NULL AS tool_key, NULL AS operation_key,
                NULL AS initial_evaluation, NULL::boolean AS change
         FROM nodrail.run_steps s
         WHERE s.workspace_id = $1 AND s.run_id = $2 AND s.started_seq IS NOT NULL
           AND s.started_seq > COALESCE((
             SELECT r.unrecorded_seq FROM nodrail.runs r
             WHERE r.workspace_id = $1 AND r.id = $2), 0)
         UNION ALL
         SELECT 'finished', NULL, NULL, s.finished_seq, s.finished_at,
                s.step_key, s.agent, s.verdict, s.receipt, NULL, NULL, NULL, NULL
         FROM nodrail.run_steps s
         WHERE s.workspace_id = $1 AND s.run_id = $2 AND s.finished_seq IS NOT NULL
         UNION ALL
         -- A change counts once it went ahead: once it was given its permit,
         -- or, decided on its host, once the host allowed it.
         SELECT 'action', ar.id::text, ar.descriptor_digest, ar.run_seq,
                ar.created_at, ar.step_key, ${actionAgent}, NULL,
                NULL, ar.tool_key, ar.operation_key, ar.initial_evaluation,
                ar.run_change AND (
                  (ar.decided_by = 'host' AND ar.initial_evaluation = 'ready')
                  OR EXISTS (
                    SELECT 1 FROM nodrail.decision_permits p
                    WHERE p.workspace_id = ar.workspace_id
                      AND p.action_request_id = ar.id))
         FROM nodrail.action_requests ar
         JOIN nodrail.installations i ON i.workspace_id = ar.workspace_id AND i.id = ar.installation_id
         JOIN nodrail.agents a ON a.workspace_id = ar.workspace_id AND a.id = ar.agent_id
         LEFT JOIN nodrail.run_steps s
           ON s.workspace_id = ar.workspace_id AND s.run_id = ar.run_id
          AND s.step_key = ar.step_key
         WHERE ar.workspace_id = $1 AND ar.run_id = $2 AND ar.access_epoch <> 0
           AND ($3::uuid IS NULL OR ar.run_seq < (
             SELECT run_seq FROM nodrail.action_requests
             WHERE workspace_id = $1 AND id = $3))
         UNION ALL
         -- What the client said became of each call: its first report.
         SELECT 'result', ar.id::text, NULL, NULL, first.received_at,
                ar.step_key, ${actionAgent}, first.outcome, NULL, NULL, NULL,
                NULL, NULL
         FROM nodrail.action_requests ar
         JOIN nodrail.installations i ON i.workspace_id = ar.workspace_id AND i.id = ar.installation_id
         JOIN nodrail.agents a ON a.workspace_id = ar.workspace_id AND a.id = ar.agent_id
         LEFT JOIN nodrail.run_steps s
           ON s.workspace_id = ar.workspace_id AND s.run_id = ar.run_id
          AND s.step_key = ar.step_key
         JOIN LATERAL (
           SELECT cr.outcome, cr.received_at FROM nodrail.client_reports cr
           WHERE cr.workspace_id = ar.workspace_id AND cr.action_request_id = ar.id
           ORDER BY cr.received_at, cr.id LIMIT 1
         ) first ON first.outcome IN ('success', 'failure')
         WHERE $4 AND ar.workspace_id = $1 AND ar.run_id = $2
           AND ar.access_epoch <> 0
       ) events
       ORDER BY seq NULLS LAST, at
       LIMIT ${MAX_EVENTS}`,
      [workspaceId, runId, beforeActionId, results],
    ),
  );
  if (rows.length >= MAX_EVENTS) throw new AppError("RUN_TOO_LONG");
  return rows.map(toEvent);
}
