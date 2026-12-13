// The step query in SQL, over what Cloud keeps: connected runs' finished
// steps and the steps local hooks reported, each once, in a window of at
// most 90 days. Every value comes in as a parameter; only names the SDK's
// grammar checked (paths, measures) shape the text, and they too are
// parameters. Pure: the statements and their parameters.
import {
  keyReferenced,
  parseMeasure,
  requirementWhere,
  type Measure,
  type Requirement,
  type StepQuery,
} from "@nodrail/sdk";
import { SHARED_ONLY } from "@/server/db/receipt-scrub";

type CompiledCondition = NonNullable<Requirement["where"]>[number];

/** Positional parameters, numbered as they are added. */
export class Params {
  readonly values: unknown[] = [];
  constructor(first: unknown[] = []) {
    this.values.push(...first);
  }
  add(value: unknown) {
    this.values.push(value);
    return `$${this.values.length}`;
  }
  path(path: string | string[]) {
    return `${this.add(Array.isArray(path) ? path : path.split("."))}::text[]`;
  }
}

/**
 * A step's record as the SDK's `StepRecord` names it. `value` only when the
 * step keeps nothing but what its contract shares; a fixed receipt's other
 * keys never reach Cloud. `revision`, the agent's definition digest, when
 * the hook sent one.
 */
export const connectedRecord = (s: string) => `jsonb_build_object(
  'agent', ${s}.agent, 'verdict', ${s}.verdict,
  'findings', coalesce(${s}.receipt->'contract'->'findings', ${s}.receipt->'findings'),
  'usage', coalesce(${s}.receipt->'usage', '{}'::jsonb),
  'state', ${s}.receipt->'contract'->'state',
  'contract', ${s}.receipt->'contract'->'name',
  'value', CASE WHEN ${s}.receipt->>'text' = '${SHARED_ONLY}'
                THEN ${s}.receipt->'contract'->'value' END,
  'revision', ${s}.revision)`;

/** How far apart a step's two copies may finish and still be one step. */
const SAME_FINISH = "interval '5 minutes'";

/**
 * The finished steps in the window, connected and reported. Only reports
 * bound to a project and machine count (a schema-1 or unbound report can't
 * be told apart from the connected step it may repeat). A reported step
 * that connected mode also sent counts once, as the connected step: the
 * same run, step and agent, from the project's enrolled installation, or,
 * when that installation has no enrollment to compare, finished within
 * SAME_FINISH of the report. A connected step counts for its own keys, or
 * its run's when its hook sent none; one nobody can date is in no window.
 * $1 workspace, $2 environment, $3 window start, $4 sees the whole
 * workspace, $5 the person.
 */
export const STEPS = `
connected AS (
  SELECT r.key_ref AS run_ref, 'connected:' || s.run_id::text AS run_id,
         r.key AS run_name, s.step_key AS step, s.agent, s.finished_at AS at,
         coalesce(s.keys, r.keys) AS keys, ${connectedRecord("s")} AS rec,
         s.receipt->'contract'->>'contract' AS digest
  FROM nodrail.run_steps s
  JOIN nodrail.runs r ON r.workspace_id = s.workspace_id AND r.id = s.run_id
  WHERE s.workspace_id = $1 AND r.environment_id = $2
    AND s.finished_at >= $3 AND s.undated IS NOT TRUE),
finishes AS (
  SELECT DISTINCT ON (e.user_id, e.project_id, e.machine, e.run, e.step)
         e.user_id, e.project_id, e.machine, e.run, e.step,
         e.agent, e.occurred_at, e.keys, e.details
  FROM nodrail.reported_events e
  WHERE e.workspace_id = $1 AND e.environment_id = $2 AND e.occurred_at >= $3
    AND e.kind = 'run.event' AND e.source = 'local' AND e.run_event = 'step.finished'
    AND e.project_id IS NOT NULL AND e.machine IS NOT NULL
    AND e.run IS NOT NULL AND e.step IS NOT NULL AND e.agent IS NOT NULL
    AND ($4 OR e.user_id = $5)
  ORDER BY e.user_id, e.project_id, e.machine, e.run, e.step,
           e.occurred_at DESC, e.received_at DESC, e.id DESC),
reported AS (
  SELECT f.run AS run_ref,
         concat_ws('/', 'reported', f.user_id, f.project_id, f.machine, f.run) AS run_id,
         f.run AS run_name, f.step, lower(f.agent) AS agent,
         f.occurred_at AS at, f.keys,
         jsonb_build_object(
           'agent', lower(f.agent), 'verdict', f.details->'verdict',
           'findings', f.details->'findings',
           'usage', jsonb_strip_nulls(jsonb_build_object(
             'tokens', f.details->'tokens', 'usd', f.details->'usd')),
           'state', f.details->'receiptState', 'contract', NULL,
           'value', projection.payload,
           'revision', f.details->'revision') AS rec,
         f.details->>'receiptContract' AS digest
  FROM finishes f
  LEFT JOIN LATERAL (
    SELECT ce.payload FROM nodrail.contract_events ce
    WHERE ce.workspace_id = $1 AND ce.environment_id = $2
      AND ce.authority = 'reported' AND ce.surface = 'receipt'
      AND ce.capture = 'captured' AND ce.validation = 'valid'
      AND ce.projection_validation = 'valid'
      AND ce.user_id = f.user_id AND ce.project_id = f.project_id
      AND ce.machine = f.machine AND ce.run = f.run AND ce.step = f.step
      AND ce.agent = f.agent AND ce.contract_digest = f.details->>'receiptContract'
      AND ce.occurred_at = f.occurred_at
    ORDER BY ce.received_at DESC, ce.id DESC
    LIMIT 1) projection ON true
  WHERE NOT EXISTS (
    SELECT 1 FROM nodrail.runs r
    JOIN nodrail.installations i
      ON i.workspace_id = r.workspace_id AND i.id = r.installation_id
    JOIN nodrail.run_steps s
      ON s.workspace_id = r.workspace_id AND s.run_id = r.id
    WHERE r.workspace_id = $1 AND r.environment_id = $2 AND r.key_ref = f.run
      AND s.step_key = f.step AND s.agent = lower(f.agent)
      AND s.finished_at IS NOT NULL
      AND CASE WHEN i.enrollment_project_id IS NULL
                 OR i.enrollment_owner_id IS NULL
                 OR i.enrollment_machine_id IS NULL
            THEN s.finished_at BETWEEN f.occurred_at - ${SAME_FINISH}
                                   AND f.occurred_at + ${SAME_FINISH}
            ELSE i.enrollment_project_id = f.project_id
             AND i.enrollment_owner_id = f.user_id
             AND replace(i.enrollment_machine_id::text, '-', '') = f.machine
          END)),
steps AS (
  SELECT *, row_number() OVER (
              PARTITION BY run_id, agent ORDER BY at, step) = 1 AS first
  FROM (SELECT * FROM connected UNION ALL SELECT * FROM reported) every)`;

const SCALAR = `IN ('string', 'number', 'boolean')`;

/** A scalar field of `rec`, as jsonb, or null. */
const field = (params: Params, path: string) => {
  const at = params.path(path);
  return `CASE WHEN jsonb_typeof(rec #> ${at}) ${SCALAR} THEN rec #> ${at} END`;
};

/** What the rows are grouped by, as jsonb. */
export function groupOf(params: Params, query: StepQuery) {
  if (!query.group_by) return "NULL::jsonb";
  const key = keyReferenced(query.group_by);
  return key
    ? `to_jsonb(keys->>${params.add(key)})`
    : field(params, query.group_by);
}

/** The query's filters, on `agent`, `keys` and `rec`. */
export function filtersOf(
  params: Params,
  query: StepQuery,
  agent: string | null,
) {
  const parts = ["true"];
  if (agent !== null) parts.push(`agent = ${params.add(agent)}`);
  if (query.keys && Object.keys(query.keys).length)
    parts.push(`keys @> ${params.add(JSON.stringify(query.keys))}::jsonb`);
  for (const [path, values] of Object.entries(query.where ?? {})) {
    const at = params.path(path);
    parts.push(
      `jsonb_typeof(rec #> ${at}) ${SCALAR} AND rec #>> ${at} = ANY(${params.add(values)}::text[])`,
    );
  }
  return parts.join(" AND ");
}

/** A condition on the step's record, as the SDK's `matchWhere` holds it. */
function conditionOf(params: Params, condition: CompiledCondition) {
  const found = `(rec #> ${params.path(condition.path)})`;
  if (condition.op === "eq")
    return `${found} = ${params.add(JSON.stringify(condition.value))}::jsonb`;
  if (condition.op === "in")
    return `${found} = ANY(${params.add(condition.values.map((value) => JSON.stringify(value)))}::jsonb[])`;
  const numeric = typeof (condition.min ?? condition.max) === "number";
  const text = numeric
    ? `(${found} #>> '{}')::numeric`
    : `(${found} #>> '{}') COLLATE "C"`;
  const cast = numeric ? "::numeric" : "::text";
  return [
    `jsonb_typeof(${found}) = '${numeric ? "number" : "string"}'`,
    ...(condition.min === null
      ? []
      : [`${text} >= ${params.add(condition.min)}${cast}`]),
    ...(condition.max === null
      ? []
      : [`${text} <= ${params.add(condition.max)}${cast}`]),
  ].join(" AND ");
}

/** Whether any requirement accepts the step's receipt, as `accepts` does. */
export function acceptedBy(
  params: Params,
  requirements: readonly Requirement[],
) {
  if (!requirements.length) return "false";
  return requirements
    .map((requirement) => {
      // Nothing to accept by: no verdicts and no contract to read where with.
      if (!requirement.contract && !requirement.verdicts.length) return "false";
      const parts = [`agent = ${params.add(requirement.agent)}`];
      if (requirement.contract)
        parts.push(
          `rec->>'state' = 'valid'`,
          `digest = ${params.add(requirement.contract)}`,
        );
      for (const condition of requirementWhere(requirement))
        parts.push(conditionOf(params, condition));
      return `(${parts.join(" AND ")})`;
    })
    .join(" OR ");
}

const numberAt = (params: Params, path: string) => {
  const at = params.path(path);
  return `CASE WHEN jsonb_typeof(rec #> ${at}) = 'number' THEN (rec #>> ${at})::numeric END`;
};

/** Each step measure as a column, named by its position. */
export function measureColumns(
  params: Params,
  measures: Measure[],
  requirements: readonly Requirement[],
) {
  const checked = [...new Set(requirements.map((each) => each.agent))];
  return measures.flatMap((measure, index) => {
    const name = `m${index}`;
    if (measure.kind === "count") return [`count(*)::int AS ${name}`];
    if (measure.kind === "sum")
      return [`sum(${numberAt(params, measure.path)})::float8 AS ${name}`];
    if (measure.kind === "per_merged")
      return [
        `sum(${numberAt(params, measure.path)}) FILTER (WHERE pr IS NOT NULL)::float8 AS ${name}`,
        `count(DISTINCT pr)::int AS ${name}_of`,
      ];
    if (measure.kind === "first_pass") {
      const first = `first AND agent = ANY(${params.add(checked)}::text[])`;
      return [
        `count(*) FILTER (WHERE ${first} AND (${acceptedBy(params, requirements)}))::int AS ${name}`,
        `count(*) FILTER (WHERE ${first})::int AS ${name}_of`,
      ];
    }
    return [];
  });
}

/**
 * Grouped rows (a `g` column) in the SDK's `sortRows` order, so both sides
 * keep the same groups when they cut the answer: booleans, numbers, then
 * text by code point (the "C" collation of UTF-8), no value last.
 */
export const ordered = (grouped: string, limit: number) => `
  SELECT * FROM (${grouped}) grouped
  ORDER BY (g IS NULL), jsonb_typeof(g),
    CASE WHEN jsonb_typeof(g) = 'boolean' THEN (g #>> '{}')::boolean END,
    CASE WHEN jsonb_typeof(g) = 'number' THEN (g #>> '{}')::numeric END,
    (g #>> '{}') COLLATE "C"
  LIMIT ${limit}`;

/**
 * The pull request each step's work went into: the first merge, from its
 * run's branch, at or after the step finished (as outcomes attribute a
 * run's cost to each merge). A base branch's runs merge none. Its $
 * parameter: the base branches' run refs.
 */
export const mergeOf = (bases: string) => `LEFT JOIN LATERAL (
    SELECT o.repository || '#' || o.pr_number AS pr
    FROM nodrail.pr_outcomes o
    WHERE o.workspace_id = $1 AND o.environment_id = $2
      AND o.run_ref = steps.run_ref AND o.merged_at >= steps.at
      AND NOT (steps.run_ref = ANY(${bases}::text[]))
    ORDER BY o.merged_at, o.id LIMIT 1) merge ON true`;

export const measuresOf = (query: StepQuery) =>
  query.measures.map((text) => parseMeasure(text)!);
