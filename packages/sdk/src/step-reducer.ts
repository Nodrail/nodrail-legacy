// The step query over the local run ledger: what `nodrail runs query`, MCP
// `query_steps` without Cloud and `nodrail-policy runs report` read. The
// control plane answers the same query in SQL. Pure.
import { keyReferenced } from "./keys.ts";
import { agentName } from "./names.ts";
import type { PolicyGate, Requirement } from "./policies.ts";
import { pinnedKeys } from "./run-keys.ts";
import { KeyReader } from "./step-keys.ts";
import { accepts } from "./run-receipts.ts";
import { jobStateAt, type RunEvent } from "./runs.ts";
import {
  MAX_QUERY_GROUPS,
  fieldOf,
  gateCovers,
  newestSteps,
  numberAt,
  parseMeasure,
  requirementsByAgent,
  sinceMs,
  sortRows,
  stepRecord,
  tidy,
  uncountedSteps,
  type FirstPass,
  type GateFails,
  type ListedStep,
  type Measure,
  type QueryAnswer,
  type QueryRow,
  type StepQuery,
  type StepRecord,
} from "./step-query.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;
type Action = Extract<RunEvent, { type: "action" }>;
type Scalar = string | number | boolean;

export type QueryContext = {
  /** The gates first_pass and gate_fail_rate read. */
  gates?: readonly PolicyGate[];
  now?: Date;
};

/** The ledger knows no pull requests: per_merged reads them in Cloud. */
export const PER_MERGED_NEEDS_CLOUD =
  "per_merged is null here: the run ledger knows no pull requests; ask Cloud (--source cloud) for it.";

type Run = { run: string; events: readonly RunEvent[] };

type Tally = {
  group: Scalar | null;
  count: number;
  sums: Map<string, number | null>;
  firstPass: FirstPass;
  gateFails: GateFails;
};

const add = (total: number | null, value: number | null) =>
  value === null ? total : (total ?? 0) + value;

const emptyRecord: StepRecord = {
  agent: "",
  verdict: null,
  findings: null,
  usage: {},
  state: null,
  contract: null,
  value: null,
  revision: null,
};

/** Denied by a gate, as the hook recorded it. */
const heldByGate = (event: Action) =>
  event.outcome === "deny" && event.gate !== undefined;

/** What one query reads, worked out once for every run. */
class Reduction {
  readonly groups = new Map<string, Tally>();
  readonly listed: ListedStep[] = [];
  /** Steps the query matches but for the key, in runs of the key's value. */
  uncounted = 0;
  readonly measures: Measure[];
  readonly required: Map<string, Requirement[]>;
  private readonly after: number;
  private readonly agent: string | null;
  private readonly key: string | null;

  constructor(
    readonly query: StepQuery,
    readonly context: QueryContext,
  ) {
    this.after = (context.now ?? new Date()).getTime() - sinceMs(query.since);
    this.agent = query.agent === undefined ? null : agentName(query.agent);
    this.key = keyReferenced(query.group_by);
    this.measures = query.measures.map((text) => parseMeasure(text)!);
    this.required = requirementsByAgent(context.gates ?? []);
  }

  inWindow = (at: string) => Date.parse(at) >= this.after;

  kept = (record: StepRecord) =>
    (this.agent === null || record.agent === this.agent) &&
    Object.entries(this.query.where ?? {}).every(([path, values]) => {
      const found = fieldOf(record, path);
      return found !== null && values.includes(String(found));
    });

  tallyOf(record: StepRecord, keys: Record<string, string>) {
    const by = this.query.group_by;
    const group = !by
      ? null
      : this.key
        ? (keys[this.key] ?? null)
        : fieldOf(record, by);
    const id = JSON.stringify(group);
    let tally = this.groups.get(id);
    if (!tally) {
      tally = {
        group,
        count: 0,
        sums: new Map(),
        firstPass: { count: 0, of: 0 },
        gateFails: { held: 0, of: 0 },
      };
      this.groups.set(id, tally);
    }
    return tally;
  }

  /** count and sum of one kept step. */
  measure(tally: Tally, record: StepRecord) {
    tally.count += 1;
    for (const measure of this.measures)
      if (measure.kind === "sum")
        tally.sums.set(
          measure.path,
          add(
            tally.sums.get(measure.path) ?? null,
            numberAt(record, measure.path),
          ),
        );
  }

  /** first_pass: the run's first step of an agent a gate names. */
  firstPass(tally: Tally, event: Finished) {
    const requirements = this.required.get(event.agent);
    if (!requirements) return;
    tally.firstPass.of += 1;
    if (requirements.some((each) => accepts(event, each)))
      tally.firstPass.count += 1;
  }

  /** Whether what a step or call counts for is the query's. */
  keyed = (keys: Record<string, string>) =>
    Object.entries(this.query.keys ?? {}).every(
      ([name, value]) => keys[name] === value,
    );

  steps({ run, events }: Run, counts: readonly Record<string, string>[]) {
    const records = new Map<string, StepRecord>();
    const seen = new Set<string>();
    for (const [index, event] of events.entries()) {
      if (event.type !== "step.finished" || !this.inWindow(event.at)) continue;
      const record = stepRecord(event);
      records.set(event.step, record);
      const first = !seen.has(event.agent);
      seen.add(event.agent);
      if (!this.kept(record)) continue;
      const keys = counts[index]!;
      if (!this.keyed(keys)) {
        this.uncounted += 1;
        continue;
      }
      // The attempt it finished in, never another invocation's.
      const job = this.query.list ? jobStateAt(events, index) : null;
      if (this.query.list)
        this.listed.push({
          run,
          step: event.step,
          at: event.at,
          record,
          ...(event.receipt ? { contract_digest: event.receipt.contract } : {}),
          ...(job ? { job } : {}),
        });
      const tally = this.tallyOf(record, keys);
      this.measure(tally, record);
      if (first) this.firstPass(tally, event);
    }
    return records;
  }

  /**
   * gate_fail_rate: calls a gate in force is about, and those a gate
   * denied (`held`), whoever decided them.
   */
  actions(
    events: readonly RunEvent[],
    counts: readonly Record<string, string>[],
    records: Map<string, StepRecord>,
  ) {
    const gates = this.context.gates ?? [];
    for (const [index, event] of events.entries()) {
      if (event.type !== "action" || !this.inWindow(event.at)) continue;
      const held = heldByGate(event);
      if (!held && !gateCovers(gates, event)) continue;
      const record = (event.step && records.get(event.step)) || {
        ...emptyRecord,
        agent: event.agent,
      };
      const keys = counts[index]!;
      if (!this.kept(record) || !this.keyed(keys)) continue;
      const tally = this.tallyOf(record, keys);
      tally.gateFails.of += 1;
      if (held) tally.gateFails.held += 1;
    }
  }
}

function rowOf(tally: Tally, measures: Measure[]) {
  const values: QueryRow["values"] = {};
  for (const measure of measures) {
    if (measure.kind === "count") values[measure.text] = tally.count;
    else if (measure.kind === "first_pass")
      values[measure.text] = tally.firstPass;
    else if (measure.kind === "gate_fail_rate")
      values[measure.text] = tally.gateFails;
    else if (measure.kind === "sum")
      values[measure.text] = tidy(tally.sums.get(measure.path) ?? null);
    else values[measure.text] = null;
  }
  return { group: tally.group, values };
}

/**
 * The query over the local run ledger's runs. A step counts once, at its
 * finish in the window, for the keys it was started under (step-keys.ts); first_pass reads each run's first step in the
 * window of an agent a gate names; gate_fail_rate reads the calls a gate is
 * about (by tool and operation) and those a gate denied; per_merged is null.
 */
export function queryRuns(
  runs: readonly Run[],
  query: StepQuery,
  context: QueryContext = {},
): QueryAnswer {
  const reduction = new Reduction(query, context);
  const gateFails = reduction.measures.some(
    (measure) => measure.kind === "gate_fail_rate",
  );
  for (const run of runs) {
    // A step counts for its run's value or for none, never for another.
    if (!reduction.keyed(pinnedKeys(run.events))) continue;
    const reader = new KeyReader();
    const counts = run.events.map((event) => reader.next(event));
    const records = reduction.steps(run, counts);
    if (gateFails) reduction.actions(run.events, counts, records);
  }
  const rows = sortRows([...reduction.groups.values()]).map((tally) =>
    rowOf(tally, reduction.measures),
  );
  const perMerged = reduction.measures.some(
    (measure) => measure.kind === "per_merged",
  );
  const notes = [
    ...(perMerged ? [PER_MERGED_NEEDS_CLOUD] : []),
    ...(reduction.uncounted
      ? [
          uncountedSteps(
            reduction.uncounted,
            Object.keys(query.keys ?? {}).join(" and "),
          ),
        ]
      : []),
  ];
  return {
    source: "local",
    since: query.since,
    group_by: query.group_by ?? null,
    measures: query.measures,
    rows: rows.slice(0, MAX_QUERY_GROUPS),
    truncated: rows.length > MAX_QUERY_GROUPS,
    ...(query.list ? { steps: newestSteps(reduction.listed, query.list) } : {}),
    ...(reduction.uncounted ? { uncounted: reduction.uncounted } : {}),
    ...(notes.length ? { notes } : {}),
  };
}
