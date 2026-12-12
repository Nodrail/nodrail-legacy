import "server-only";
import {
  MAIN_AGENT,
  MAX_QUERY_GROUPS,
  compareGroups,
  sinceMs,
  sortRows,
  tidy,
  type Measure,
  type PolicyGate,
  type QueryAnswer,
  type QueryRow,
  type StepQuery,
  type StepRecord,
} from "@nodrail/sdk";
import { agentName } from "@nodrail/sdk/hook-runs";
import { REDACTED_RESOURCE } from "@nodrail/sdk/protocol";
import { z } from "zod";
import { seesWholeWorkspace } from "@/contracts/v1/access";
import { parseRows, type WorkspaceContext } from "@/server/db/context";
import { baseRunRefs } from "@/server/modules/outcomes/reads";
import { covers, type ReportAction } from "@/server/modules/reports/compute";
import { actionRow, paramKeys, toAction } from "@/server/modules/reports/index";
import { logicalIdFor } from "@/server/modules/policies/logical-id";
import { UNRECORDED_CODES } from "@/server/modules/runtime/unrecorded";
import { storedRunPolicy } from "@/server/modules/runs/policy";
import { findEnvironment } from "@/server/modules/workspaces";
import {
  Params,
  STEPS,
  connectedRecord,
  filtersOf,
  groupOf,
  measureColumns,
  measuresOf,
  mergeOf,
  ordered,
} from "./sql";

// The step query (`GET /runs/steps`, MCP `query_steps` with a token, and the
// console's Insights): steps aggregated in SQL, at most 90 days of them, at
// most MAX_QUERY_GROUPS + 1 groups and 100 listed steps come back; calls a
// gate covers are matched by the gates themselves, in batches.

type Row = { g: string | number | boolean | null } & Record<string, unknown>;
type Scope = { params: Params; query: StepQuery; agent: string | null };

const number = (value: unknown) =>
  value === null || value === undefined ? null : Number(value);

/**
 * $1 workspace, $2 environment, $3 the window's start; for steps, $4
 * whether the person sees the whole workspace and $5 who they are, as
 * reported steps are read.
 */
function scopeFor(
  context: WorkspaceContext,
  environmentId: string,
  query: StepQuery,
  reported = true,
): Scope {
  const since = new Date(Date.now() - sinceMs(query.since));
  return {
    params: new Params([
      context.workspaceId,
      environmentId,
      since,
      ...(reported
        ? [seesWholeWorkspace(context.role), context.principal.userId]
        : []),
    ]),
    query,
    agent: query.agent === undefined ? null : agentName(query.agent),
  };
}

/** count, sum, per_merged and first_pass, per group. */
async function stepRows(
  context: WorkspaceContext,
  { params, query, agent }: Scope,
  {
    measures,
    gates,
    bases,
  }: { measures: Measure[]; gates: readonly PolicyGate[]; bases: string[] },
) {
  const requirements = gates.flatMap((gate) => gate.requires);
  const group = groupOf(params, query);
  const columns = measureColumns(params, measures, requirements);
  const merged = measures.some((measure) => measure.kind === "per_merged")
    ? mergeOf(params.add(bases))
    : "LEFT JOIN LATERAL (SELECT NULL::text AS pr) merge ON true";
  const where = filtersOf(params, query, agent);
  const rows: Row[] = await context.manager.query(
    `WITH ${STEPS},
     kept AS (SELECT steps.*, merge.pr FROM steps ${merged} WHERE ${where})
     ${ordered(
       `SELECT ${group} AS g${columns.length ? `, ${columns.join(", ")}` : ""}
        FROM kept GROUP BY 1`,
       MAX_QUERY_GROUPS + 1,
     )}`,
    params.values,
  );
  return rows;
}

/**
 * Calls are read a batch at a time, oldest first, so no window's calls are
 * all held at once, and within a budget: past it the answer says it stopped
 * early. Tests narrow it.
 */
export const CALL_BUDGET = { batch: 2000, batches: 50, ms: 3000 };

/** Why gate_fail_rate stopped before the window's last call. */
export const GATE_CALLS_CUT =
  "gate_fail_rate counted the window's oldest calls only: it ran out of time or calls to read. Narrow the window or the query.";

const callRow = actionRow.extend({
  g: z.union([z.string(), z.number(), z.boolean()]).nullable(),
  held: z.boolean(),
  /** Whether the call was sent with no arguments at all, before any is picked. */
  bare: z.boolean(),
  /** The gate a host named when it denied the call, as the file names it. */
  host_denied_by: z.string().nullable(),
  /** created_at to the microsecond, which a Date can't hold: the cursor. */
  at_text: z.string(),
});

type CallGroups = Map<string, { g: Row["g"]; held: number; of: number }>;

/**
 * Keep the first MAX_QUERY_GROUPS + 1 groups in the answer's order: a group
 * dropped here sorts after that many others, so it never comes back.
 */
function bounded(groups: CallGroups) {
  if (groups.size <= 2 * (MAX_QUERY_GROUPS + 1)) return false;
  const kept = [...groups.entries()]
    .sort(([, a], [, b]) => compareGroups(a.g, b.g))
    .slice(0, MAX_QUERY_GROUPS + 1);
  groups.clear();
  for (const [id, tally] of kept) groups.set(id, tally);
  return true;
}

/**
 * One batch of the calls in the window after a cursor, in the order the
 * `action_requests_recent` index (workspace, environment, created_at) keeps
 * them, narrowed to the gates' tools and operations, or held by a gate
 * (Cloud's hold, or a host's denial naming one of `hostGates`), with the
 * group and filters of the step each was made in. A call refused before
 * it was recorded (see unrecorded.ts) is in no hook's ledger: past the
 * cheap filters above, it is left out, as a local read leaves it out. The cursor's parameters: its time, then its id.
 */
function callBatch(
  { params, query, agent }: Scope,
  gates: readonly PolicyGate[],
  hostGates: readonly string[],
) {
  const hosts = params.add(hostGates);
  const unrecorded = params.add(UNRECORDED_CODES);
  const tools = params.add(gates.map((gate) => gate.toolKey));
  const operations = params.add(gates.map((gate) => gate.operationKey));
  const keys = params.add(paramKeys([...gates]));
  const group = groupOf(params, query);
  const where = filtersOf(params, query, agent);
  const after = params.add(params.values[2]);
  const afterId = params.add(NO_CALL);
  return {
    cursor: [Number(after.slice(1)) - 1, Number(afterId.slice(1)) - 1],
    text: `WITH calls AS (
       SELECT ar.id, ar.run_id, ar.decided_by, ar.created_at,
              ar.run_seq::text AS run_seq, s.agent AS step_agent,
              ar.agent_id, ar.installation_id, ar.tool_key, ar.operation_key,
              ar.resource_kind, ar.resource_id, ar.run_hold,
              COALESCE((SELECT jsonb_object_agg(p.key, p.value)
                        FROM jsonb_each(ar.params_safe) p
                        WHERE p.key = ANY(${keys}::text[])), '{}') AS params_safe,
              coalesce(ar.params_safe, '{}') = '{}' AS bare,
              coalesce(s.agent, '${MAIN_AGENT}') AS agent,
              coalesce(s.keys, r.keys) AS keys,
              CASE WHEN s.id IS NULL
                   THEN jsonb_build_object('agent', '${MAIN_AGENT}')
                   ELSE ${connectedRecord("s")} END AS rec,
              coalesce(ar.run_hold->>'kind' = 'gate', false) AS held,
              CASE WHEN ar.decided_by = 'host'
                    AND ar.initial_evaluation = 'denied'
                    AND ar.host_rule_id = ANY(${hosts}::text[])
                   THEN ar.host_rule_id END AS host_denied_by,
              (ar.tool_key, ar.operation_key) IN (
                SELECT * FROM unnest(${tools}::text[], ${operations}::text[])) AS gated
       FROM nodrail.action_requests ar
       JOIN nodrail.runs r ON r.workspace_id = ar.workspace_id AND r.id = ar.run_id
       LEFT JOIN nodrail.run_steps s
         ON s.workspace_id = ar.workspace_id AND s.run_id = ar.run_id
        AND s.step_key = ar.step_key
       WHERE ar.workspace_id = $1 AND ar.environment_id = $2
         AND ar.created_at >= $3 AND ar.created_at >= ${after}::timestamptz
         AND (ar.created_at, ar.id) > (${after}::timestamptz, ${afterId}::uuid))
     SELECT id, run_id, decided_by, created_at, run_seq, step_agent AS agent, agent_id,
            installation_id, tool_key, operation_key, resource_kind,
            resource_id, run_hold, params_safe, bare, held, host_denied_by, ${group} AS g,
            created_at::text AS at_text
     FROM calls c WHERE (gated OR held OR host_denied_by IS NOT NULL) AND ${where}
       AND NOT EXISTS (
         SELECT 1 FROM nodrail.audit_events e
         WHERE e.workspace_id = $1 AND e.action_request_id = c.id
           AND (e.payload_safe->>'recorded' = 'false'
             OR e.decision_code = ANY(${unrecorded}::text[])))
     ORDER BY created_at, id LIMIT ${CALL_BUDGET.batch}`,
  };
}

const NO_CALL = "00000000-0000-0000-0000-000000000000";

/**
 * Whether a gate covers a call. As it matches one when deciding (`covers`:
 * its agent, installation, tool, operation, resource, conditions and
 * expiry); for a call its host reported without arguments, which keeps no
 * resource or parameters, as far as what was sent says: everything but the
 * resource and conditions, as a local read counts it by tool and operation.
 */
function gateCoversCall(gate: PolicyGate, action: ReportAction, bare: boolean) {
  if (covers(gate, action)) return true;
  // A call sent with any argument named its resource as it is, even one
  // literally named like the placeholder.
  if (
    action.decidedBy !== "host" ||
    action.descriptor.resourceId !== REDACTED_RESOURCE ||
    !bare
  )
    return false;
  const resource = { kind: gate.resource.kind, match: "any" as const };
  return covers({ ...gate, resource, conditions: [] }, action);
}

/**
 * gate_fail_rate, per group: the calls a gate covers (`gateCoversCall`),
 * and those a gate held, whoever decided them. Cloud holds a call with
 * `run_hold`; a host that decided names the gate that denied it by the id
 * the file gives it, which is the gate's stored id once made logical for
 * the environment, as the version stores it. The gates' own matching runs
 * here, a batch at a time, within CALL_BUDGET.
 */
async function gateRows(
  context: WorkspaceContext,
  scope: Scope,
  gates: readonly PolicyGate[],
  environmentId: string,
) {
  const { params } = scope;
  const hostGates = await gateIdsHostsNamed(
    context,
    params.values.slice(0, 3),
    new Set(gates.map((gate) => gate.id)),
    environmentId,
  );
  const { text, cursor } = callBatch(scope, gates, hostGates);
  const deadline = Date.now() + CALL_BUDGET.ms;
  const groups: CallGroups = new Map();
  let truncated = false;
  for (let batch = 1; ; batch += 1) {
    const rows = parseRows(
      callRow,
      await context.manager.query(text, params.values),
    );
    for (const row of rows) {
      const action = toAction(row);
      const held = row.held || row.host_denied_by !== null;
      if (
        !held &&
        !gates.some((gate) => gateCoversCall(gate, action, row.bare))
      )
        continue;
      const id = JSON.stringify(row.g);
      const tally = groups.get(id) ?? { g: row.g, held: 0, of: 0 };
      tally.of += 1;
      if (held) tally.held += 1;
      groups.set(id, tally);
    }
    truncated = bounded(groups) || truncated;
    if (rows.length < CALL_BUDGET.batch) return done(groups, truncated, false);
    if (batch >= CALL_BUDGET.batches || Date.now() >= deadline)
      return done(groups, true, true);
    const last = rows.at(-1)!;
    params.values[cursor[0]!] = last.at_text;
    params.values[cursor[1]!] = last.id;
  }
}

/**
 * The ids hosts named, as their files give them, for the gates that denied
 * calls in the window: each id hosts named once, kept when it is one of
 * these gates' stored ids made logical for the environment. A one-way
 * mapping, so it is read from the ids, and the call batches then read only
 * the denials it keeps.
 */
async function gateIdsHostsNamed(
  { manager }: WorkspaceContext,
  [workspace, environment, since]: unknown[],
  gateIds: ReadonlySet<string>,
  environmentId: string,
) {
  const named: { id: string }[] = await manager.query(
    `SELECT DISTINCT ar.host_rule_id AS id
     FROM nodrail.action_requests ar
     WHERE ar.workspace_id = $1 AND ar.environment_id = $2
       AND ar.created_at >= $3 AND ar.decided_by = 'host'
       AND ar.initial_evaluation = 'denied' AND ar.host_rule_id IS NOT NULL`,
    [workspace, environment, since],
  );
  return named
    .map(({ id }) => id)
    .filter((id) => gateIds.has(logicalIdFor(environmentId, id)));
}

function done(groups: CallGroups, truncated: boolean, cut: boolean) {
  const rows = [...groups.values()].sort((a, b) => compareGroups(a.g, b.g));
  return { rows: rows as Row[], truncated, cut };
}

/** The newest matching steps, with what Cloud keeps of each; ties by run, then step, as the SDK orders them. */
async function listed(context: WorkspaceContext, scope: Scope, limit: number) {
  const { params, query, agent } = scope;
  const where = filtersOf(params, query, agent);
  const rows: { run_name: string; step: string; at: Date; rec: StepRecord }[] =
    await context.manager.query(
      `WITH ${STEPS}
       SELECT run_name, step, at, rec FROM steps WHERE ${where}
       ORDER BY at DESC, run_name COLLATE "C", step COLLATE "C"
       LIMIT ${params.add(limit)}`,
      params.values,
    );
  return rows.map((row) => ({
    run: row.run_name,
    step: row.step,
    at: row.at.toISOString(),
    record: row.rec,
  }));
}

function valueOf(measure: Measure, index: number, row: Row | undefined) {
  const at = (name: string) => number(row?.[name]);
  const name = `m${index}`;
  switch (measure.kind) {
    case "count":
      return at(name) ?? 0;
    case "sum":
      return tidy(at(name));
    case "first_pass":
      return { count: at(name) ?? 0, of: at(`${name}_of`) ?? 0 };
    case "per_merged":
      return { sum: tidy(at(name)), merged: at(`${name}_of`) ?? 0 };
    case "gate_fail_rate":
      return { held: at("held") ?? 0, of: at("of") ?? 0 };
  }
}

/** Steps' and calls' groups as one answer. */
function joined(measures: Measure[], steps: Row[], calls: Row[] | null) {
  const groups = new Map<string, { step?: Row; call?: Row; group: Row["g"] }>();
  const at = (row: Row) => {
    const id = JSON.stringify(row.g);
    const held = groups.get(id) ?? { group: row.g };
    groups.set(id, held);
    return held;
  };
  for (const row of steps) at(row).step = row;
  for (const row of calls ?? []) at(row).call = row;
  return sortRows([...groups.values()]).map(
    ({ group, step, call }): QueryRow => ({
      group,
      values: Object.fromEntries(
        measures.map((measure, index) => [
          measure.text,
          valueOf(
            measure,
            index,
            measure.kind === "gate_fail_rate" ? call : step,
          ),
        ]),
      ),
    }),
  );
}

/** `GET /runs/steps`: the step query over this environment. */
export async function querySteps(
  context: WorkspaceContext,
  environmentSlug: string,
  query: StepQuery,
): Promise<QueryAnswer> {
  const environment = await findEnvironment(context, environmentSlug);
  const measures = measuresOf(query);
  const uses = (kind: Measure["kind"]) =>
    measures.some((measure) => measure.kind === kind);
  const gates =
    uses("first_pass") || uses("gate_fail_rate")
      ? (await storedRunPolicy(context, environment.id)).gates
      : [];
  const steps = await stepRows(
    context,
    scopeFor(context, environment.id, query),
    {
      measures,
      gates,
      bases: uses("per_merged")
        ? await baseRunRefs(context, environment.id)
        : [],
    },
  );
  const calls = uses("gate_fail_rate")
    ? await gateRows(
        context,
        scopeFor(context, environment.id, query, false),
        gates,
        environment.id,
      )
    : null;
  const rows = joined(measures, steps, calls?.rows ?? null);
  const truncated =
    rows.length > MAX_QUERY_GROUPS ||
    steps.length > MAX_QUERY_GROUPS ||
    Boolean(calls && (calls.truncated || calls.rows.length > MAX_QUERY_GROUPS));
  return {
    ...(calls?.cut ? { notes: [GATE_CALLS_CUT] } : {}),
    source: "cloud",
    since: query.since,
    group_by: query.group_by ?? null,
    measures: query.measures,
    rows: rows.slice(0, MAX_QUERY_GROUPS),
    truncated,
    ...(query.list
      ? {
          steps: await listed(
            context,
            scopeFor(context, environment.id, query),
            query.list,
          ),
        }
      : {}),
  };
}
