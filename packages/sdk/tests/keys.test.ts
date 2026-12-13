// Keys: values a team declares, read from the sources it lists in order,
// checked strictly and pinned in the run's ledger, so they don't change
// mid-run. Nothing is built in: every test declares its own key. End to end
// through `nodrail-policy hook` in a scratch git repository, with the
// ledger where it really goes.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  KEY_VALUE,
  extractKey,
  keyAttributes,
  keyDeclaration,
  keyRegexProblem,
  keySourceOf,
  keyValueOf,
  keyValuesOf,
  keysField,
  keysFromAttributes,
  keysFromBranch,
  sharedKeys,
  type KeyDeclaration,
} from "../src/keys.ts";
import { currentKeys, keysBeforeCall, reportedKeys } from "../src/hook-keys.ts";
import { readRun, runFile } from "../src/ledger.ts";
import { pinKey, pinnedKey, pinnedKeys } from "../src/run-keys.ts";
import type { RunEvent } from "../src/runs.ts";
import { runEvent } from "../src/runs.ts";
import { runsCommand } from "../src/runs-cli.ts";
import { runHook } from "../src/run-hook.ts";
import { reporterOf } from "../src/hook-reporting.ts";
import { spoolFolder } from "../src/telemetry.ts";
import { compilePolicies } from "../src/yaml";
import { keysOf } from "../src/policies.ts";
import { cli } from "./run-cli.ts";
import { opaque } from "./support/opaque-text.ts";

const AT = "2026-12-01T10:00:00.000Z";

/** The docs' example: an `ENG-123` issue key, as a team would declare it. */
const ISSUE: KeyDeclaration = {
  from: ["env:NODRAIL_ISSUE", "brief:issue", "branch:([A-Z][A-Z0-9]+-\\d+)"],
};

describe("what a key's value is", () => {
  test.each(["ENG-1", "ENG-123", "PROJ_7.2-15", "gh-42", "a", "42", "x:y#1"])(
    "%s is one",
    (value) => expect(keyValueOf(value)).toBe(value),
  );

  test.each([
    "",
    " ENG-1",
    "-ENG",
    "ENG 1",
    "ENG/1",
    "../x",
    "a\\b",
    "fix the login bug",
    "ÉNG-1",
    "ENG-1\u0000",
    "‮ENG",
    "x".repeat(129),
    42,
    null,
  ])("%j isn't one, never cut or fixed", (value) =>
    expect(keyValueOf(value)).toBeNull(),
  );

  test("at most 128 characters", () => {
    expect(KEY_VALUE.test(`A${"1".repeat(127)}`)).toBe(true);
    expect(KEY_VALUE.test(`A${"1".repeat(128)}`)).toBe(false);
  });

  test("values from a wire keep only valid names and values", () => {
    expect(
      keyValuesOf({
        issue: "ENG-1",
        Team: "x",
        "a.b": "x",
        bad: "a b",
        n: 1,
      }),
    ).toEqual({ issue: "ENG-1" });
    expect(keyValuesOf(["ENG-1"])).toEqual({});
    expect(keyValuesOf(null)).toEqual({});
  });
});

describe("declaring keys", () => {
  const problems = (keys: unknown) => {
    const parsed = keysField.safeParse(keys);
    return parsed.success
      ? []
      : parsed.error.issues.map(
          (issue) => `${issue.path.join(".")}: ${issue.message}`,
        );
  };

  test("the docs' example declares", () => {
    expect(problems({ issue: ISSUE })).toEqual([]);
    expect(
      problems({
        issue: { ...ISSUE, pattern: "[A-Z]+-\\d+", share: "cloud" },
        customer: { from: ["brief:customer.id"], share: "local" },
      }),
    ).toEqual([]);
  });

  test("names are lowercase identifiers", () => {
    expect(problems({ Issue: ISSUE })).not.toEqual([]);
    expect(problems({ "1x": ISSUE })).not.toEqual([]);
    expect(problems({ [`a${"b".repeat(32)}`]: ISSUE })).not.toEqual([]);
  });

  test("a branch source needs exactly one capture group", () => {
    expect(problems({ k: { from: ["branch:[A-Z]+-\\d+"] } })[0]).toMatch(
      /exactly 1 capture group/,
    );
    expect(problems({ k: { from: ["branch:(a)(b)"] } })[0]).toMatch(
      /exactly 1 capture group/,
    );
    expect(problems({ k: { from: ["branch:(?:x-)?(\\d+)"] } })).toEqual([]);
  });

  test("sources, patterns and sharing are checked", () => {
    expect(problems({ k: { from: ["file:x"] } })[0]).toMatch(
      /isn't a key source/,
    );
    expect(problems({ k: { from: ["env:"] } })[0]).toMatch(/env:/);
    expect(problems({ k: { from: ["brief:a b"] } })[0]).toMatch(/brief:/);
    expect(problems({ k: { from: [] } })).not.toEqual([]);
    expect(problems({ k: { from: ["branch:("] } })[0]).toMatch(
      /isn't a regular expression/,
    );
    expect(problems({ k: { ...ISSUE, pattern: "(" } })[0]).toMatch(
      /isn't a regular expression/,
    );
    expect(problems({ k: { ...ISSUE, share: "public" } })).not.toEqual([]);
    expect(problems({ k: { ...ISSUE, other: 1 } })).not.toEqual([]);
    const many = Object.fromEntries(
      Array.from({ length: 17 }, (_, at) => [`k${at}`, ISSUE]),
    );
    expect(problems(many)[0]).toMatch(/at most 16 keys/);
  });

  test("an expression that can take too long to match is refused", () => {
    // Only read by the grammar, never compiled here.
    expect(
      keyRegexProblem(opaque("(a+)+$"), { what: "the pattern" }) ?? "",
    ).toMatch(/a group repeated with \+/);
    expect(
      keyRegexProblem("([A-Z]+-\\d+)", { groups: 1, what: "x" }),
    ).toBeNull();
    expect(keyRegexProblem("[(a+)+]", { what: "x" })).toBeNull();
    expect(keyRegexProblem("a".repeat(201), { what: "x" })).toMatch(/1 to 200/);
  });

  test("a source reads as its kind", () => {
    expect(keySourceOf("env:NODRAIL_ISSUE")).toEqual({
      kind: "env",
      name: "NODRAIL_ISSUE",
    });
    expect(keySourceOf("brief:ticket.key")).toEqual({
      kind: "brief",
      field: "ticket.key",
    });
    expect(keySourceOf("branch:x/(\\d+)")).toEqual({
      kind: "branch",
      regex: "x/(\\d+)",
    });
  });
});

describe("extracting a value: the first source in order that yields one", () => {
  const inputs = (
    env: Record<string, string>,
    brief?: Record<string, unknown>,
    branch: string | null = "feat/ENG-3-x",
  ) => ({
    env,
    brief: brief ? (field: string) => brief[field] : undefined,
    branch: () => branch,
  });

  test("source order decides", () => {
    expect(
      extractKey(
        ISSUE,
        inputs({ NODRAIL_ISSUE: " ENG-1 " }, { issue: "ENG-2" }),
      ),
    ).toEqual({ value: "ENG-1", source: "env:NODRAIL_ISSUE" });
    expect(extractKey(ISSUE, inputs({}, { issue: "ENG-2" }))).toEqual({
      value: "ENG-2",
      source: "brief:issue",
    });
    expect(extractKey(ISSUE, inputs({}))).toEqual({
      value: "ENG-3",
      source: "branch:([A-Z][A-Z0-9]+-\\d+)",
    });
    const branchFirst = { from: [...ISSUE.from].reverse() };
    expect(
      extractKey(branchFirst, inputs({ NODRAIL_ISSUE: "ENG-1" })),
    ).toMatchObject({ value: "ENG-3" });
    expect(extractKey(ISSUE, inputs({}, undefined, "main"))).toBeNull();
    expect(extractKey(ISSUE, inputs({}, undefined, null))).toBeNull();
  });

  test("a value that isn't one, or misses the pattern, falls through", () => {
    expect(
      extractKey(ISSUE, inputs({ NODRAIL_ISSUE: "fix the login" })),
    ).toMatchObject({ value: "ENG-3" });
    const patterned = { ...ISSUE, pattern: "ENG-\\d+" };
    expect(
      extractKey(
        patterned,
        inputs({ NODRAIL_ISSUE: "OPS-1" }, { issue: "ENG-9" }),
      ),
    ).toMatchObject({ value: "ENG-9", source: "brief:issue" });
    // The pattern is matched whole, not found inside.
    expect(
      extractKey({ from: ["env:X"], pattern: "\\d+" }, inputs({ X: "ENG-12" })),
    ).toBeNull();
  });

  test("unicode and odd input yield nothing", () => {
    for (const odd of ["ÉNG-1", "ENG 1", "\u0000", "ENG-١٢٣", "a/b"])
      expect(extractKey({ from: ["env:X"] }, inputs({ X: odd }))).toBeNull();
    expect(
      extractKey(
        { from: ["branch:(.*)"] },
        inputs({}, undefined, "feat/ÉNG-1"),
      ),
    ).toBeNull();
    expect(
      extractKey({ from: ["brief:issue"] }, inputs({}, { issue: { a: 1 } })),
    ).toBeNull();
    // A long branch is read only to its 200th character.
    expect(
      extractKey(
        { from: ["branch:x{201}(y)"] },
        inputs({}, undefined, `${"x".repeat(201)}y`),
      ),
    ).toBeNull();
  });

  test("only the kinds asked for are read, and the branch only when reached", () => {
    let reads = 0;
    const counted = {
      env: { NODRAIL_ISSUE: "ENG-1" },
      branch: () => {
        reads += 1;
        return "feat/ENG-3";
      },
    };
    expect(extractKey(ISSUE, counted)).toMatchObject({ value: "ENG-1" });
    expect(reads).toBe(0);
    expect(extractKey(ISSUE, counted, { only: ["branch"] })).toMatchObject({
      value: "ENG-3",
    });
    expect(reads).toBe(1);
  });

  test("a merged PR's branch gives only shared keys, by their branch sources", () => {
    const keys = {
      issue: { ...ISSUE, share: "cloud" as const },
      private: { from: ["branch:feat/([a-z]+)"] },
    };
    expect(keysFromBranch(keys, "feat/ENG-4-x")).toEqual({ issue: "ENG-4" });
    expect(keysFromBranch(keys, "feat/abc", { all: true })).toEqual({
      private: "abc",
    });
    expect(keysFromBranch(undefined, "feat/ENG-4")).toEqual({});
  });
});

describe("pinning a value in the run", () => {
  const pin = (events: RunEvent[], value: string, source: string) =>
    pinKey(events, "issue", { value, source }, AT);

  test("the first value pins; the same one again records nothing", () => {
    const first = pin([], "ENG-1", "branch:([A-Z][A-Z0-9]+-\\d+)")!;
    expect(first).toMatchObject({ type: "run.key", name: "issue" });
    expect(pin([first], "ENG-1", "branch:([A-Z][A-Z0-9]+-\\d+)")).toBeNull();
    expect(pinKey([], "issue", null, AT)).toBeNull();
  });

  test("the first value stands; another is ignored, once or at each dispatch", () => {
    const branch = pin([], "ENG-1", "branch:([A-Z][A-Z0-9]+-\\d+)")!;
    const env = pin([branch], "OPS-1", "env:NODRAIL_ISSUE")!;
    expect(env.ignored).toBe(true);
    expect(pin([branch, env], "OPS-1", "env:NODRAIL_ISSUE")).toBeNull();
    const brief = pin([branch, env], "ENG-2", "brief:issue")!;
    expect(brief.ignored).toBe(true);
    // Each dispatch that names another value says so for its own step.
    expect(pin([branch, env, brief], "ENG-2", "brief:issue")).toEqual(brief);
    expect(pinnedKeys([branch, env, brief])).toEqual({ issue: "ENG-1" });
  });

  test("the ledger takes only valid names and values", () => {
    const parse = (event: object) =>
      runEvent.safeParse({ type: "run.key", at: AT, ...event }).success;
    expect(parse({ name: "issue", value: "ENG-1", source: "env:X" })).toBe(
      true,
    );
    expect(
      parse({ name: "issue", value: "fix the bug", source: "brief:issue" }),
    ).toBe(false);
    expect(parse({ name: "Issue", value: "ENG-1", source: "env:X" })).toBe(
      false,
    );
    expect(
      parse({ name: "issue", value: "x".repeat(129), source: "env:X" }),
    ).toBe(false);
  });

  test("only keys declared share: cloud are reported", () => {
    const pinned = [
      pin([], "ENG-1", "env:NODRAIL_ISSUE")!,
      {
        type: "run.key" as const,
        at: AT,
        name: "team",
        value: "payments",
        source: "env:TEAM",
      },
    ];
    expect(sharedKeys(pinnedKeys(pinned), { issue: ISSUE })).toEqual({});
    expect(
      sharedKeys(pinnedKeys(pinned), {
        issue: { ...ISSUE, share: "cloud" },
        team: { from: ["env:TEAM"], share: "local" },
      }),
    ).toEqual({ issue: "ENG-1" });
    expect(keyAttributes({ issue: "ENG-1", bad: "a b" })).toEqual({
      "nodrail.key.issue": "ENG-1",
    });
    expect(
      keysFromAttributes({
        "nodrail.key.issue": "ENG-1",
        "nodrail.key.Bad": "x",
        "nodrail.run": "r",
      }),
    ).toEqual({ issue: "ENG-1" });
  });
});

const keysYaml = (keys: string) => `- required_engine_version: 4
- contracts:
    shapes:
      work-brief:
        properties:
          issue: { type: string, max: 80, report: true }
          note: { type: string, max: 80, classification: pii, optional: true }
    agents:
      dev: { brief: work-brief }
    keys:
${keys}
- rule: Start agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- rule: Look around
  command: ls
  effect: allow
`;

const ISSUE_YAML = `      issue:
        from: [env:NODRAIL_ISSUE, brief:issue, "branch:([A-Z][A-Z0-9]+-\\\\d+)"]
        share: cloud`;

const RULES = keysYaml(ISSUE_YAML);

describe("compiling keys", () => {
  const compiled = (text: string) =>
    compilePolicies([{ name: "r.yaml", text }]);
  const said = (result: ReturnType<typeof compilePolicies>) =>
    result.ok ? "" : JSON.stringify(result.issues);

  test("the document carries the declared keys", () => {
    const result = compiled(RULES);
    if (!result.ok) throw new Error(said(result));
    expect(result.document).toMatchObject({
      keys: {
        issue: {
          from: [
            "env:NODRAIL_ISSUE",
            "brief:issue",
            "branch:([A-Z][A-Z0-9]+-\\d+)",
          ],
          share: "cloud",
        },
      },
    });
  });

  test("a brief source names a reported, unclassified scalar some brief declares", () => {
    const undeclared = compiled(
      keysYaml(`      ticket:\n        from: [brief:ticket]`),
    );
    expect(undeclared.ok).toBe(false);
    expect(said(undeclared)).toContain(
      "key ticket: brief: ticket is declared by no agent's brief",
    );
    const classified = compiled(
      keysYaml(`      note:\n        from: [brief:note]`),
    );
    expect(classified.ok).toBe(false);
    expect(said(classified)).toContain(
      "must be a reported (report: true), unclassified scalar",
    );
  });

  test("a branch source without one capture group doesn't compile", () => {
    const result = compiled(
      keysYaml(`      issue:\n        from: ["branch:[A-Z]+-\\\\d+"]`),
    );
    expect(result.ok).toBe(false);
    expect(said(result)).toContain("exactly 1 capture group");
  });

  test("a limit per key.<name> names a declared key", () => {
    const limit = (per: string, extra = "") =>
      compiled(`${RULES.replace("version: 4", "version: 6")}
- run_limit: One session per issue
  per: ${per}
  max_active_runs: 1${extra}
`);
    const ok = limit("key.issue", "\n  missing: deny");
    if (!ok.ok) throw new Error(JSON.stringify(ok.issues));
    // Version 5 keeps the keys its limits count by.
    expect(ok.document).toMatchObject({
      version: 5,
      keys: { issue: { share: "cloud" } },
      run_limits: [{ per: "key.issue", missing: "deny" }],
    });
    const unknown = limit("key.ticket");
    expect(unknown.ok).toBe(false);
    expect(said(unknown)).toContain("per: key.ticket names no declared key");
    expect(said(limit("issue"))).toContain("per is key.<name>");
  });
});

function repository(branch: string) {
  const repo = mkdtempSync(join(tmpdir(), "nodrail-keys-"));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: repo });
  git("init", "-q", "-b", branch);
  return repo;
}

describe("through the hook", { timeout: 60_000 }, () => {
  const saved = process.env.NODRAIL_ISSUE;
  afterEach(() => {
    if (saved === undefined) delete process.env.NODRAIL_ISSUE;
    else process.env.NODRAIL_ISSUE = saved;
  });

  function scratch(branch: string, rules = RULES) {
    const repo = repository(branch);
    const file = join(repo, "rules.yaml");
    writeFileSync(file, rules);
    const run = `${basename(repo)}/${branch}`;
    const ledger = join(repo, ".git", "nodrail", "runs");
    const send = (event: object) =>
      cli(
        ["hook", file],
        JSON.stringify({ session_id: "s-1", cwd: repo, ...event }),
      );
    const ls = () =>
      send({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "ls" },
      });
    const dispatch = (issue: string) =>
      send({
        hook_event_name: "PreToolUse",
        tool_name: "Agent",
        tool_input: {
          subagent_type: "dev",
          description: "work",
          prompt: `Fix it.\n\n\`\`\`nodrail-brief\nissue: ${issue}\n\`\`\`\n`,
        },
      });
    const keys = () =>
      readRun(ledger, run).filter((event) => event.type === "run.key");
    return { repo, run, ledger, send, ls, dispatch, keys };
  }

  test("a brief field has no effect unless a key names it", async () => {
    const s = scratch(
      "feat/ENG-1",
      keysYaml(`      team:\n        from: [env:NODRAIL_TEAM]`),
    );
    expect((await s.dispatch("ENG-2")).stderr).toBe("");
    expect(s.keys()).toEqual([]);
  });

  test("the branch pins the run, and each brief that names another value is ignored", async () => {
    const s = scratch("feat/ENG-1-login");
    await s.ls();
    await s.ls();
    const branch = "branch:([A-Z][A-Z0-9]+-\\d+)";
    expect(s.keys()).toMatchObject([
      { name: "issue", value: "ENG-1", source: branch },
    ]);
    const later = await s.dispatch("ENG-3");
    expect(later.stdout).toBe("");
    expect(later.stderr).toContain(
      `this run's key issue is ENG-1 (from ${branch}), so ENG-3 from brief:issue is ignored`,
    );
    await s.dispatch("ENG-3");
    expect(s.keys()).toMatchObject([
      { value: "ENG-1", source: branch },
      { value: "ENG-3", source: "brief:issue", ignored: true },
      { value: "ENG-3", source: "brief:issue", ignored: true },
    ]);
    expect(pinnedKey(readRun(s.ledger, s.run), "issue")?.value).toBe("ENG-1");
    const document = compilePolicies([{ name: "r", text: RULES }]);
    if (!document.ok) throw new Error("rules");
    expect(currentKeys(s.repo, s.run, {}, keysOf(document.document))).toEqual({
      issue: "ENG-1",
    });
    const lines: string[] = [];
    const out = { log: (text: string) => lines.push(text), error: () => {} };
    runsCommand(["show", s.run], out, { NODRAIL_LEDGER: s.ledger });
    expect(lines.join("\n")).toContain(`key issue is ENG-1 (from ${branch})`);
    expect(lines.join("\n")).toContain(
      "key issue ENG-3 from brief:issue ignored: the run has another",
    );
    lines.length = 0;
    runsCommand(["list"], out, { NODRAIL_LEDGER: s.ledger });
    expect(lines.join("\n")).toContain(`${s.run}  issue ENG-1, 0 steps`);
  });

  test("an environment source listed first wins over the brief and the branch", async () => {
    process.env.NODRAIL_ISSUE = "OPS-4";
    const s = scratch("feat/ENG-1-login");
    await s.dispatch("ENG-2");
    // The brief names another: never the value, and its step counts for none.
    expect(s.keys()).toMatchObject([
      { value: "OPS-4", source: "env:NODRAIL_ISSUE" },
      { value: "ENG-2", source: "brief:issue", ignored: true },
    ]);
    expect(s.keys()).toHaveLength(2);
  });

  test("an environment value that changes once pinned is ignored, with a warning once", async () => {
    process.env.NODRAIL_ISSUE = "OPS-4";
    const s = scratch("feat/ENG-1-login");
    expect((await s.ls()).stderr).toBe("");
    process.env.NODRAIL_ISSUE = "OPS-5";
    const changed = await s.ls();
    expect(changed.stdout).toBe("");
    expect(changed.stderr).toContain(
      "this run's key issue is OPS-4 (from env:NODRAIL_ISSUE), so OPS-5 from env:NODRAIL_ISSUE is ignored",
    );
    expect((await s.ls()).stderr).toBe("");
    process.env.NODRAIL_ISSUE = "OPS-4";
    expect((await s.ls()).stderr).toBe("");
    expect(s.keys()).toMatchObject([
      { value: "OPS-4", source: "env:NODRAIL_ISSUE" },
      { value: "OPS-5", source: "env:NODRAIL_ISSUE", ignored: true },
    ]);
    expect(s.keys()).toHaveLength(2);
    expect(pinnedKey(readRun(s.ledger, s.run), "issue")?.value).toBe("OPS-4");
    const document = compilePolicies([{ name: "r", text: RULES }]);
    if (!document.ok) throw new Error("rules");
    expect(
      currentKeys(
        s.repo,
        s.run,
        { NODRAIL_ISSUE: "OPS-5" },
        keysOf(document.document),
      ),
    ).toEqual({ issue: "OPS-4" });
  });

  test("a later environment source that differs from a brief's pin is ignored", () => {
    const keys = {
      issue: { from: ["brief:issue", "env:NODRAIL_ISSUE"] },
    } as unknown as Record<string, KeyDeclaration>;
    const directory = mkdtempSync(join(tmpdir(), "nodrail-keys-ledger-"));
    const pin = {
      type: "run.key" as const,
      at: "2026-12-01T10:00:00.000Z",
      name: "issue",
      value: "ENG-2",
      source: "brief:issue",
    };
    const place = {
      directory,
      run: "r",
      cwd: directory,
      env: { NODRAIL_ISSUE: "ENG-9" },
    };
    const document = {
      version: 3 as const,
      rules: [],
      gates: [],
      budgets: [],
      receipts: {},
      keys,
    };
    const now = new Date("2026-12-01T10:01:00Z");
    const done = keysBeforeCall(place, [pin], { document, now });
    expect(done.events.at(-1)).toMatchObject({
      value: "ENG-9",
      source: "env:NODRAIL_ISSUE",
      ignored: true,
    });
    expect(done.notes).toContain("so ENG-9 from env:NODRAIL_ISSUE is ignored");
  });

  test("an environment value that isn't one is ignored, with a warning once per run", async () => {
    process.env.NODRAIL_ISSUE = "fix the login bug";
    const s = scratch("feat/ENG-1-login");
    const answer = await s.ls();
    expect(answer.stdout).toBe("");
    expect(answer.stderr).toContain(
      "NODRAIL_ISSUE isn't a value for key issue",
    );
    expect((await s.ls()).stderr).not.toContain("isn't a value");
    expect(s.keys()).toMatchObject([{ value: "ENG-1" }]);
  });

  test("a branch that gives no value is read once per run", async () => {
    const s = scratch("feat/no-issue");
    await s.ls();
    expect(existsSync(`${runFile(s.ledger, s.run)}.no-branch-issue`)).toBe(
      true,
    );
    await s.ls();
    expect(s.keys()).toEqual([]);
    process.env.NODRAIL_ISSUE = "OPS-1";
    await s.ls();
    expect(s.keys()).toMatchObject([
      { value: "OPS-1", source: "env:NODRAIL_ISSUE" },
    ]);
  });

  test("a brief value that isn't one is ignored, with a warning", async () => {
    const s = scratch("feat/no-issue");
    const answer = await s.dispatch("fix the login bug");
    expect(answer.stdout).toBe("");
    expect(answer.stderr).toContain(
      "the brief's value for key issue isn't one it can have",
    );
    expect(s.keys()).toEqual([]);
  });
});

describe("what leaves the machine", { timeout: 60_000 }, () => {
  test("run events carry only keys declared share: cloud", () => {
    const repo = repository("feat/ENG-5-x");
    const told = (keys: string, session: string) => {
      const compiled = compilePolicies([
        { name: "rules.yaml", text: keysYaml(keys) },
      ]);
      if (!compiled.ok)
        throw new Error(
          JSON.stringify((compiled as { issues?: unknown }).issues),
        );
      const reported: unknown[] = [];
      runHook(
        JSON.stringify({
          session_id: session,
          cwd: repo,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "ls" },
          tool_use_id: `t-${session}`,
        }),
        {
          document: compiled.document,
          now: new Date(),
          unmatched: "deny",
          report: (_run, _event, _step, keys) => reported.push(keys),
        },
        { NODRAIL_RUN: `run-${session}` },
      );
      return reported;
    };
    expect(told(ISSUE_YAML, "a")).toEqual([{ issue: "ENG-5" }]);
    expect(
      told(ISSUE_YAML.replace("share: cloud", "share: local"), "b"),
    ).toEqual([{}]);
    expect(told(ISSUE_YAML.replace("\n        share: cloud", ""), "c")).toEqual(
      [{}],
    );
    expect(reportedKeys([], undefined)).toEqual({});
  });

  test("spans carry nodrail.key.<name> for what they are handed", () => {
    const dir = mkdtempSync(join(tmpdir(), "nodrail-keys-report-"));
    const telemetry = join(dir, "telemetry.json");
    writeFileSync(
      telemetry,
      JSON.stringify({
        project: "p",
        traces: {
          endpoint: "http://127.0.0.1:9/v1/traces",
          protocol: "otlp-http/json",
          headers: {},
        },
      }),
    );
    const steps: unknown[] = [];
    const { report } = reporterOf(
      {
        values: { telemetry },
        document: { version: 1, rules: [] },
        now: new Date(),
        paths: [],
      },
      {
        readStdin: async () => "",
        write: () => {},
        writeError: () => {},
        home: dir,
      },
      {
        destination: null as never,
        observe: () => {},
        outcome: () => {},
        step: (_run, _event, _details, keys) => steps.push(keys),
        remember: () => () => {},
        cancel: () => {},
      },
      { settings: null },
    );
    const event = {
      type: "step.started" as const,
      step: "s",
      agent: "qa",
      at: new Date().toISOString(),
    };
    report!("r", event, undefined, {});
    report!("r", event, undefined, { issue: "ENG-6" });
    const spans = readFileSync(
      join(spoolFolder(dir, telemetry), "spool.jsonl"),
      "utf8",
    )
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          (JSON.parse(line) as { attributes: Record<string, string> })
            .attributes["nodrail.key.issue"],
      );
    expect(spans).toEqual([undefined, "ENG-6"]);
    expect(steps).toEqual([{}, { issue: "ENG-6" }]);
  });
});

describe("what a run remembers of its branch", () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const document = (keys: Record<string, KeyDeclaration>) => ({
    version: 3 as const,
    rules: [],
    gates: [],
    budgets: [],
    receipts: {},
    keys,
  });
  function place(branch: string | null) {
    const repo = repository(branch ?? "main");
    if (branch === null) {
      const git = (...args: string[]) => spawnSync("git", args, { cwd: repo });
      git(
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "x",
      );
      git("checkout", "-q", "--detach");
    }
    const directory = mkdtempSync(join(tmpdir(), "nodrail-keys-ledger-"));
    return { directory, run: "r", cwd: repo, env: {} };
  }
  const mark = (p: { directory: string; run: string }) =>
    `${runFile(p.directory, p.run)}.no-branch-issue`;
  const started = (p: { directory: string; run: string }) =>
    writeFileSync(runFile(p.directory, p.run), "");
  const keys = { issue: ISSUE };

  test("no branch at all (a detached HEAD) marks nothing: a branch may give one later", () => {
    const p = place(null);
    expect(
      keysBeforeCall(p, [], { document: document(keys), now }).events,
    ).toEqual([]);
    expect(existsSync(mark(p))).toBe(false);
  });

  test("a branch that gives none is marked with its expressions; others read it again", () => {
    const p = place("feat/gh-12-x");
    expect(
      keysBeforeCall(p, [], { document: document(keys), now }).events,
    ).toEqual([]);
    expect(existsSync(mark(p))).toBe(true);
    started(p);
    expect(
      currentKeys(p.cwd, p.run, { NODRAIL_LEDGER: p.directory }, keys),
    ).toEqual({});
    const changed = { issue: { from: ["branch:(gh-\\d+)"] } };
    const read = keysBeforeCall(p, [], { document: document(changed), now });
    expect(read.events).toMatchObject([
      { name: "issue", value: "gh-12", source: "branch:(gh-\\d+)" },
    ]);
  });

  test("a mark doesn't outlive its run's file", () => {
    const p = place("feat/no-issue");
    keysBeforeCall(p, [], { document: document(keys), now });
    started(p);
    expect(existsSync(mark(p))).toBe(true);
    rmSync(runFile(p.directory, p.run));
    expect(
      currentKeys(p.cwd, p.run, { NODRAIL_LEDGER: p.directory }, keys),
    ).toEqual({});
    expect(existsSync(mark(p))).toBe(false);
  });

  test("marks are named by the key, never by a value", () => {
    const p = {
      ...place("feat/no-issue"),
      env: { NODRAIL_ISSUE: "../../etc" },
    };
    const notes = keysBeforeCall(p, [], {
      document: document(keys),
      now,
    }).notes;
    expect(notes).toContain("NODRAIL_ISSUE isn't a value for key issue");
    expect(existsSync(`${runFile(p.directory, p.run)}.bad-env-issue`)).toBe(
      true,
    );
  });

  test("a document without keys records nothing", () => {
    const p = { ...place("feat/ENG-1"), env: { NODRAIL_ISSUE: "ENG-1" } };
    expect(
      keysBeforeCall(p, [], { document: document({}), now }).events,
    ).toEqual([]);
  });
});

test("a key declaration is a strict object", () => {
  expect(keyDeclaration.safeParse({ from: ["env:X"] }).success).toBe(true);
});
