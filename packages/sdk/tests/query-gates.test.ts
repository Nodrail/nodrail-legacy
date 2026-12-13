// Engine level 10: a gate requirement on a saved query of the runs' steps,
// "the reviewer said ship for this issue in the last 7 days". From the
// rule file to the hook's ledger: compile problems, cases with history, a
// hole in the history, and what is read of 1,000 runs.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { caseHistory, toRunContext } from "../src/case-runs";
import { historyReader } from "../src/hook-history";
import { readRunsSince, record, runFile } from "../src/ledger";
import { policyDocument } from "../src/policies";
import type { HistoryReader, QueryNeed } from "../src/query-requirement";
import type { RunEvent } from "../src/runs";
import { simulate } from "../src/simulator";
import { queryRuns } from "../src/step-reducer";
import { compilePolicies } from "../src/yaml";
import { cli } from "./run-cli.ts";
import { expectGrowth } from "./support/growth.ts";
import { hookAnswer } from "./support/hook-answers.ts";

// Counted, not replaced: how often the ledger's files are read.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readdirSync: vi.fn(fs.readdirSync),
    readFileSync: vi.fn(fs.readFileSync),
    statSync: vi.fn(fs.statSync),
  };
});

const RULES = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: ["branch:([A-Z][A-Z0-9]+-\\\\d+)"] }
- queries:
    shipped:
      agent: reviewer
      where: { verdict: ship }
      since: 7d
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Shipped before a push
  id: shipped-push
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue, where: { count: { min: 1 } } }
`;

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const issues = (text: string) => {
  const result = compile(text);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
};
const documentOf = (text: string) => {
  const result = compile(text);
  if (!result.ok)
    throw new Error(result.issues.map((i) => i.message).join("\n"));
  return result.document;
};

const NOW = new Date("2026-12-11T12:00:00Z");
const push = {
  agentId: "main",
  installationId: "local",
  toolKey: "shell",
  operationKey: "command.run",
  resourceKind: "command",
  resourceId: "git push",
  params: {},
};

/** The first gate's requirements on queries. */
const queriesOf = (document: object): QueryNeed[] =>
  (document as { gates: { queries?: QueryNeed[] }[] }).gates[0]?.queries ?? [];

type History = Parameters<typeof caseHistory>[0];

function decide(history: History, keys?: Record<string, string>) {
  const document = documentOf(RULES);
  return simulate({
    document,
    descriptor: push,
    now: NOW,
    run: toRunContext([], undefined, { keys: keys ?? { issue: "ENG-1" } }),
    history: caseHistory(history, NOW),
  });
}

const shipped = (issue: string, ago = "1h", verdict = "ship") => ({
  keys: { issue },
  ago,
  run: [{ finished: "reviewer", verdict }],
});

describe("compiling a requirement on a query", () => {
  test("inlines the query into the gate of a version 4 document", () => {
    const document = documentOf(RULES);
    expect(document.version).toBe(4);
    expect(queriesOf(document)).toEqual([
      {
        query: "shipped",
        read: {
          agent: "reviewer",
          where: { verdict: ["ship"] },
          since: "7d",
          measures: ["count"],
        },
        per: "issue",
        min: { count: 1 },
        authority: "agent-reported",
      },
    ]);
  });

  test("defaults to at least one step counted", () => {
    const text = RULES.replace(", where: { count: { min: 1 } }", "");
    expect(queriesOf(documentOf(text))[0]?.min).toEqual({ count: 1 });
  });

  test("needs engine level 10, in the gate's file and the queries'", () => {
    const low = RULES.replace(
      "required_engine_version: 10",
      "required_engine_version: 9",
    );
    // Level 9 files are refused here only by what they use.
    expect(issues(low)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "Saved queries need required_engine_version: 10",
        ),
        expect.stringContaining(
          "Requirements on a query need required_engine_version: 10",
        ),
      ]),
    );
  });

  test("refuses an unknown query, an undeclared key and an upper bound", () => {
    expect(issues(RULES.replace("{ query: shipped", "{ query: nope"))).toEqual([
      expect.stringContaining("No query named nope"),
    ]);
    expect(issues(RULES.replace("per: key.issue", "per: key.team"))).toEqual([
      "No key named team is declared.",
    ]);
    expect(
      issues(RULES.replace("count: { min: 1 }", "count: { max: 0 }")),
    ).toEqual([expect.stringContaining("A gate reads a lower bound only")]);
    expect(
      issues(RULES.replace("count: { min: 1 }", "first_pass: { min: 1 }")),
    ).toEqual([
      expect.stringContaining("first_pass isn't one of the query's measures"),
    ]);
  });

  test("refuses a query that isn't one row of counts or sums", () => {
    expect(
      issues(RULES.replace("since: 7d", "since: 7d\n      group_by: agent")),
    ).toEqual([
      expect.stringContaining("A gate reads one row of count or sum(<path>)"),
    ]);
  });

  test("refuses a query requirement that also names an agent, or asks for more authority", () => {
    expect(
      issues(
        RULES.replace("{ query: shipped,", "{ query: shipped, agent: qa,"),
      ),
    ).toEqual([expect.stringContaining("A requirement names an agent")]);
    expect(
      issues(
        RULES.replace(
          "{ query: shipped,",
          "{ query: shipped, authority: runtime-observed,",
        ),
      ),
    ).toEqual([expect.stringContaining("agent-reported")]);
  });

  test("an older engine refuses the document", () => {
    const document = documentOf(RULES) as { gates: object[] };
    const old = {
      ...document,
      gates: document.gates.map((gate) => ({ ...gate, queries: [{}] })),
    };
    expect(policyDocument.safeParse(old).success).toBe(false);
  });
});

describe("a gate on a query, with history", () => {
  test("met: the reviewer said ship for this issue within the window", () => {
    expect(decide([shipped("ENG-1")]).outcome).toBe("allow");
  });

  test("too old: the only ship is past the window", () => {
    const result = decide([shipped("ENG-1", "8d")]);
    expect(result.outcome).toBe("deny");
    expect(result.explanation).toContain(
      "shipped for issue ENG-1 has count 0 in the last 7d, below 1",
    );
  });

  test("wrong key: a ship for another issue doesn't count, and the reason names query and key", () => {
    const result = decide([shipped("ENG-1")], { issue: "ENG-2" });
    expect(result.outcome).toBe("deny");
    expect(result.explanation).toContain("shipped for issue ENG-2");
    expect(result.explanation).toContain(
      "nodrail runs query shipped --key issue=ENG-2",
    );
  });

  test("wrong verdict: a fix-first is not a ship", () => {
    expect(decide([shipped("ENG-1", "1h", "fix-first")]).outcome).toBe("deny");
  });

  test("count below the minimum", () => {
    const text = RULES.replace("count: { min: 1 }", "count: { min: 2 }");
    const result = simulate({
      document: documentOf(text),
      descriptor: push,
      now: NOW,
      run: toRunContext([], undefined, { keys: { issue: "ENG-1" } }),
      history: caseHistory([shipped("ENG-1")], NOW),
    });
    expect(result.outcome).toBe("deny");
    expect(result.explanation).toContain("count 1 in the last 7d, below 2");
  });

  test("a run with no value of the key is unmet, and says so", () => {
    const result = decide([shipped("ENG-1")], {});
    expect(result.outcome).toBe("deny");
    expect(result.explanation).toContain("this run has no issue");
  });

  test("no reader is unmet", () => {
    const result = simulate({
      document: documentOf(RULES),
      descriptor: push,
      now: NOW,
      run: toRunContext([], undefined, { keys: { issue: "ENG-1" } }),
    });
    expect(result.outcome).toBe("deny");
  });

  test("policy test --cases reads keys and history", async () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-query-cases-"));
    const rules = join(folder, "rules.yaml");
    writeFileSync(rules, RULES);
    const cases = join(folder, "cases.yaml");
    writeFileSync(
      cases,
      `- name: met
  call: { command: git push }
  keys: { issue: ENG-1 }
  history:
    - { keys: { issue: ENG-1 }, ago: 2h, run: [{ finished: reviewer, verdict: ship }] }
  expect: allow
- name: wrong key
  call: { command: git push }
  keys: { issue: ENG-2 }
  history:
    - { keys: { issue: ENG-1 }, ago: 2h, run: [{ finished: reviewer, verdict: ship }] }
  expect: deny
- name: too old
  call: { command: git push }
  keys: { issue: ENG-1 }
  history:
    - { keys: { issue: ENG-1 }, ago: 9d, run: [{ finished: reviewer, verdict: ship }] }
  expect: deny
`,
    );
    const result = await cli(["test", rules, "--cases", cases]);
    expect(result.stdout).toContain("3 of 3 passed");
    expect(result.code).toBe(0);
  });
});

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
const finished = (agent: string, verdict: string, at: string): RunEvent[] => [
  dispatch(at),
  { type: "step.started", step: `${agent}-1`, agent, at },
  {
    type: "step.finished",
    step: `${agent}-1`,
    agent,
    at,
    verdict,
    findings: [],
    usage: {},
  },
];
const pinned = (issue: string, at: string): RunEvent => ({
  type: "run.key",
  at,
  name: "issue",
  value: issue,
  source: "branch:([A-Z][A-Z0-9]+-\\d+)",
});

describe("the hook's read of the ledger", () => {
  test("reads only files written in the window, and a hole is unmet", () => {
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-query-ledger-"));
    const at = new Date(NOW.getTime() - 3_600_000).toISOString();
    for (const event of [
      pinned("ENG-1", at),
      ...finished("reviewer", "ship", at),
    ])
      record(ledger, "repo/ENG-1", event);
    const document = documentOf(RULES);
    const run = toRunContext([], undefined, { keys: { issue: "ENG-1" } });
    const decideWith = () =>
      simulate({
        document,
        descriptor: push,
        now: NOW,
        run,
        history: historyReader(
          document as Parameters<typeof historyReader>[0],
          ledger,
        ),
      });
    expect(decideWith().outcome).toBe("allow");

    // A file not written to within the window is never opened.
    const file = runFile(ledger, "repo/ENG-1");
    const old = (NOW.getTime() - 8 * 86_400_000) / 1000;
    utimesSync(file, old, old);
    expect(readRunsSince(ledger, NOW.getTime() - 7 * 86_400_000)).toEqual([]);

    // A line that can't be read in a file it must read: unmet, and said.
    record(ledger, "repo/ENG-9", pinned("ENG-9", at));
    appendFileSync(runFile(ledger, "repo/ENG-9"), "not json\n{}\n");
    utimesSync(file, NOW.getTime() / 1000, NOW.getTime() / 1000);
    const held = decideWith();
    expect(held.outcome).toBe("deny");
    expect(held.explanation).toContain("shipped can't be read");
  });

  /** Both queries' gates: what one reader reads serves them all. */
  const TWO = `${RULES.replace(
    "- rule: Push",
    "    tested: { agent: qa, where: { verdict: pass }, since: 7d }\n- rule: Push",
  )}- gate: Tested before a push
  command: { prefix: git push }
  requires:
    - { query: tested, per: key.issue, where: { count: { min: 1 } } }
`;
  const recent = new Date(NOW.getTime() - 3_600_000).toISOString();
  const eventsOf = (index: number) => [
    pinned(`ENG-${index}`, recent),
    ...finished("reviewer", index % 2 ? "ship" : "fix-first", recent),
    ...finished("qa", "pass", recent),
  ];
  const two = documentOf(TWO);
  const decide = (history: HistoryReader | null) =>
    simulate({
      document: two,
      descriptor: push,
      now: NOW,
      run: toRunContext([], undefined, { keys: { issue: "ENG-1" } }),
      history,
    });

  test("of 1,000 runs, opens the 100 in the window once, for two queries", () => {
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-query-many-"));
    mkdirSync(ledger, { recursive: true });
    const old = (NOW.getTime() - 30 * 86_400_000) / 1000;
    for (let index = 0; index < 1000; index += 1) {
      const run = `repo/ENG-${index}`;
      for (const event of eventsOf(index)) record(ledger, run, event);
      if (index >= 100) utimesSync(runFile(ledger, run), old, old);
    }
    const document = two as Parameters<typeof historyReader>[0];
    const calls = (step: unknown) =>
      vi
        .mocked(step as typeof readFileSync)
        .mock.calls.filter(([file]) => String(file).startsWith(ledger)).length;
    vi.mocked(readFileSync).mockClear();
    vi.mocked(statSync).mockClear();
    vi.mocked(readdirSync).mockClear();
    expect(decide(historyReader(document, ledger)).outcome).toBe("allow");
    expect(calls(readFileSync)).toBe(100);
    expect(calls(readdirSync)).toBe(1);
    // Each file's time, and again that of each one opened.
    expect(calls(statSync)).toBe(1_100);
  });

  test("judges the runs it read in time that grows no faster than they do", () => {
    // The query as the gate asks it.
    let asked: Parameters<HistoryReader["answer"]>[0] | undefined;
    const answer: HistoryReader["answer"] = (query, now) => {
      asked = query;
      return queryRuns([], query, { now });
    };
    expect(decide({ answer }).outcome).toBe("deny");
    expectGrowth({
      size: 1000,
      input: (count) =>
        Array.from({ length: count }, (_, index) => ({
          run: `repo/ENG-${index}`,
          events: eventsOf(index),
        })),
      run: (runs) => queryRuns(runs, asked!, { now: NOW }),
    });
  });
});

describe("the real hook", () => {
  test("allows a push once a run on the same issue has the reviewer's ship", async () => {
    const repo = mkdtempSync(join(tmpdir(), "nodrail-query-hook-"));
    spawnSync("git", ["init", "-q", "-b", "ENG-1"], { cwd: repo });
    const file = join(repo, "rules.yaml");
    writeFileSync(
      file,
      `${RULES}- rule: Agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`,
    );
    const base = { session_id: "s-1", cwd: repo, transcript_path: "/dev/null" };
    const send = (event: object) =>
      cli(["hook", file], JSON.stringify({ ...base, ...event }));
    const pushNow = async (session = "s-1", cwd = repo) =>
      hookAnswer(
        (
          await send({
            session_id: session,
            cwd,
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command: "git push" },
          })
        ).stdout,
      );
    const before = await pushNow();
    expect(before.permissionDecision).toBe("deny");
    expect(before.permissionDecisionReason).toContain(
      "shipped for issue ENG-1",
    );
    await send({
      hook_event_name: "PreToolUse",
      tool_name: "Agent",
      tool_input: { subagent_type: "reviewer", prompt: "Review." },
    });
    await send({
      hook_event_name: "SubagentStart",
      agent_id: "r1",
      agent_type: "reviewer",
    });
    await send({
      hook_event_name: "SubagentStop",
      agent_id: "r1",
      agent_type: "reviewer",
      last_assistant_message:
        "Done.\n\n```nodrail-receipt\nverdict: ship\n```\n",
      stop_hook_active: false,
    });
    expect((await pushNow()).permissionDecision).toBe("allow");
    // A new session in a worktree on another issue: a new run, with its
    // own key, in the same clone's ledger.
    const git = (...args: string[]) => spawnSync("git", args, { cwd: repo });
    git(
      "-c",
      "user.email=t@example.com",
      "-c",
      "user.name=T",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "one",
    );
    const worktree = mkdtempSync(join(tmpdir(), "nodrail-query-eng2-"));
    git("worktree", "add", "-q", "-b", "ENG-2", join(worktree, "w"));
    const other = await pushNow("s-3", join(worktree, "w"));
    expect(other.permissionDecision).toBe("deny");
    expect(other.permissionDecisionReason).toContain("shipped for issue ENG-2");
  });
});
