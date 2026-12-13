// The one read over finished steps, as the local ledger answers it: filters,
// a grouping by any field or declared key, and measures. Cloud compiles the
// same query to SQL (apps/web tests/backend/steps-query.test.ts).
import { describe, expect, test } from "vitest";
import type { PolicyGate } from "../src/policies";
import type { RunEvent } from "../src/runs";
import {
  parseMeasure,
  queriesField,
  stepQuery,
  stepQueryFromParams,
  stepQueryParams,
  sortRows,
  type StepQueryInput,
} from "../src/step-query";
import { PER_MERGED_NEEDS_CLOUD, queryRuns } from "../src/step-reducer";

const NOW = new Date("2026-12-01T12:00:00Z");
const ago = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();

let counter = 0;
const finished = (
  agent: string,
  verdict: string | null,
  extra: Partial<Extract<RunEvent, { type: "step.finished" }>> = {},
): RunEvent => ({
  type: "step.finished",
  step: `${agent}-${++counter}`,
  agent,
  at: ago(60 - counter),
  verdict,
  findings: [],
  usage: {},
  ...extra,
});

/** The same step with its start, which says the key it counts for. */
/** The dispatch a step starts for: without one it counts for no key. */
const dispatch = (at: string): RunEvent => ({
  type: "action",
  step: null,
  agent: "main",
  at,
  tool: "claude-code",
  operation: "agent",
  outcome: "allow",
});

const whole = (...of: Parameters<typeof finished>): RunEvent[] => {
  const end = finished(...of);
  return end.type === "step.finished"
    ? [
        dispatch(end.at),
        { type: "step.started", step: end.step, agent: end.agent, at: end.at },
        end,
      ]
    : [end];
};

const action = (
  agent: string,
  step: string | null,
  outcome: "allow" | "deny",
  operation = "git.push",
  gate?: string,
): RunEvent => ({
  type: "action",
  step,
  agent,
  at: ago(30),
  tool: "shell",
  operation,
  outcome,
  ...(gate ? { gate } : {}),
});

const pinned = (value: string): RunEvent => ({
  type: "run.key",
  at: ago(59),
  name: "issue",
  value,
  source: "env:NODRAIL_ISSUE",
});

const query = (input: StepQueryInput) => stepQuery.parse(input);
const ask = (
  runs: { run: string; events: RunEvent[] }[],
  input: StepQueryInput,
  context: Parameters<typeof queryRuns>[2] = {},
) => queryRuns(runs, query(input), { now: NOW, ...context });

const gate: PolicyGate = {
  id: "push-after-qa",
  name: "Push after QA",
  effect: "deny",
  agentKey: null,
  installationName: null,
  toolKey: "shell",
  operationKey: "git.push",
  resource: { kind: "command", match: "any" },
  conditions: [],
  expiresAt: null,
  requires: [{ agent: "qa", verdicts: ["pass"], since: [] }],
};

describe("the query", () => {
  test("counts by agent, a declared key, or any field of the record", () => {
    const runs = [
      {
        run: "a",
        events: [
          pinned("ENG-1"),
          ...whole("dev", "done", { usage: { usd: 0.25, tokens: 900 } }),
          ...whole("qa", "pass", { usage: { usd: 0.1 } }),
        ],
      },
      { run: "b", events: whole("dev", "done", { usage: { usd: 1 } }) },
    ];
    expect(
      ask(runs, { group_by: "agent", measures: ["count", "sum(usage.usd)"] }),
    ).toMatchObject({
      source: "local",
      group_by: "agent",
      truncated: false,
      rows: [
        { group: "dev", values: { count: 2, "sum(usage.usd)": 1.25 } },
        { group: "qa", values: { count: 1, "sum(usage.usd)": 0.1 } },
      ],
    });
    expect(ask(runs, { group_by: "key.issue" }).rows).toEqual([
      { group: "ENG-1", values: { count: 2 } },
      { group: null, values: { count: 1 } },
    ]);
    expect(ask(runs, { keys: { issue: "ENG-1" }, agent: "QA" }).rows).toEqual([
      { group: null, values: { count: 1 } },
    ]);
    expect(ask(runs, { where: { verdict: "done" } }).rows).toEqual([
      { group: null, values: { count: 2 } },
    ]);
  });

  test("groups and filters a declared receipt's own fields, and its window", () => {
    const declared = (team: string | number, at = ago(10)) =>
      finished("reviewer", "ship", {
        at,
        receipt: {
          name: "reviewer",
          contract: `sha256:${"a".repeat(64)}`,
          state: "valid",
          via: "stop",
          value: { verdict: "ship", team, risk: { score: 3 } },
          findings: 0,
          issues: [],
          reason: null,
        },
      });
    const runs = [
      {
        run: "r",
        events: [
          declared("core"),
          declared("core"),
          declared(7),
          declared("old", ago(60 * 24 * 40)),
          finished("dev", "done"),
        ],
      },
    ];
    expect(ask(runs, { group_by: "value.team" }).rows).toEqual([
      { group: 7, values: { count: 1 } },
      { group: "core", values: { count: 2 } },
      { group: null, values: { count: 1 } },
    ]);
    expect(
      ask(runs, { group_by: "value.team", since: "90d" }).rows,
    ).toHaveLength(4);
    expect(
      ask(runs, {
        where: { "value.risk.score": 3, state: "valid" },
        measures: ["sum(value.risk.score)"],
      }).rows,
    ).toEqual([{ group: null, values: { "sum(value.risk.score)": 9 } }]);
  });

  test("first_pass reads each run's first step of an agent a gate names", () => {
    const runs = [
      { run: "a", events: [finished("qa", "pass"), finished("qa", "fail")] },
      { run: "b", events: [finished("qa", "fail"), finished("qa", "pass")] },
      { run: "c", events: [finished("dev", "done")] },
    ];
    expect(
      ask(
        runs,
        { group_by: "agent", measures: ["first_pass"] },
        { gates: [gate] },
      ).rows,
    ).toEqual([
      { group: "dev", values: { first_pass: { count: 0, of: 0 } } },
      { group: "qa", values: { first_pass: { count: 1, of: 2 } } },
    ]);
    // Without the gates, nothing is checked.
    expect(ask(runs, { measures: ["first_pass"] }).rows).toEqual([
      { group: null, values: { first_pass: { count: 0, of: 0 } } },
    ]);
  });

  test("gate_fail_rate counts the calls a gate is about, and those a gate denied", () => {
    const step = finished("dev", "done");
    const runs = [
      {
        run: "a",
        events: [
          action(
            "dev",
            step.type === "step.finished" ? step.step : null,
            "deny",
            "git.push",
            gate.id,
          ),
          action("dev", null, "allow"),
          // Denied by a rule, not a gate: covered, not held.
          action("dev", null, "deny"),
          // Not a gated call, and a rule denied it: not counted.
          action("dev", null, "deny", "git.status"),
          step,
        ],
      },
    ];
    expect(
      ask(
        runs,
        { group_by: "agent", measures: ["gate_fail_rate"] },
        {
          gates: [gate],
        },
      ).rows,
    ).toEqual([
      { group: "dev", values: { gate_fail_rate: { held: 1, of: 3 } } },
    ]);
    // A gate that expired before the calls covers none of them.
    const expired = { ...gate, expiresAt: ago(60 * 24) };
    expect(
      ask(runs, { measures: ["gate_fail_rate"] }, { gates: [expired] }).rows,
    ).toEqual([
      { group: null, values: { gate_fail_rate: { held: 1, of: 1 } } },
    ]);
  });

  test("per_merged is unknown locally, and says why", () => {
    const runs = [
      { run: "a", events: [finished("dev", "done", { usage: { usd: 2 } })] },
    ];
    const answer = ask(runs, { measures: ["count", "per_merged(usage.usd)"] });
    // The local ledger knows no pull requests: unknown, not zero.
    expect(answer.rows[0]?.values).toEqual({
      count: 1,
      "per_merged(usage.usd)": null,
    });
    expect(answer.notes).toEqual([PER_MERGED_NEEDS_CLOUD]);
    expect(ask(runs, {}).notes).toBeUndefined();
  });

  test("groups come in one order: booleans, numbers, text by code point, none last", () => {
    expect(
      sortRows(
        [null, "b", 10, "B", true, 2, "é", false].map((group) => ({ group })),
      ).map(({ group }) => group),
    ).toEqual([false, true, 2, 10, "B", "b", "é", null]);
  });

  test("list gives the newest matching steps with their records and values", () => {
    const receipt = {
      name: "review",
      contract: `sha256:${"a".repeat(64)}`,
      state: "valid" as const,
      via: "stop" as const,
      value: { verdict: "fail", lesson: "read the diff" },
      findings: 0,
      issues: [],
      reason: null,
    };
    const runs = [
      {
        run: "r",
        events: [
          finished("qa", "pass", { at: ago(30) }),
          finished("reviewer", "fail", { at: ago(5), receipt }),
          finished("qa", null, { at: ago(10) }),
        ],
      },
    ];
    const answer = ask(runs, { list: 2 });
    expect(
      answer.steps?.map(({ record }) => `${record.agent} ${record.verdict}`),
    ).toEqual(["reviewer fail", "qa null"]);
    expect(answer.steps?.[0]).toMatchObject({
      run: "r",
      record: {
        contract: "review",
        value: { verdict: "fail", lesson: "read the diff" },
      },
    });
    expect(ask(runs, {}).steps).toBeUndefined();
  });
});

describe("the query's grammar", () => {
  test("measures, paths, groupings and windows are checked", () => {
    expect(parseMeasure("sum(usage.usd)")).toEqual({
      kind: "sum",
      path: "usage.usd",
      text: "sum(usage.usd)",
    });
    expect(parseMeasure("avg(x)")).toBeNull();
    expect(stepQuery.safeParse({ measures: ["sum(a b)"] }).success).toBe(false);
    expect(stepQuery.safeParse({ group_by: "key.Issue" }).success).toBe(false);
    expect(stepQuery.safeParse({ group_by: "value.team" }).success).toBe(true);
    expect(stepQuery.safeParse({ since: "91d" }).success).toBe(false);
    expect(stepQuery.safeParse({ since: "2160h" }).success).toBe(true);
    expect(stepQuery.safeParse({ list: 101 }).success).toBe(false);
    expect(stepQuery.safeParse({ mystery: 1 }).success).toBe(false);
    expect(stepQuery.parse({})).toEqual({ since: "30d", measures: ["count"] });
  });

  test("a query goes over the wire and back unchanged", () => {
    const sent = query({
      agent: "qa",
      where: {
        verdict: ["pass", "ship"],
        "value.score": 3,
        "value.note": "a,b",
      },
      keys: { issue: "ENG-1" },
      since: "7d",
      group_by: "key.issue",
      measures: ["count", "first_pass"],
      list: 5,
    });
    const params = stepQueryParams(sent);
    expect(params).toMatchObject({
      "where.verdict": ["pass", "ship"],
      "where.value.note": ["a,b"],
      "key.issue": "ENG-1",
      measures: "count,first_pass",
      list: "5",
    });
    expect(stepQuery.parse(stepQueryFromParams(params))).toEqual(sent);
    // One value is taken literally, commas, brackets and all.
    expect(
      stepQuery.parse(
        stepQueryFromParams({ "where.verdict": "a,b", "where.note": '["x"]' }),
      ).where,
    ).toEqual({ verdict: ["a,b"], note: ['["x"]'] });
  });

  test("saved queries are named reads", () => {
    expect(
      queriesField.safeParse({
        scorecard: { group_by: "agent", measures: ["count", "first_pass"] },
      }).success,
    ).toBe(true);
    expect(queriesField.safeParse({ Scorecard: {} }).success).toBe(false);
  });
});
