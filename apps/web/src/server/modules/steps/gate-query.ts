import "server-only";
import {
  sinceMs,
  tidy,
  type PolicyDocument,
  type RunEvent,
  type StepQuery,
} from "@nodrail/sdk";
import { agentName } from "@nodrail/sdk/hook-runs";
import {
  bindQuery,
  countedAnswer,
  fetchedHistory,
  queriesRead,
  readsQueries,
  uncountedReasons,
  type HistoryReader,
  type QueryNeed,
} from "@nodrail/sdk/yaml";
import type { EntityManager } from "typeorm";
import {
  queryStatusQuery,
  type QueryCount,
  type QueryStatusDto,
} from "@/contracts/v1/gate-query";
import { AppError, parseInput } from "@/server/db/context";
import type { RuntimeContext } from "@/server/db/runtime-context";
import { logicalIdFor } from "@/server/modules/policies/logical-id";
import {
  pinnedRevision,
  requirePolicyOwnership,
} from "@/server/modules/runtime/policy-revision";
import {
  Params,
  connectedRecord,
  filtersOf,
  measureColumns,
  measuresOf,
} from "./sql";

// A gate's requirement on a saved query, counted here for a connected
// project: over the finished steps that hosts of this project sent with
// their own credentials, never the ones a person reported with an API token.
// The credential alone says which workspace, environment and project.

/** Whose steps count; `projectId` null: hosts enrolled in no project. */
export type CountScope = {
  manager: EntityManager;
  workspaceId: string;
  environmentId: string;
  projectId: string | null;
};

/**
 * The steps one count reads, and the time all the counts of one decision
 * take together. Past either there is no count at all: a sum of some of the
 * steps can be higher than the sum of them all. Tests narrow it.
 */
export const GATE_COUNT_BOUNDS = { steps: 100_000, ms: 2_000 };

/** Postgres's code for a statement past its `statement_timeout`. */
const CANCELED = "57014";
const ranOutOfTime = (error: unknown) =>
  (error as { driverError?: { code?: unknown } }).driverError?.code ===
  CANCELED;

/** A count, inside `ms`, in a savepoint so that running out leaves the caller's transaction whole. */
async function withinTime<T>(
  manager: EntityManager,
  ms: number,
  count: () => Promise<T>,
): Promise<T | null> {
  await manager.query("SAVEPOINT gate_query");
  try {
    await manager.query(`SELECT set_config('statement_timeout', $1, true)`, [
      `${Math.ceil(ms)}ms`,
    ]);
    return await count();
  } catch (error) {
    if (ranOutOfTime(error)) return null;
    throw error;
  } finally {
    // Only read: going back also restores the transaction's own time limit.
    await manager.query("ROLLBACK TO SAVEPOINT gate_query");
    await manager.query("RELEASE SAVEPOINT gate_query");
  }
}

/**
 * Whether the step started after the last report its runs had refused
 * (`unrecorded_seq`), as `runEvents` has it for every other gate: a step
 * whose start the server never saw doesn't count either. Runs of one key
 * value are about the same work, so a mark in one is a mark in them all;
 * without a key, only in its own.
 */
const wholeSince = (keys: string | null) => {
  const theirs = keys
    ? `(SELECT max(g.unrecorded_seq) FROM nodrail.runs g
        JOIN nodrail.installations gi
          ON gi.workspace_id = g.workspace_id AND gi.id = g.installation_id
        WHERE g.workspace_id = $1 AND g.environment_id = $2
          AND g.unrecorded_seq IS NOT NULL AND g.keys @> ${keys}::jsonb
          AND gi.enrollment_project_id IS NOT DISTINCT FROM $4::uuid)`
    : "NULL";
  return `coalesce(s.started_seq > coalesce(greatest(r.unrecorded_seq, ${theirs}), 0), false)`;
};

/** The query's measures over the project's steps, or why there are none. */
export async function countSteps(
  scope: CountScope,
  query: StepQuery,
  deadline = Date.now() + GATE_COUNT_BOUNDS.ms,
): Promise<QueryCount> {
  const left = deadline - Date.now();
  if (left <= 0) return { values: null, problem: "timeout" };
  const { steps: most } = GATE_COUNT_BOUNDS;
  const params = new Params([
    scope.workspaceId,
    scope.environmentId,
    sinceMs(query.since) / 1000,
    scope.projectId,
  ]);
  const measures = measuresOf(query);
  const agent = query.agent === undefined ? null : agentName(query.agent);
  // The run's value of the key finds the steps; only their own counts them.
  const { keys, ...unkeyed } = query;
  const where = filtersOf(params, unkeyed, agent);
  const asked = keys && Object.keys(keys).length ? params.add(keys) : null;
  const counted = asked ? `coalesce(keys @> ${asked}::jsonb, false)` : "true";
  const theirs = asked ? `(run_keys @> ${asked}::jsonb OR ${counted})` : "true";
  const columns = measureColumns(params, measures, []);
  const rows = await withinTime(
    scope.manager,
    left,
    (): Promise<Record<string, number | null>[]> =>
      scope.manager.query(
        `WITH steps AS (
           SELECT s.agent, s.keys, r.keys AS run_keys, ${connectedRecord("s")} AS rec,
                  ${wholeSince(asked)} AS whole
           FROM nodrail.run_steps s
           JOIN nodrail.runs r ON r.workspace_id = s.workspace_id AND r.id = s.run_id
           JOIN nodrail.installations i
             ON i.workspace_id = r.workspace_id AND i.id = r.installation_id
           WHERE s.workspace_id = $1 AND r.environment_id = $2
             AND s.finished_at >= now() - make_interval(secs => $3)
             AND s.undated IS NOT TRUE
             AND i.enrollment_project_id IS NOT DISTINCT FROM $4::uuid),
         matched AS (
           SELECT rec, whole, ${counted} AS counted FROM steps
           WHERE ${theirs} AND ${where} LIMIT ${most + 1})
         SELECT (SELECT count(*)::int FROM matched) AS steps,
                (SELECT count(*)::int FROM matched WHERE NOT counted) AS uncounted,
                (SELECT count(*)::int FROM matched WHERE counted AND NOT whole) AS unrecorded,
                ${columns.join(", ")}
         FROM matched WHERE counted AND whole`,
        params.values,
      ),
  );
  if (rows === null) return { values: null, problem: "timeout" };
  const row = rows[0]!;
  if (Number(row.steps) > most)
    return { values: null, problem: "too_many_steps" };
  return {
    values: Object.fromEntries(
      measures.map(({ text }, index) => {
        const value = row[`m${index}`] ?? null;
        return [text, value === null ? null : tidy(Number(value))];
      }),
    ),
    ...(asked ? { uncounted: Number(row.uncounted) } : {}),
    ...(row.unrecorded ? { unrecorded: Number(row.unrecorded) } : {}),
  };
}

/**
 * The status for a host's own credential. The requirement is found in the
 * policy version the host pins, published for its own project; an unknown
 * one is `NOT_FOUND`, and a value that doesn't fit it `INVALID_INPUT`.
 */
export async function runtimeQueryStatus(
  context: RuntimeContext,
  rawQuery: unknown,
): Promise<QueryStatusDto> {
  const asked = parseInput(queryStatusQuery, rawQuery);
  await requirePolicyOwnership(context);
  const revision = await pinnedRevision(
    context,
    asked.policy_digest,
    asked.workspace_revision,
  );
  const policy = revision?.run_policy as {
    gates?: { id: string; queries?: QueryNeed[] }[];
  } | null;
  const id = logicalIdFor(context.environmentId, asked.gate);
  const need = policy?.gates?.find((gate) => gate.id === id)?.queries?.[
    asked.requirement
  ];
  if (!need) throw new AppError("NOT_FOUND");
  if ((need.per === null) !== (asked.value === undefined))
    throw new AppError("INVALID_INPUT");
  const { policy_digest, gate, requirement, value = null } = asked;
  return {
    asked: { policy_digest, gate, requirement, value },
    ...(await countSteps(
      { ...context, projectId: context.enrollmentProjectId ?? null },
      bindQuery(need, value),
    )),
  };
}

/** The run's keys as its ledger would hold them: what `per` is bound to. */
export async function keyEvents(
  { manager, workspaceId }: Pick<CountScope, "manager" | "workspaceId">,
  runId: string,
): Promise<RunEvent[]> {
  const [run]: { keys: Record<string, string> | null; created_at: Date }[] =
    await manager.query(
      `SELECT keys, created_at FROM nodrail.runs
       WHERE workspace_id = $1 AND id = $2`,
      [workspaceId, runId],
    );
  return Object.entries(run?.keys ?? {}).map(([name, value]) => ({
    type: "run.key",
    at: run!.created_at.toISOString(),
    name,
    value,
    source: "hook",
  }));
}

/**
 * What a decision made here reads its gates' queries from: each one the call
 * needs, counted before it is decided. Null when no gate reads a query.
 */
export async function gateHistory(
  scope: CountScope,
  document: PolicyDocument,
  decide: (history: HistoryReader) => unknown,
): Promise<HistoryReader | null> {
  if (!readsQueries(document)) return null;
  const deadline = Date.now() + GATE_COUNT_BOUNDS.ms;
  const counted = [];
  for (const query of queriesRead(decide)) {
    const answer = await countSteps(scope, query, deadline);
    counted.push([
      query,
      answer.values === null
        ? uncountedReasons[answer.problem]
        : countedAnswer(query, answer.values, answer),
    ] as const);
  }
  return fetchedHistory(counted, "it wasn't counted for this call");
}
