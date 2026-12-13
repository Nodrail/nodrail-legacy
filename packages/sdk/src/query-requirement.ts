// A gate requirement on a saved query (engine level 10): "the reviewer said
// ship for this issue in the last 7 days". The query is the same Read the
// team runs with `nodrail runs query`, over finished steps, so it reads
// receipts and is agent-reported. `per` binds one of its key filters to
// this run's value of that key. Only a lower bound on a measure is a
// requirement: a run the ledger lost can only make it unmet, never met.
// Pure: the reader that answers the query is the caller's.
import type { CoveredParts } from "./key-command.ts";
import { z } from "zod";
import { KEY_NAME } from "./keys.ts";
import { QUERY_NAME } from "./query-entry.ts";
import { pinnedKey } from "./run-keys.ts";
import type { RunContext } from "./runs.ts";
import {
  parseMeasure,
  stepQuery,
  type QueryAnswer,
  type StepQuery,
  uncountedSteps,
  unrecordedSteps,
} from "./step-query.ts";

/** Measures a gate can read: those every step adds to, here and in Cloud. */
export const GATE_MEASURES = ["count", "sum"] as const;

/** A query as a gate reads it: one row, of count or sums. */
export const gateQuery = stepQuery.refine(
  (query) =>
    query.group_by === undefined &&
    query.list === undefined &&
    query.measures.every((text) => {
      const measure = parseMeasure(text);
      return (
        measure !== null &&
        (GATE_MEASURES as readonly string[]).includes(measure.kind)
      );
    }),
  {
    message:
      "A gate reads one row of count or sum(<path>): no group_by, no list",
  },
);

/** The compiled requirement, as a version 4 or 5 document's gate carries it. */
export const queryNeed = z
  .object({
    /** The query's name, for the words a deny says. */
    query: z.string().regex(QUERY_NAME),
    /** The query itself, as declared: a document reads alone. */
    read: gateQuery,
    /** The key whose filter is this run's value of it. */
    per: z.string().regex(KEY_NAME).nullable(),
    /** At least this much of each measure. */
    min: z
      .record(z.string(), z.number().finite())
      .refine((min) => Object.keys(min).length >= 1, {
        message: "A query requirement needs at least one minimum",
      }),
    authority: z.literal("agent-reported"),
  })
  .strict()
  .refine(
    (need) =>
      Object.keys(need.min).every((m) => need.read.measures.includes(m)),
    {
      path: ["min"],
      message: "Each minimum names one of the query's measures",
    },
  )
  .refine(
    (need) => need.per === null || !(need.per in (need.read.keys ?? {})),
    {
      path: ["per"],
      message: "per binds a key the query doesn't already filter on",
    },
  );
export type QueryNeed = z.infer<typeof queryNeed>;

/**
 * Answers a step query over finished runs, as of `now`. Throws when a run
 * it must read can't be read: a hole in the history never meets a gate.
 */
export type HistoryReader = {
  answer(query: StepQuery, now: Date): QueryAnswer;
};

/** What an answer is kept by: the same query, whichever requirement reads it. */
const idOf = (query: StepQuery) => JSON.stringify(query);

/**
 * The queries a decision reads, each once: it is made with a reader that
 * notes what it is asked and answers nothing, so a decision that can't wait
 * for its answers has them fetched first.
 */
export function queriesRead(
  decide: (history: HistoryReader) => unknown,
): StepQuery[] {
  const read = new Map<string, StepQuery>();
  decide({
    answer(query) {
      read.set(idOf(query), query);
      throw new Error("noted");
    },
  });
  return [...read.values()];
}

/**
 * A reader over answers fetched before the decision: an answer, or why there
 * is none. A query nobody fetched is an error (`missing`), so unmet.
 */
export function fetchedHistory(
  fetched: readonly (readonly [StepQuery, QueryAnswer | string])[],
  missing: string,
): HistoryReader {
  const answers = new Map(
    fetched.map(([query, answer]) => [idOf(query), answer]),
  );
  return {
    answer(query) {
      const answer = answers.get(idOf(query)) ?? missing;
      if (typeof answer === "string") throw new Error(answer);
      return answer;
    },
  };
}

/** The control plane's count of a gate's query, as a reader answers it. */
export const countedAnswer = (
  query: StepQuery,
  values: Record<string, number | null>,
  { uncounted, unrecorded }: Pick<QueryAnswer, "uncounted" | "unrecorded"> = {},
): QueryAnswer => ({
  source: "cloud",
  since: query.since,
  group_by: null,
  measures: query.measures,
  rows: [{ group: null, values }],
  truncated: false,
  ...(uncounted ? { uncounted } : {}),
  ...(unrecorded ? { unrecorded } : {}),
});

/**
 * Why the control plane has no count of a query: it never sends a part of
 * one, since a sum cut short can read higher than the whole.
 */
export const uncountedReasons = {
  too_many_steps:
    "it matches more steps than the control plane counts for a gate; narrow its window or filters",
  timeout:
    "the control plane couldn't count it in time; retry, or narrow its window or filters",
} as const;
export type Uncounted = keyof typeof uncountedReasons;

/** The query with `per` bound to a value of its key; as declared without `per`. */
export const bindQuery = (need: QueryNeed, value: string | null): StepQuery =>
  need.per === null || value === null
    ? need.read
    : { ...need.read, keys: { ...need.read.keys, [need.per]: value } };

/** The query as this run reads it: `per` bound to the run's value. */
export function boundQuery(
  need: QueryNeed,
  run: RunContext | null,
): { query: StepQuery; value: string | null } | string {
  if (need.per === null) return { query: need.read, value: null };
  const value = run ? pinnedKey(run.events, need.per)?.value : undefined;
  if (!value)
    return `this run has no ${need.per}, so ${need.query} can't be read for one`;
  return { query: bindQuery(need, value), value };
}

/** The measure's value in the answer: no row is no step, so a count of 0. */
function measured(answer: QueryAnswer, measure: string): number | null {
  const row = answer.rows[0];
  if (!row) return measure === "count" ? 0 : null;
  const value = row.values[measure];
  return typeof value === "number" ? value : null;
}

const inspect = (
  need: QueryNeed,
  value: string | null,
  source: QueryAnswer["source"],
) =>
  `nodrail runs query ${need.query}${need.per && value ? ` --key ${need.per}=${value}` : ""}${source === "cloud" ? " --source cloud" : ""}`;

/** A step reaches the control plane a moment after it finishes. */
const LAG =
  "; one that just finished can take a few seconds to reach the control plane";

/** What would meet it: the steps the query counts, by the agent it reads. */
const remedy = (need: QueryNeed) =>
  need.read.agent
    ? `${need.read.agent} must finish a step the query counts`
    : "a step the query counts must finish";

/**
 * Why the run's value of a key can't be relied on for this call, or null.
 * `covered`: the parts of a chain the gate covers, null for the whole call.
 */
export type KeyProblem = (
  name: string,
  covered?: CoveredParts | null,
) => string | null;

/** What a requirement on a query is judged with. */
export type QueryReading = {
  run: RunContext | null;
  history: HistoryReader | null;
  now: Date;
  /** Why the run's value of a key can't be relied on now (key-mismatch.ts). */
  keyProblem?: KeyProblem | null;
};

/**
 * Why a query requirement is unmet, or null when it is met. The reason
 * names the query, the key and its value, what was measured against the
 * minimum, and the command that shows the steps it counted; or how the
 * key and what its sources give now disagree.
 */
export function queryShortfall(
  need: QueryNeed,
  { run, history, now, keyProblem }: QueryReading,
): string | null {
  if (!run) return `there is no run, so ${need.query} can't be read for it`;
  if (!history) return `${need.query} can't be read here`;
  const bound = boundQuery(need, run);
  if (typeof bound === "string") return bound;
  const problem = need.per === null ? null : keyProblem?.(need.per);
  if (problem) return problem;
  let answer: QueryAnswer;
  try {
    answer = history.answer(bound.query, now);
  } catch (error) {
    return `${need.query} can't be read: ${(error as Error).message}`;
  }
  return belowMinimum(need, bound.value, answer);
}

/** Steps the answer left out, and why, as a deny says it. */
function leftOut({ uncounted, unrecorded }: QueryAnswer, need: QueryNeed) {
  const key = need.per ?? Object.keys(need.read.keys ?? {}).join(" and ");
  return [
    ...(uncounted ? [uncountedSteps(uncounted, key)] : []),
    ...(unrecorded ? [unrecordedSteps(unrecorded, key)] : []),
  ]
    .map((words) => `; ${words}`)
    .join("");
}

/** The first measure below its minimum, in words, or null. */
function belowMinimum(
  need: QueryNeed,
  value: string | null,
  answer: QueryAnswer,
): string | null {
  const about = `${need.query}${need.per ? ` for ${need.per} ${value}` : ""}`;
  const lag = answer.source === "cloud" ? LAG : "";
  for (const [measure, least] of Object.entries(need.min)) {
    const got = measured(answer, measure);
    if (got !== null && got >= least) continue;
    return `${about} has ${measure} ${got ?? "with no value"} in the last ${need.read.since}, below ${least}; ${remedy(need)}${lag}${leftOut(answer, need)} (${inspect(need, value, answer.source)} shows them)`;
  }
  return null;
}

/** The requirement in words: only declared values. */
export const describeQueryNeed = (need: QueryNeed) =>
  `${need.query}${need.per ? ` per ${need.per}` : ""} with ${Object.entries(
    need.min,
  )
    .map(([measure, least]) => `${measure} at least ${least}`)
    .join(" and ")} (agent-reported)`;

/** Whether any gate of the document reads a saved query (engine level 10). */
export const readsQueries = (document: object) =>
  "gates" in document &&
  Array.isArray(document.gates) &&
  document.gates.some(
    (gate: { queries?: unknown[] }) => (gate.queries?.length ?? 0) > 0,
  );
