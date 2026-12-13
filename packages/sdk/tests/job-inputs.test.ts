// A job's inputs (`brief.inputs`): saved queries read before the brief is
// filled, rendered as untrusted text within caps, with only what may leave
// the machine for a job that runs elsewhere; their provenance on the
// attempt's start, reported as ids behind `run.inputs`; and the agent's
// revision each finished step records, which queries group by.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { revisionReader, revisionsText } from "../src/agent-revisions";
import { forServer } from "../src/capabilities";
import { stepItem } from "../src/decision-steps";
import {
  MAX_INPUT_STRING,
  MAX_INPUT_TEXT,
  MAX_INPUTS_TEXT,
  ROWS_KEPT_HERE,
  inputQuery,
  inputRoom,
  leavingAnswer,
  leavingRecord,
  placeholders,
  provenanceOf,
  renderBrief,
  renderInput,
} from "../src/jobs";
import { jobInput } from "../src/job-inputs";
import { invalidField, projectManifest } from "../src/project-manifest";
import {
  lifecycleItem,
  MAX_REPORTED_INPUT_STEPS,
  MAX_REPORTED_STEP_ID,
} from "../src/lifecycle-report";
import { runRef, runEventSpan } from "../src/reporting-spans";
import { runEvent, type RunEvent } from "../src/runs";
import { runsCommand } from "../src/runs-cli";
import { finishedEvent } from "../src/run-steps";
import { queryRuns } from "../src/step-reducer";
import {
  newestSteps,
  stepQuery,
  type ListedStep,
  type QueryAnswer,
  type StepRecord,
} from "../src/step-query";
import type { ResolvedShape } from "../src/shapes/types";
import { resolveProject } from "../src/yaml";
import { record } from "../src/ledger";
import { memoryHost } from "./support/project-host";

const BEFORE = `sha256:${"1".repeat(64)}`;
const AFTER = `sha256:${"2".repeat(64)}`;

const recordOf = (overrides: Partial<StepRecord> = {}): StepRecord => ({
  agent: "qa",
  verdict: "pass",
  findings: null,
  usage: {},
  state: null,
  contract: null,
  value: null,
  revision: null,
  ...overrides,
});

const listed = (
  run: string,
  step: string,
  at: string,
  record: Partial<StepRecord> = {},
): ListedStep => ({ run, step, at, record: recordOf(record) });

const answerOf = (overrides: Partial<QueryAnswer> = {}): QueryAnswer => ({
  source: "local",
  since: "30d",
  group_by: null,
  measures: ["count"],
  rows: [],
  truncated: false,
  ...overrides,
});

const INPUT = { query: "lessons" };

describe("an input's declaration", () => {
  const manifestProblem = (brief: unknown) => {
    const parsed = projectManifest.safeParse({
      kind: "nodrail.project/v1",
      jobs: {
        fix: {
          on: [{ manual: {} }],
          runs_on: "local",
          agent: "lead",
          host: "claude-code",
          brief,
        },
      },
    });
    return parsed.success ? null : invalidField(parsed.error.issues);
  };

  test("takes a saved query, a limit up to 200, a window and a source", () => {
    expect(jobInput.parse({ query: "lessons" })).toEqual({
      query: "lessons",
      limit: 50,
      source: "local",
    });
    expect(
      manifestProblem({
        template:
          "{{ inputs.lessons }}\n{{ inputs.lessons.ids }} ({{ inputs.lessons.count }})",
        inputs: {
          lessons: {
            query: "held-gates",
            limit: 200,
            since: "7d",
            source: "cloud",
          },
        },
      }),
    ).toBeNull();
  });

  test.each([
    [
      { template: "x", inputs: { lessons: { query: "q", limit: 201 } } },
      "inputs.lessons.limit",
    ],
    [{ template: "x", inputs: { Lessons: { query: "q" } } }, "inputs.Lessons"],
    [
      { template: "x", inputs: { lessons: { query: "q", since: "91d" } } },
      "At most 90 days",
    ],
    [
      { template: "x", inputs: { lessons: { query: "q", what: 1 } } },
      "inputs.lessons",
    ],
    [
      { template: "{{ inputs.other }}", inputs: { lessons: { query: "q" } } },
      "{{ inputs.other }} names no input",
    ],
    [
      {
        template: "{{ inputs.lessons.values }}",
        inputs: { lessons: { query: "q" } },
      },
      "an input is {{ inputs.<name> }}",
    ],
    [
      {
        template: "x",
        fields: { issue: "{{ inputs.lessons.count }}" },
        inputs: { lessons: { query: "q" } },
      },
      "can't name an input",
    ],
  ])("refuses %j", (brief, message) => {
    expect(manifestProblem(brief)).toContain(message);
  });

  test("names only declared inputs, and nine is too many", () => {
    const inputs = Object.fromEntries(
      Array.from({ length: 9 }, (_, index) => [`i${index}`, { query: "q" }]),
    );
    expect(manifestProblem({ template: "x", inputs })).toContain(
      "At most 8 inputs",
    );
    expect(placeholders("{{ inputs.a.b.c }}")).toHaveProperty("problem");
  });
});

describe("an input against the setup", () => {
  const api = "apiVersion: nodrail.com/v1alpha1";
  const RESOURCES = [
    `${api}\nkind: Agent\nmetadata: { name: lead }`,
    `${api}\nkind: Team\nmetadata: { name: crew }\nspec: { entry: lead, members: [lead] }`,
  ].join("\n---\n");
  const problems = (job: Record<string, unknown>, extra = "") =>
    resolveProject({
      host: memoryHost({
        "nodrail.yaml": `kind: nodrail.project/v1\nresources: ./team.yaml\nruntime: claude-code\nteam: crew\n${extra}queries: { lessons: { group_by: verdict } }\njobs: ${JSON.stringify({ fix: job })}\n`,
        "team.yaml": RESOURCES,
      }),
      catalog: [],
    }).problems.map((each) => `${each.ref}: ${each.message}`);
  const job = (
    inputs: unknown,
    runs_on = "local",
    on: unknown = [{ manual: {} }],
  ) => ({
    on,
    runs_on,
    agent: "lead",
    host: "claude-code",
    brief: { template: "{{ inputs.a }}", inputs },
    ...(runs_on === "command" ? { command: ["./launch.sh"] } : {}),
  });

  test("reads a saved query", () => {
    expect(problems(job({ a: { query: "lessons" } }))).toEqual([]);
    expect(problems(job({ a: { query: "missing" } }))).toEqual([
      "jobs.fix: Input a reads query missing, which nodrail.yaml doesn't save under queries:",
    ]);
  });

  test("reads Cloud only when connected, and at most what Cloud lists", () => {
    expect(problems(job({ a: { query: "lessons", source: "cloud" } }))).toEqual(
      [
        "jobs.fix: Input a reads Cloud (source: cloud), and this project isn't connected: add connect:, or read this machine's ledger with source: local",
      ],
    );
    const connected = "connect: { environment: development, decide: local }\n";
    expect(
      problems(job({ a: { query: "lessons", source: "cloud" } }), connected),
    ).toEqual([]);
    expect(
      problems(
        job({ a: { query: "lessons", source: "cloud", limit: 150 } }),
        connected,
      ),
    ).toEqual(["jobs.fix: Input a lists 150 steps; Cloud lists at most 100"]);
  });

  test("a workflow's job reads Cloud: its runner's ledger starts empty", () => {
    expect(
      problems(job({ a: { query: "lessons" } }, "github-actions")),
    ).toEqual([
      "jobs.fix: Input a reads this machine's ledger, and a GitHub Actions runner starts with an empty one: read Cloud with source: cloud",
    ]);
  });
});

describe("an input in the brief", () => {
  const brief = (
    text: string,
    inputs: Record<string, { text: string; ids: string; count: number }>,
  ) =>
    renderBrief(text, {
      event: {},
      job: { name: "fix", trigger: "manual" },
      inputs,
    });

  test("is one block of JSON lines, newest first, the same each time", () => {
    const answer = answerOf({
      group_by: "verdict",
      rows: [{ group: "fail", values: { count: 2 } }],
      steps: [
        listed("run-a", "s1", "2026-12-01T10:00:00.000Z", { verdict: "fail" }),
        listed("run-b", "s2", "2026-12-02T10:00:00.000Z", {
          verdict: "fail",
          revision: AFTER,
          value: { z: 1, a: "x" },
        }),
      ],
    });
    const reading = renderInput("lessons", answer, INPUT);
    expect(reading.text).toBe(
      [
        "[input lessons: query lessons, local, last 30d, 2 steps, by verdict]",
        '{"count":2,"group":"fail"}',
        `{"agent":"qa","at":"2026-12-02T10:00:00.000Z","contract":null,"findings":null,"revision":"${AFTER}","run":"run-b","state":null,"step":"s2","usage":{},"value":{"a":"x","z":1},"verdict":"fail"}`,
        '{"agent":"qa","at":"2026-12-01T10:00:00.000Z","contract":null,"findings":null,"revision":null,"run":"run-a","state":null,"step":"s1","usage":{},"value":null,"verdict":"fail"}',
      ].join("\n"),
    );
    // One id a line, each a JSON string, whatever a run's name holds.
    expect(reading.ids).toBe('"run-b#s2"\n"run-a#s1"');
    expect(reading.count).toBe(2);
    expect(renderInput("lessons", answer, INPUT)).toEqual(reading);
  });

  test("steps finished at the same instant come out in one order: by run, then step", () => {
    const at = "2026-12-01T10:00:00.000Z";
    const steps = [
      listed("run-b", "s1", at),
      listed("run-a", "s2", at),
      listed("run-a", "s1", at),
    ];
    const expected = [
      { run: "run-a", step: "s1" },
      { run: "run-a", step: "s2" },
      { run: "run-b", step: "s1" },
    ];
    for (const order of [steps, [...steps].reverse()]) {
      const reading = renderInput("lessons", answerOf({ steps: order }), INPUT);
      expect(reading.shown).toEqual(expected);
      expect(reading.ids).toBe('"run-a#s1"\n"run-a#s2"\n"run-b#s1"');
      // The newest few a query lists are the same steps too.
      expect(
        newestSteps(order, 2).map(({ run, step }) => ({ run, step })),
      ).toEqual(expected.slice(0, 2));
    }
  });

  test("says when nothing matched", () => {
    const reading = renderInput("lessons", answerOf({ steps: [] }), INPUT);
    expect(reading).toMatchObject({ ids: "", count: 0, shown: [] });
    expect(reading.text).toContain("[nothing matched]");
    expect(
      brief(
        "Lessons:\n{{ inputs.lessons }}\nCite: [{{ inputs.lessons.ids }}] {{ inputs.lessons.count }}",
        {
          lessons: reading,
        },
      ),
    ).toBe(
      "Lessons:\n[input lessons: query lessons, local, last 30d, 0 steps]\n[nothing matched]\nCite: [] 0",
    );
  });

  test("is untrusted text: no controls, never read as a placeholder", () => {
    const reading = renderInput(
      "lessons",
      answerOf({
        steps: [
          listed("run-a", "s1", "2026-12-01T10:00:00.000Z", {
            value: {
              note: "{{ event.secret }}\u001b[2J‮evil\u{e0041}\nnext",
              ["k‮"]: "v",
            },
          }),
        ],
      }),
      INPUT,
    );
    const text = brief("{{ inputs.lessons }}", { lessons: reading });
    expect(text).toContain('"note":"{{ event.secret }}[2Jevil\\nnext"');
    for (const hidden of ["\u001b", "\u202e", "\u{e0041}"])
      expect(text).not.toContain(hidden);
    expect(text).toContain('"k":"v"');
  });

  test("cuts a long string, and leaves lines out past its room, saying how many", () => {
    const long = "x".repeat(MAX_INPUT_STRING + 10);
    const steps = Array.from({ length: 60 }, (_, index) =>
      listed(
        "run",
        `s${String(index).padStart(2, "0")}`,
        "2026-12-01T10:00:00.000Z",
        {
          value: { note: long },
        },
      ),
    );
    const reading = renderInput("lessons", answerOf({ steps }), INPUT);
    expect(reading.text).toContain("[cut: 10 more characters]");
    expect(reading.text.length).toBeLessThanOrEqual(MAX_INPUT_TEXT);
    expect(reading.count).toBe(60);
    expect(reading.shown.length).toBeLessThan(60);
    expect(reading.text).toMatch(
      new RegExp(`\\[cut: ${60 - reading.shown.length} more lines\\]$`),
    );
    // The ids are the steps shown, not every step returned.
    expect(reading.ids.split("\n")).toHaveLength(reading.shown.length);
  });

  test("shares one room across the inputs: the later ones get what is left", () => {
    expect(inputRoom(0)).toBe(MAX_INPUT_TEXT);
    expect(inputRoom(MAX_INPUTS_TEXT - 100)).toBe(100);
    expect(inputRoom(MAX_INPUTS_TEXT + 1)).toBe(0);
    const reading = renderInput(
      "late",
      answerOf({ steps: [listed("run", "s", "2026-12-01T10:00:00.000Z")] }),
      INPUT,
      inputRoom(MAX_INPUTS_TEXT),
    );
    expect(reading.shown).toEqual([]);
    expect(reading.text).toContain("[cut: 1 more lines]");
  });

  test("an input the job didn't read names nothing", () => {
    expect(() => brief("{{ inputs.other }}", {})).toThrow(
      "{{ inputs.other }} names no input the job declares under brief.inputs",
    );
  });

  test("runs the saved query with its window and as many steps as it asks", () => {
    const saved = stepQuery.parse({ group_by: "verdict", list: 5 });
    expect(inputQuery(saved, { limit: 150, since: "7d" })).toMatchObject({
      group_by: "verdict",
      list: 150,
      since: "7d",
    });
    expect(inputQuery(saved, { limit: 3 })).toMatchObject({
      since: "30d",
      list: 3,
    });
    // A limit of 0 reads the rows alone.
    expect(inputQuery(saved, { limit: 0 })).not.toHaveProperty("list");
  });
});

describe("an input for a job that runs elsewhere", () => {
  const shape: ResolvedShape = {
    for: null,
    properties: {
      verdict: {
        type: "enum",
        values: ["pass", "fail"],
        optional: false,
        for: null,
        report: null,
        classification: null,
        role: "verdict",
      },
      ticket: {
        type: "integer",
        min: 0,
        max: null,
        unit: null,
        optional: false,
        for: null,
        report: null,
        classification: null,
        role: null,
      },
      lesson: {
        type: "string",
        min: 0,
        max: 500,
        optional: false,
        for: null,
        report: null,
        classification: null,
        role: null,
        share: "cloud",
      },
      note: {
        type: "string",
        min: 0,
        max: 500,
        optional: false,
        for: null,
        report: null,
        classification: null,
        role: null,
      },
      token: {
        type: "string",
        min: 0,
        max: 500,
        optional: false,
        for: null,
        report: null,
        classification: "secret",
        role: null,
      },
    },
  };
  const value = {
    verdict: "fail",
    ticket: 7,
    lesson: "Run the tests first",
    note: "kept here",
    token: "s3cret",
  };

  const NOW = `sha256:${"c".repeat(64)}`;
  const current = { shape, contract: NOW };
  const qaRecord = (value: Record<string, unknown>) =>
    recordOf({ contract: "qa", value, verdict: "fail" });

  test("keeps only what the contract shares: never local, classified or undeclared fields", () => {
    expect(leavingRecord(qaRecord(value), current, NOW)).toEqual(
      recordOf({
        contract: "qa",
        verdict: "fail",
        findings: null,
        usage: {},
        value: { verdict: "fail", ticket: 7, lesson: "Run the tests first" },
      }),
    );
  });

  test("a value with a field the contract doesn't declare keeps nothing", () => {
    expect(
      leavingRecord(qaRecord({ ...value, extra: "undeclared" }), current, NOW)
        .value,
    ).toBeNull();
  });

  test("a receipt read with no contract the agent has now keeps nothing", () => {
    expect(leavingRecord(qaRecord(value), null, NOW)).toMatchObject({
      verdict: null,
      value: null,
      usage: {},
      findings: null,
    });
  });

  test("a value read under an older contract of the same name keeps nothing", () => {
    // ticket was free text, kept here; it is an integer now, and shared.
    const old = { ...value, ticket: "ACME-7 call Ana at +34 600 000 000" };
    const before = `sha256:${"b".repeat(64)}`;
    for (const record of [qaRecord(old), qaRecord(value)])
      expect(leavingRecord(record, current, before)).toMatchObject({
        verdict: null,
        value: null,
        usage: {},
        findings: null,
      });
    // A step with no digest (a ledger from before it was recorded) too.
    expect(leavingRecord(qaRecord(value), current, null).value).toBeNull();
  });

  test("a value that isn't one of the contract's now keeps nothing, whatever its digest says", () => {
    const old = { ...value, ticket: "ACME-7 call Ana" };
    expect(leavingRecord(qaRecord(old), current, NOW)).toMatchObject({
      verdict: null,
      value: null,
    });
    // An enum now: a value the old free text allowed isn't one of them.
    const kinds: ResolvedShape = {
      ...shape,
      properties: {
        ...shape.properties,
        ticket: {
          type: "enum",
          values: ["bug", "chore"],
          optional: false,
          for: null,
          report: null,
          classification: null,
          role: null,
        },
      },
    };
    expect(
      leavingRecord(
        qaRecord({ ...value, ticket: "private note" }),
        { shape: kinds, contract: NOW },
        NOW,
      ).value,
    ).toBeNull();
  });

  test("a field kept local before and shared now leaves only from a value read under the contract now", () => {
    // note is shared now; a value read when it was local has another digest.
    const shared: ResolvedShape = {
      ...shape,
      properties: {
        ...shape.properties,
        note: { ...shape.properties.note!, share: "cloud" },
      },
    };
    const before = `sha256:${"b".repeat(64)}`;
    expect(
      leavingRecord(qaRecord(value), { shape: shared, contract: NOW }, before)
        .value,
    ).toBeNull();
    expect(
      leavingRecord(qaRecord(value), { shape: shared, contract: NOW }, NOW)
        .value,
    ).toMatchObject({ note: "kept here" });
  });

  test("a fixed receipt keeps its verdict, its findings as a count", () => {
    expect(
      leavingRecord(recordOf({ findings: ["style", "tests"] }), null, null),
    ).toMatchObject({ verdict: "pass", findings: 2, value: null });
  });

  const context = {
    contracts: (agent: string, receipt: string) =>
      agent === "qa" && receipt === "qa" ? current : null,
    keys: { team: { from: ["env:TEAM"], share: "cloud" as const } },
  };

  test("rows go only when grouped and measured by what may leave", () => {
    const steps = [
      {
        ...listed("job:fix:ENG-7", "s", "2026-12-01T10:00:00.000Z", {
          contract: "qa",
          value,
        }),
        contract_digest: NOW,
      },
    ];
    const rows = [{ group: "kept here", values: { count: 1 } }];
    const kept = (query: object) =>
      leavingAnswer(answerOf({ rows, steps }), stepQuery.parse(query), context);
    expect(kept({ group_by: "value.note" }).rows).toEqual([]);
    expect(kept({ group_by: "value.note" }).notes).toEqual([ROWS_KEPT_HERE]);
    expect(kept({ measures: ["sum(value.ticket)"] }).rows).toEqual([]);
    expect(kept({ group_by: "key.other" }).rows).toEqual([]);
    expect(kept({ group_by: "revision" }).rows).toEqual(rows);
    expect(kept({ group_by: "key.team" }).rows).toEqual(rows);
    // Usage adds up steps whose contract kept it local, then or now: it stays.
    expect(kept({ group_by: "usage.usd" }).rows).toEqual([]);
    expect(
      kept({ group_by: "key.team", measures: ["sum(usage.usd)"] }).rows,
    ).toEqual([]);
    const answer = kept({ group_by: "value.note" });
    // The run keeps its name here, for provenance.
    expect(answer.steps?.[0]?.run).toBe("job:fix:ENG-7");
    const reading = renderInput("lessons", answer, {
      ...INPUT,
      runName: runRef,
    });
    // What the job gets names it by its ref: the name holds a key kept here.
    expect(reading.text).not.toContain("ENG-7");
    expect(reading.text).toContain(runRef("job:fix:ENG-7"));
    expect(reading.ids).toBe(JSON.stringify(`${runRef("job:fix:ENG-7")}#s`));
    expect(reading.shown).toEqual([{ run: "job:fix:ENG-7", step: "s" }]);
    expect(reading.text).not.toContain("kept here");
    expect(reading.text).not.toContain("s3cret");
    expect(reading.text).toContain("Run the tests first");
  });

  test("a Cloud answer keeps what Cloud keeps", () => {
    const steps = [listed("job:fix:ENG-7", "s", "2026-12-01T10:00:00.000Z")];
    const rows = [{ group: "x", values: { count: 1 } }];
    const cloud = answerOf({ source: "cloud", rows, steps });
    expect(
      leavingAnswer(
        cloud,
        stepQuery.parse({ group_by: "value.note" }),
        context,
      ),
    ).toBe(cloud);
  });
});

describe("an input's provenance", () => {
  const reading = renderInput(
    "lessons",
    answerOf({
      steps: Array.from({ length: 60 }, (_, index) =>
        listed(
          `run-${index}`,
          "s",
          `2026-12-01T10:${String(index).padStart(2, "0")}:00.000Z`,
        ),
      ),
    }),
    INPUT,
  );
  const provenance = provenanceOf(
    "lessons",
    { query: "lessons", source: "local" },
    `sha256:${"3".repeat(64)}`,
    reading,
  );

  test("is the query, its digest, the count and the ids shown, up to 50", () => {
    expect(provenance).toMatchObject({
      name: "lessons",
      query: "lessons",
      source: "local",
      count: 60,
    });
    expect(provenance.steps).toHaveLength(50);
    expect(provenance.steps[0]).toEqual({ run: "run-59", step: "s" });
  });

  const start = {
    type: "run.started" as const,
    at: "2026-12-01T10:00:00.000Z",
    job: "fix",
    trigger: "manual" as const,
    invocation: "0a1b2c3d",
    attempt: 1,
    deadline: "2026-12-01T11:00:00.000Z",
    inputs: [provenance],
  };

  test("is recorded on the attempt's start, and shown by runs show", () => {
    expect(runEvent.parse(start)).toEqual(start);
    const directory = mkdtempSync(join(tmpdir(), "nodrail-inputs-"));
    record(directory, "job:fix:1", start);
    const lines: string[] = [];
    runsCommand(
      ["show", "job:fix:1"],
      { log: (text) => lines.push(text), error: (text) => lines.push(text) },
      { NODRAIL_LEDGER: directory },
    );
    expect(lines.join("\n")).toContain(
      "read 60 steps from query lessons (input lessons, local: run-59#s, run-58#s",
    );
  });

  test("goes to the control plane as ids: run refs and step ids, never a name or value", () => {
    const item = lifecycleItem("job:fix:1", start, {
      runner: "local",
      trigger: "manual",
    })!;
    const [sent] = (item.lifecycle as { inputs: { steps: object[] }[] }).inputs;
    expect(sent!.steps).toHaveLength(MAX_REPORTED_INPUT_STEPS);
    expect(sent!.steps[0]).toEqual({ run: runRef("run-59"), step: "s" });
    expect(JSON.stringify(item)).not.toContain("run-59");
    // Every run is hashed, one named like a ref too: one rule.
    const hex = lifecycleItem(
      "job:fix:1",
      {
        ...start,
        inputs: [
          { ...provenance, steps: [{ run: "a".repeat(32), step: "s" }] },
        ],
      },
      { runner: "local", trigger: "manual" },
    )!;
    expect(JSON.stringify(hex)).toContain(`"run":"${runRef("a".repeat(32))}"`);
    // A step id too long for the control plane is left out; the count says.
    const long = lifecycleItem(
      "job:fix:1",
      {
        ...start,
        inputs: [
          {
            ...provenance,
            steps: [
              { run: "r", step: "x".repeat(MAX_REPORTED_STEP_ID + 1) },
              { run: "r", step: "s" },
            ],
          },
        ],
      },
      { runner: "local", trigger: "manual" },
    )!;
    expect(
      (long.lifecycle as { inputs: { steps: object[]; count: number }[] })
        .inputs[0],
    ).toMatchObject({ count: 60, steps: [{ run: runRef("r"), step: "s" }] });
  });

  test("a control plane without run.inputs gets the start without them", () => {
    const item = lifecycleItem("job:fix:1", start, {
      runner: "local",
      trigger: "manual",
    })!;
    const bare = forServer(item, new Set(["run.lifecycle"]));
    expect(bare.lifecycle).not.toHaveProperty("inputs");
    expect(bare.lifecycle).toHaveProperty("deadline");
    expect(
      forServer(item, new Set(["run.lifecycle", "run.inputs"])).lifecycle,
    ).toHaveProperty("inputs");
    // Without run.lifecycle nothing of it goes.
    expect(forServer(item, new Set())).not.toHaveProperty("lifecycle");
  });
});

describe("the agent's revision on its steps", () => {
  const document = { version: 2, rules: [], gates: [], receipts: {} } as never;
  const finish = (
    revision: string | null,
    step = "s1",
    at = "2026-12-01T10:00:00.000Z",
  ) =>
    finishedEvent({
      document,
      step: { id: step, agent: "qa" },
      message: "```nodrail-receipt\nverdict: pass\n```",
      via: "stop",
      at,
      cwd: tmpdir(),
      revision,
    });

  test("a finished step records it, when apply installed one", () => {
    expect(finish(AFTER)).toMatchObject({ revision: AFTER });
    expect(finish(null)).not.toHaveProperty("revision");
    expect(runEvent.parse(finish(AFTER))).toHaveProperty("revision", AFTER);
    expect(() =>
      runEvent.parse({ ...finish(null), revision: "abc" }),
    ).toThrow();
  });

  test("queries group and filter by it, as any field of the record", () => {
    const events: RunEvent[] = [
      finish(BEFORE, "s1", new Date(Date.now() - 3_000).toISOString()),
      finish(AFTER, "s2", new Date(Date.now() - 2_000).toISOString()),
      finish(AFTER, "s3", new Date(Date.now() - 1_000).toISOString()),
      finish(null, "s4", new Date().toISOString()),
    ];
    const answer = queryRuns(
      [{ run: "r", events }],
      stepQuery.parse({ group_by: "revision" }),
    );
    expect(answer.rows).toEqual([
      { group: BEFORE, values: { count: 1 } },
      { group: AFTER, values: { count: 2 } },
      { group: null, values: { count: 1 } },
    ]);
    expect(
      queryRuns(
        [{ run: "r", events }],
        stepQuery.parse({ where: { revision: BEFORE }, list: 5 }),
      ).steps?.map((each) => each.step),
    ).toEqual(["s1"]);
  });

  test("goes to a control plane that reads step.revision, as a digest only", () => {
    const step = stepItem("feat/a", finish(AFTER), {
      policyDigest: null,
      document,
    })!;
    expect(step.item).toHaveProperty("revision", AFTER);
    expect(forServer(step.item, new Set())).not.toHaveProperty("revision");
    expect(forServer(step.item, new Set(["step.revision"]))).toHaveProperty(
      "revision",
      AFTER,
    );
    const span = runEventSpan({
      run: "feat/a",
      event: finish(AFTER),
      host: "claude-code",
      machine: "d".repeat(32),
    });
    expect(JSON.stringify(span)).toContain("nodrail.agent.revision");
  });

  test("a step's text is sent as a database can hold it", () => {
    const sent = (event: Parameters<typeof stepItem>[1]) =>
      stepItem("r\0", event, { policyDigest: null, document })!.item;
    const step = { id: "s\u2400\ufffd" };
    const finished = { ...finish(AFTER), step: "s\0\ud83d" } as const;
    expect(sent(finished)).toMatchObject({ run: { key: "r\u2400" }, step });
    const { agent, at } = finished;
    expect(
      sent({ type: "step.started", step: finished.step, agent, at }),
    ).toMatchObject({ step });
  });

  test("the hook reads it from beside the effective policy, by agent", () => {
    const project = mkdtempSync(join(tmpdir(), "nodrail-revisions-"));
    mkdirSync(join(project, ".nodrail"));
    writeFileSync(
      join(project, ".nodrail", "revisions.json"),
      revisionsText({ QA: AFTER, lead: BEFORE }),
    );
    const policy = join(project, ".nodrail", "effective.yaml");
    const read = revisionReader([policy]);
    expect(read("qa")).toBe(AFTER);
    expect(read("Lead")).toBe(BEFORE);
    expect(read("other")).toBeNull();
    // A policy read from anywhere else, or two files, names none.
    expect(revisionReader([join(project, "rules.yaml")])("qa")).toBeNull();
    expect(revisionReader([policy, policy])("qa")).toBeNull();
    writeFileSync(join(project, ".nodrail", "revisions.json"), "{");
    expect(revisionReader([policy])("qa")).toBeNull();
    // Over 256 KiB, a folder in its place, or none at all: none either.
    writeFileSync(
      join(project, ".nodrail", "revisions.json"),
      `${revisionsText({ qa: AFTER })}${" ".repeat(256 * 1024)}`,
    );
    expect(revisionReader([policy])("qa")).toBeNull();
    rmSync(join(project, ".nodrail", "revisions.json"));
    expect(revisionReader([policy])("qa")).toBeNull();
    mkdirSync(join(project, ".nodrail", "revisions.json"));
    expect(revisionReader([policy])("qa")).toBeNull();
  });
});
