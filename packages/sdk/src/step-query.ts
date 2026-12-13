// One read over finished steps: filters, a grouping and measures, the same
// locally (step-reducer.ts, over the run ledger), in Cloud (the control
// plane compiles the same query to SQL) and over MCP. Nothing is built in: a
// path names a field of the step's record, `key.<name>` a declared key, and
// a team saves the queries it reads often under `queries:` in nodrail.yaml.
// Pure: no Node module, so the control plane and browsers can use it.
import { z } from "zod";
import { KEY_NAME, KEY_REFERENCE, KEY_VALUE } from "./keys.ts";
import type { PolicyGate, Requirement } from "./policies.ts";
import type { JobState } from "./runs.ts";
import {
  describeWhere,
  requirementWhere,
  stepRecord,
  type StepRecord,
} from "./run-receipts.ts";
import { valueAt } from "./shapes/validate.ts";

export { describeWhere, requirementWhere, stepRecord, type StepRecord };

/** A field of a step's record: up to five names joined by dots. */
export const STEP_PATH =
  /^[A-Za-z][A-Za-z0-9_-]{0,62}(\.[A-Za-z][A-Za-z0-9_-]{0,62}){0,4}$/;
const PATH_TEXT = STEP_PATH.source.slice(1, -1);

/** A window back from now: `30m`, `24h`, `7d`; at most 90 days. */
export const STEP_SINCE = /^(\d{1,4})([mhd])$/;
export const MAX_QUERY_DAYS = 90;
const UNITS = { m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** At most this many groups in an answer; past it, `truncated`. */
export const MAX_QUERY_GROUPS = 500;
const MAX_WHERE = 8;
/** At most this many steps listed in an answer. */
export const MAX_LISTED = 100;
const MAX_KEY_FILTERS = 4;

/**
 * `count`, `first_pass`, `gate_fail_rate`, `sum(<path>)` and
 * `per_merged(<path>)`.
 */
const MEASURE = new RegExp(
  `^(?:count|first_pass|gate_fail_rate|(?:sum|per_merged)\\((${PATH_TEXT})\\))$`,
);

export type Measure =
  | { kind: "count" | "first_pass" | "gate_fail_rate"; text: string }
  | { kind: "sum" | "per_merged"; path: string; text: string };

/** A measure as written, read; null when it isn't one. */
export function parseMeasure(text: string): Measure | null {
  const found = MEASURE.exec(text);
  if (!found) return null;
  if (found[1] === undefined)
    return { kind: text as "count" | "first_pass" | "gate_fail_rate", text };
  return {
    kind: text.startsWith("sum(") ? "sum" : "per_merged",
    path: found[1],
    text,
  };
}

/** A window as milliseconds back from now. */
export function sinceMs(text: string) {
  const [, count, unit] = STEP_SINCE.exec(text) ?? [];
  return Number(count) * UNITS[unit as keyof typeof UNITS];
}

const whereValue = z.union([
  z.string().min(1).max(128),
  z.number().finite(),
  z.boolean(),
]);

/**
 * A step query, as nodrail.yaml's `queries:` declares one and every read
 * takes it. `where` compares a field's value as text: `3` and `"3"` match.
 */
export const stepQuery = z.strictObject({
  /** Only this agent's steps, by any spelling of its name. */
  agent: z.string().min(1).max(100).optional(),
  /** Only steps whose field has this value, or one of these. */
  where: z
    .record(
      z.string().regex(STEP_PATH),
      z.union([whereValue, z.array(whereValue).min(1).max(20)]),
    )
    .refine((where) => Object.keys(where).length <= MAX_WHERE, {
      message: `At most ${MAX_WHERE} where fields`,
    })
    .transform((where) =>
      Object.fromEntries(
        Object.entries(where).map(([path, value]) => [
          path,
          (Array.isArray(value) ? value : [value]).map(String),
        ]),
      ),
    )
    .optional(),
  /** Only runs with these values of declared keys. */
  keys: z
    .record(z.string().regex(KEY_NAME), z.string().regex(KEY_VALUE))
    .refine((keys) => Object.keys(keys).length <= MAX_KEY_FILTERS, {
      message: `At most ${MAX_KEY_FILTERS} keys`,
    })
    .optional(),
  since: z
    .string()
    .regex(STEP_SINCE, "A window such as 24h, 7d or 30d")
    .refine((text) => sinceMs(text) <= MAX_QUERY_DAYS * UNITS.d, {
      message: `At most ${MAX_QUERY_DAYS} days`,
    })
    .default("30d"),
  /** A field path, or `key.<name>`; without one, a single row. */
  group_by: z
    .string()
    .refine(
      (text) =>
        text.startsWith("key.")
          ? KEY_REFERENCE.test(text)
          : STEP_PATH.test(text),
      {
        message: "A field path such as agent or value.team, or key.<name>",
      },
    )
    .optional(),
  measures: z
    .array(
      z.string().refine((text) => parseMeasure(text) !== null, {
        message:
          "count, first_pass, gate_fail_rate, sum(<path>) or per_merged(<path>)",
      }),
    )
    .min(1)
    .max(8)
    .default(["count"]),
  /** Also list the newest this many matching steps, with their records. */
  list: z.coerce.number().int().min(1).max(MAX_LISTED).optional(),
});
export type StepQueryInput = z.input<typeof stepQuery>;
export type StepQuery = z.output<typeof stepQuery>;

/** Saved queries, by name, as nodrail.yaml's `queries:` holds them. */
export const queriesField = z
  .record(z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/), stepQuery)
  .refine((queries) => Object.keys(queries).length <= 50, {
    message: "At most 50 queries",
  });

/**
 * The query as URL parameters: `key.<name>` once, `where.<path>` once per
 * value (so a value is taken whole, commas and all); `measures`, whose
 * grammar has no comma, joined with commas.
 */
export function stepQueryParams(
  query: StepQuery,
): Record<string, string | string[]> {
  const params: Record<string, string | string[]> = {
    since: query.since,
    measures: query.measures.join(","),
  };
  if (query.agent) params.agent = query.agent;
  if (query.group_by) params.group_by = query.group_by;
  if (query.list) params.list = String(query.list);
  for (const [name, value] of Object.entries(query.keys ?? {}))
    params[`key.${name}`] = value;
  for (const [path, values] of Object.entries(query.where ?? {}))
    params[`where.${path}`] = values;
  return params;
}

/** URL parameters, gathered into a query for `stepQuery` to check. */
export function stepQueryFromParams(
  params: Record<string, unknown>,
): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  const keys: Record<string, unknown> = {};
  const where: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(params)) {
    if (name.startsWith("key.")) keys[name.slice(4)] = value;
    // One value is a literal, whatever it looks like; repeated, a list.
    else if (name.startsWith("where.")) where[name.slice(6)] = value;
    else if (name === "measures" && typeof value === "string")
      query.measures = value.split(",");
    else query[name] = value;
  }
  if (Object.keys(keys).length) query.keys = keys;
  if (Object.keys(where).length) query.where = where;
  return query;
}

type Scalar = string | number | boolean;
const scalar = (value: unknown): value is Scalar =>
  typeof value === "string" ||
  typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value));

/** The scalar at a path of a record, or null. */
export function fieldOf(record: unknown, path: string): Scalar | null {
  const found = valueAt(record, path.split("."));
  return scalar(found) ? found : null;
}

export const numberAt = (record: unknown, path: string) => {
  const found = valueAt(record, path.split("."));
  return typeof found === "number" && Number.isFinite(found) ? found : null;
};

/** The requirements on each agent, by its name. */
export function requirementsByAgent(gates: readonly PolicyGate[]) {
  const found = new Map<string, Requirement[]>();
  for (const requirement of gates.flatMap((gate) => gate.requires))
    found.set(requirement.agent, [
      ...(found.get(requirement.agent) ?? []),
      requirement,
    ]);
  return found;
}

/**
 * Whether a gate in force at the call is about its tool and operation, as
 * the read counts it locally: the run ledger keeps no call's resource or
 * parameters, so a local gate_fail_rate counts every call of a gated tool
 * and operation. Cloud matches a call the way the gate does when deciding.
 */
export const gateCovers = (
  gates: readonly PolicyGate[],
  call: { tool: string; operation: string; at: string },
) =>
  gates.some(
    (gate) =>
      gate.toolKey === call.tool &&
      gate.operationKey === call.operation &&
      (gate.expiresAt === null ||
        Date.parse(gate.expiresAt) > Date.parse(call.at)),
  );

export type FirstPass = { count: number; of: number };
export type GateFails = { held: number; of: number };
export type PerMerged = { sum: number | null; merged: number };
export type MeasureValue = number | null | FirstPass | GateFails | PerMerged;

export type QueryRow = {
  /** The group's value; null for steps without one. */
  group: Scalar | null;
  /** Each measure's value, by the measure as written. */
  values: Record<string, MeasureValue>;
};

/** How many steps of the key's own runs an answer leaves out, and why. */
export const uncountedSteps = (count: number, key: string) =>
  `${count} ${count === 1 ? "step" : "steps"} of this ${key}'s runs ${count === 1 ? "isn't" : "aren't"} counted: a step counts for the ${key} its run had when it started, and for none if it had none yet, its brief or its folder's branch or environment named another, only a brief gave the run's, or no dispatch started it`;

/** How many steps have to be done again, since a report of their runs was refused. */
export const unrecordedSteps = (count: number, key: string) =>
  `${count} ${count === 1 ? "step isn't" : "steps aren't"} counted because the control plane refused a report of ${key ? `this ${key}'s runs` : "the same run"}: only a step started after that counts, so have the work reviewed again`;

export type QueryAnswer = {
  source: "local" | "cloud";
  since: string;
  group_by: string | null;
  measures: string[];
  rows: QueryRow[];
  /** More groups than MAX_QUERY_GROUPS: the rest are left out. */
  truncated: boolean;
  /**
   * Steps the query matches but for its keys, in runs whose value it is:
   * they count for no value of the key (see `uncountedSteps`).
   */
  uncounted?: number;
  /**
   * Steps a gate doesn't count, since the control plane refused a report of
   * their runs after they started (see `unrecordedSteps`).
   */
  unrecorded?: number;
  /** With `list`: the newest matching steps. */
  steps?: ListedStep[];
  /** Why a measure is null or narrower here, when it is. */
  notes?: string[];
};

/** One finished step, as a list shows it. */
export type ListedStep = {
  run: string;
  step: string;
  at: string;
  record: StepRecord;
  /**
   * The digest of the declared receipt's contract the step's value was
   * read with (local only): what tells a value read under an older
   * contract of the same name from one read under the agent's now.
   */
  contract_digest?: string;
  /** The job the run belongs to and how it stands, when a job ran in it (local only). */
  job?: JobState;
};

/** Code-unit order: the same on every machine, whatever its locale. */
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Listed steps in one total order: newest first, then by run, then by
 * step, so steps finished at the same instant always come out alike.
 */
export const stepOrder = (
  a: Pick<ListedStep, "at" | "run" | "step">,
  b: Pick<ListedStep, "at" | "run" | "step">,
) =>
  Date.parse(b.at) - Date.parse(a.at) ||
  byText(a.run, b.run) ||
  byText(a.step, b.step);

/** Newest first (`stepOrder`); at most `limit`. */
export const newestSteps = (steps: ListedStep[], limit: number) =>
  [...steps].sort(stepOrder).slice(0, limit);

/** Sums to the nano-unit, so adding cents never shows a float's tail. */
export const tidy = (value: number | null) =>
  value === null ? null : Number(value.toFixed(9));

const TYPE_ORDER = { boolean: 0, number: 1, string: 2 } as const;

/** Two group values in the answer's order (Cloud's SQL orders the same). */
export function compareGroups(a: Scalar | null, b: Scalar | null) {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  const types =
    TYPE_ORDER[typeof a as keyof typeof TYPE_ORDER] -
    TYPE_ORDER[typeof b as keyof typeof TYPE_ORDER];
  if (types !== 0) return types;
  if (typeof a === "number") return a - (b as number);
  return byCodePoint(String(a), String(b));
}

/** Text by Unicode code point, as SQL's "C" collation orders UTF-8. */
function byCodePoint(a: string, b: string) {
  let left = 0;
  let right = 0;
  while (left < a.length && right < b.length) {
    const one = a.codePointAt(left)!;
    const other = b.codePointAt(right)!;
    if (one !== other) return one - other;
    left += one > 0xffff ? 2 : 1;
    right += other > 0xffff ? 2 : 1;
  }
  return a.length - left - (b.length - right);
}

/**
 * Rows in a stable order, the same locally and in Cloud: booleans, then
 * numbers, then text by code point, steps without a value last.
 */
export function sortRows<T extends { group: Scalar | null }>(rows: T[]) {
  return [...rows].sort((a, b) => compareGroups(a.group, b.group));
}
