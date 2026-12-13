import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  globMatches,
  locksFor,
  pathLockReason,
  runLimit,
  runLimitReason,
} from "../src/coordination-rules.ts";
import {
  repositoryDigest,
  sendTouches,
  touchedPaths,
  touchPlan,
} from "../src/hook-touches.ts";
import {
  isAccountable,
  limitsOf,
  pathLocksOf,
  policyDocument,
  runLimitsOf,
  type PolicyDocument,
} from "../src/policies.ts";
import { renderPolicies } from "../src/render.ts";
import { compilePolicies } from "../src/yaml.ts";
import { compileProblems } from "./support/compiled.ts";

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const issues = compileProblems;

/** A declared key a limit can count by. */
const KEYS = `- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }
`;

const RULE = `- rule: Edit
  tool: files
  operation: file.edit
  resource: { kind: file, match: any }
  effect: allow
`;
const LEVEL = "- required_engine_version: 6\n";

/** A brief with one field of each kind a limit per brief field may or may not read. */
const briefs = (shapes = "", agents = "") => `- contracts:
    shapes:
      work-brief:
        properties:
          customer_ref: { type: string, max: 80, report: true }
          migration: { type: string, max: 80, report: true, optional: true }
          notes: { type: string, max: 80, optional: true }
          owner_email: { type: string, max: 80, classification: pii, optional: true }
          tags: { type: list, of: { type: string, max: 20 }, max: 5, report: true, optional: true }
          ticket:
            type: object
            report: true
            optional: true
            properties:
              id: { type: string, max: 20 }
${shapes}    agents:
      worker: { brief: work-brief }
${agents}`;
const BRIEFS = briefs();

/** A path lock on every file. */
const LOCKED = `${LEVEL}- path_lock: P\n  id: p\n  exclusive_paths: ["**"]\n`;

/** What a connected hook would tell about a Write of a.ts under a policy. */
function writePlan(policy: string, event: Record<string, unknown>) {
  const document = compile(policy);
  if (!document.ok) throw new Error("expected a document");
  return touchPlan(
    JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: "a.ts" },
      ...event,
    }),
    { document: document.document, connected: true },
  );
}

describe("run limits and path locks in rule files", () => {
  test("compile to document version 5, and nothing else changes for files without them", () => {
    const result = compile(`${LEVEL}${RULE}- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: project
- run_limit: Environment-wide
  max_active_runs: 5
  across: environment
- path_lock: Migrations one run at a time
  id: migrations
  title: Migrations
  exclusive_paths: ["apps/web/src/server/db/migrations/**"]
- path_lock: Off
  enabled: false
  exclusive_paths: ["x/**"]
`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { document } = result;
    expect(document.version).toBe(5);
    expect(runLimitsOf(document)).toEqual([
      { id: "two-runs", name: "Two runs at a time", max: 2, across: "project" },
      {
        id: "environment-wide",
        name: "Environment-wide",
        max: 5,
        across: "environment",
      },
    ]);
    expect(pathLocksOf(document)).toEqual([
      {
        id: "migrations",
        name: "Migrations",
        globs: ["apps/web/src/server/db/migrations/**"],
      },
    ]);
    expect(isAccountable(document)).toBe(true);
    expect(limitsOf(document)).toEqual([]);
    expect(policyDocument.safeParse(document).success).toBe(true);

    const plain = compile(`${LEVEL}${RULE}`);
    expect(plain.ok && plain.document).toMatchObject({ version: 1 });
    if (plain.ok) {
      expect(runLimitsOf(plain.document)).toEqual([]);
      expect(pathLocksOf(plain.document)).toEqual([]);
    }
  });

  test("a run limit defaults to the project", () => {
    const result = compile(`${LEVEL}- run_limit: One\n  max_active_runs: 1\n`);
    expect(result.ok && runLimitsOf(result.document)).toEqual([
      { id: "one", name: "One", max: 1, across: "project" },
    ]);
  });

  test("a run limit per key keeps mode: warn and missing: deny; their defaults are left out", () => {
    const result = compile(`${LEVEL}${KEYS}- run_limit: Solo
  max_active_runs: 1
  per: key.issue
  mode: warn
  missing: deny
- run_limit: Deny by default
  max_active_runs: 2
  per: key.issue
  mode: deny
  missing: skip
  count: sessions
- run_limit: Watched
  max_active_runs: 9
  across: environment
  mode: warn
`);
    expect(result.ok && runLimitsOf(result.document)).toEqual([
      {
        id: "solo",
        name: "Solo",
        max: 1,
        across: "project",
        per: "key.issue",
        missing: "deny",
        mode: "warn",
      },
      {
        id: "deny-by-default",
        name: "Deny by default",
        max: 2,
        across: "project",
        per: "key.issue",
      },
      {
        id: "watched",
        name: "Watched",
        max: 9,
        across: "environment",
        mode: "warn",
      },
    ]);
    if (result.ok)
      expect(policyDocument.safeParse(result.document).success).toBe(true);
  });

  test("a declared brief field partitions a project or environment limit", () => {
    const result =
      compile(`${LEVEL}${BRIEFS}- run_limit: One active task per customer
  max_active_runs: 1
  across: project
  per: brief.customer_ref
  missing: deny
- run_limit: One migration per repository
  max_active_runs: 1
  across: environment
  per: brief.migration
  missing: skip
`);
    expect(result.ok && runLimitsOf(result.document)).toEqual([
      {
        id: "one-active-task-per-customer",
        name: "One active task per customer",
        max: 1,
        across: "project",
        per: "brief.customer_ref",
        missing: "deny",
      },
      {
        id: "one-migration-per-repository",
        name: "One migration per repository",
        max: 1,
        across: "environment",
        per: "brief.migration",
      },
    ]);
  });

  test.each([
    [
      "a typo",
      "customer_rf",
      "per brief field customer_rf is declared by no agent's brief",
    ],
    [
      "a field only another kind of contract declares",
      "verdict",
      "per brief field verdict is declared by no agent's brief",
    ],
    [
      "an unreported field",
      "notes",
      "per brief field notes must be a reported (report: true), unclassified scalar, and worker's brief declares it otherwise.",
    ],
    [
      "a classified field",
      "owner_email",
      "per brief field owner_email must be a reported (report: true), unclassified scalar, and worker's brief declares it otherwise.",
    ],
    [
      "an object",
      "ticket",
      "per brief field ticket must be a reported (report: true), unclassified scalar",
    ],
    [
      "a list",
      "tags",
      "per brief field tags must be a reported (report: true), unclassified scalar",
    ],
  ])("a limit per brief field on %s doesn't compile", (_, field, message) => {
    const text = `${LEVEL}${BRIEFS}- run_limit: Grouped
  max_active_runs: 1
  per: brief.${field}
  missing: deny
`;
    expect(issues(text).join("\n")).toContain(message);
  });

  test("a limit per brief field needs a declared brief, and every brief that declares its field to report it", () => {
    expect(
      issues(`${LEVEL}- run_limit: Grouped
  max_active_runs: 1
  per: brief.customer_ref
  missing: deny
`).join("\n"),
    ).toContain("per brief field customer_ref is declared by no agent's brief");
    // Declared unreported by a second brief: an error, though the first reports it.
    expect(
      issues(`${LEVEL}${briefs(
        `      private-brief:
        properties:
          customer_ref: { type: string, max: 80 }
`,
        "      reviewer: { brief: private-brief }\n",
      )}- run_limit: Grouped
  max_active_runs: 1
  per: brief.customer_ref
  missing: deny
`).join("\n"),
    ).toContain("reviewer's brief declares it otherwise");
    // A nested reported scalar is a field to group by; a brief without it is left to `missing`.
    expect(
      issues(`${LEVEL}${briefs(
        `      other-brief:
        properties:
          summary: { type: string, max: 80 }
`,
        "      reviewer: { brief: other-brief }\n",
      )}- run_limit: Grouped
  max_active_runs: 1
  per: brief.ticket.id
  missing: skip
`),
    ).toEqual([]);
  });

  test.each([
    ["unreported", "{ type: string, max: 80 }"],
    ["classified", "{ type: string, max: 80, classification: pii }"],
  ])(
    "another agent's %s field of the same name is its own under missing: skip, and an error under deny",
    (_, declared) => {
      const policy = (missing: string) => `${LEVEL}${briefs(
        `      private-brief:
        properties:
          customer_ref: ${declared}
`,
        "      reviewer: { brief: private-brief }\n",
      )}- run_limit: Grouped
  max_active_runs: 1
  per: brief.customer_ref
  missing: ${missing}
`;
      expect(issues(policy("skip"))).toEqual([]);
      expect(issues(policy("deny")).join("\n")).toContain(
        "reviewer's brief declares it otherwise",
      );
      // Under skip, a field no brief can count is still declared by none.
      expect(
        issues(
          policy("skip").replace(
            "customer_ref: { type: string, max: 80, report: true }",
            `customer_ref: ${declared}`,
          ),
        ).join("\n"),
      ).toContain(
        "per brief field customer_ref is declared by no agent's brief",
      );
    },
  );

  test("a document's run limit asks for a value only with per, and counts dispatches per brief field", () => {
    const limit = { id: "a", name: "A", max: 1, across: "project" } as const;
    const ok = (extra: object) =>
      runLimit.safeParse({ ...limit, ...extra }).success;
    expect(ok({ per: "key.issue", missing: "deny" })).toBe(true);
    expect(ok({ missing: "deny" })).toBe(false);
    expect(ok({ per: "issue" })).toBe(false);
    expect(ok({ per: "brief.ticket.id", count: "dispatches" })).toBe(true);
    expect(ok({ per: "brief.ticket", count: "sessions" })).toBe(false);
    expect(ok({ per: "key.issue", count: "dispatches" })).toBe(true);
    expect(ok({ per: "key.issue", mode: "deny" })).toBe(false);
    expect(ok({ across: "key.issue" })).toBe(false);
  });

  test.each([
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  missing: deny\n`,
      'Run limit "R": missing is for a limit with per, which names what has a value.',
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  across: issue\n`,
      "across",
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  across: key.issue\n`,
      "across",
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  per: key.issue\n`,
      'Run limit "R": per: key.issue names no declared key',
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  per: issue\n`,
      "per is key.<name>, a declared key, or brief.<field>",
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  across: repo\n`,
      "across",
    ],
    [`${LEVEL}- run_limit: R\n  max_active_runs: 1\n  mode: block\n`, "mode"],
    [
      `${LEVEL}${BRIEFS}- run_limit: R\n  max_active_runs: 1\n  per: brief.customer_ref\n  count: sessions\n`,
      "a limit per brief field counts dispatches",
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  per: brief.issue\n  missing: ignore\n`,
      "missing",
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 1\n  group_by: { brief: issue, missing: deny }\n`,
      "group_by",
    ],
    [
      `${LEVEL}${KEYS}- run_limit: R\n  max_active_runs: 1\n  per: key.issue\n  require_key: true\n`,
      "require_key",
    ],
  ])("refuses %j", (text, message) => {
    expect(issues(text).join("\n")).toContain(message);
  });

  test.each([
    [
      "- run_limit: R\n  max_active_runs: 2\n",
      'Run limit "R" needs required_engine_version: 6 in this file, so older engines refuse it.',
    ],
    [`${LEVEL}- run_limit: R\n`, 'Run limit "R": needs max_active_runs.'],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 0\n`,
      'Run limit "R": max_active_runs is a whole number from 1 to 1000.',
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 2.5\n`,
      'Run limit "R": max_active_runs is a whole number from 1 to 1000.',
    ],
    [
      `${LEVEL}- run_limit: R\n  id: Bad Id\n  max_active_runs: 2\n`,
      'Run limit "R": its id is lowercase letters, digits, _ and -.',
    ],
    [
      `${LEVEL}- path_lock: P\n`,
      'Path lock "P": needs exclusive_paths, a list of globs.',
    ],
    [
      `${LEVEL}- path_lock: P\n  exclusive_paths: ["../outside/**"]\n`,
      'Path lock "P": each glob is repository-relative, such as apps/web/src/server/db/migrations/**, with no leading /, no \\ and no . or .. folder.',
    ],
    [
      `${LEVEL}- path_lock: P\n  exclusive_paths: ["/etc/**"]\n`,
      'Path lock "P": each glob is repository-relative, such as apps/web/src/server/db/migrations/**, with no leading /, no \\ and no . or .. folder.',
    ],
    [
      `${LEVEL}- path_lock: P\n  id: Bad Id\n  exclusive_paths: ["a/**"]\n`,
      'Path lock "P": its id is lowercase letters, digits, _ and -.',
    ],
    [
      `${LEVEL}- path_lock: P\n  exclusive_paths: [${Array.from({ length: 21 }, (_, i) => `"a${i}"`).join(", ")}]\n`,
      'Path lock "P": exclusive_paths has 20 globs at most.',
    ],
    [
      `${LEVEL}${RULE}- run_limit: R\n  id: edit\n  max_active_runs: 2\n`,
      'Run limit "R": id edit is already used by a rule, gate, budget, run limit or path lock.',
    ],
    [
      `${LEVEL}- run_limit: R\n  id: same\n  max_active_runs: 2\n- path_lock: P\n  id: same\n  exclusive_paths: ["a/**"]\n`,
      'Path lock "P": id same is already used by a rule, gate, budget, run limit or path lock.',
    ],
    [
      `${LEVEL}- run_limit: R\n  max_active_runs: 2\n- run_limit: R\n  max_active_runs: 3\n`,
      'run_limit "R" is already defined at rules.yaml:2. Use override to change it.',
    ],
  ])("refuses %j", (text, message) => {
    expect(issues(text)).toContain(message);
  });

  test("a later file overrides a run limit's maximum", () => {
    const result = compilePolicies([
      {
        name: "a.yaml",
        text: `${LEVEL}- run_limit: R\n  max_active_runs: 2\n`,
      },
      {
        name: "b.yaml",
        text: `${LEVEL}- run_limit: R\n  max_active_runs: 4\n  override: { max_active_runs: replace }\n`,
      },
    ]);
    expect(result.ok && runLimitsOf(result.document)[0]?.max).toBe(4);
  });

  test("version 5 refuses a duplicate id and keeps version 4's checks", () => {
    const base = {
      version: 5,
      rules: [],
      gates: [],
      budgets: [],
      limits: [],
      receipts: {},
      evidence: {},
      guards: [],
      run_limits: [{ id: "a", name: "A", max: 1, across: "project" }],
      path_locks: [{ id: "a", name: "B", globs: ["x/**"] }],
    };
    expect(policyDocument.safeParse(base).success).toBe(false);
    expect(
      policyDocument.safeParse({
        ...base,
        path_locks: [{ id: "b", name: "B", globs: ["x/**"] }],
      }).success,
    ).toBe(true);
    expect(
      policyDocument.safeParse({ ...base, path_locks: [], extra: [] }).success,
    ).toBe(false);
  });

  test("a version 5 policy is not rendered back to rule files", () => {
    const result = compile(`${LEVEL}- run_limit: R\n  max_active_runs: 2\n`);
    if (!result.ok) throw new Error("expected a document");
    expect(() => renderPolicies(result.document)).toThrow(/version 5/);
  });
});

describe("matching path globs", () => {
  test.each([
    ["db/migrations/**", "db/migrations/1.sql", true],
    ["db/migrations/**", "db/migrations/a/b/1.sql", true],
    ["db/migrations/**", "db/other/1.sql", false],
    ["db/*.sql", "db/1.sql", true],
    ["db/*.sql", "db/a/1.sql", false],
    ["**/schema.prisma", "apps/api/schema.prisma", true],
    ["src/{a,b}/*.ts", "src/b/x.ts", true],
    ["src/{a,b}/*.ts", "src/c/x.ts", false],
    ["Docs/*", "docs/x", false],
    ["file-?.md", "file-1.md", true],
    ["x/**", "", false],
  ])("%s against %s", (glob, path, expected) => {
    expect(globMatches(glob, path)).toBe(expected);
  });

  test("locks are found by any of their globs", () => {
    const locks = [
      { id: "db", name: "DB", globs: ["db/**", "schema/*.sql"] },
      { id: "web", name: "Web", globs: ["web/**"] },
    ];
    expect(locksFor(locks, ["schema/a.sql", "README.md"])).toEqual([locks[0]]);
    expect(locksFor(locks, ["README.md"])).toEqual([]);
  });

  test("reasons name the limit or the holding run", () => {
    expect(
      runLimitReason({ id: "r", max: 1, active: 1, across: "environment" }),
    ).toContain("1 of 1 runs are active in environment");
    expect(
      runLimitReason({
        id: "r",
        max: 2,
        active: 3,
        across: "project",
        mode: "warn",
      }),
    ).toBe(
      "Nodrail: warning: run limit r: 3 of 2 runs are active in project. This call goes ahead: the limit only warns.",
    );
    // A holder with no name to show: its page, or its label in the console.
    const digest = "0123456789abcdef0123456789abcdef";
    const held = (holder: object) =>
      runLimitReason({
        id: "heavy",
        max: 1,
        active: 1,
        across: "project",
        count: "calls",
        connected: true,
        holder: {
          run: digest,
          idle_seconds: 5,
          expires_in_seconds: 60,
          ...holder,
        },
      });
    const url = "https://nodrail.example/app/acme/dev/activity/runs/1";
    expect(held({ url })).toContain(
      `the oldest is the run at ${url}, last active`,
    );
    expect(held({ url })).not.toContain(digest);
    expect(held({})).toContain("the oldest is run 0123456789ab's, last active");
    // Per a value: the oldest holder, its age and its lease; or none known.
    expect(
      runLimitReason({
        id: "solo",
        max: 2,
        active: 2,
        across: "project",
        per: "key.issue",
        value: "ENG-1",
        holder: { run: null, idle_seconds: 30, expires_in_seconds: 0 },
      }),
    ).toBe(
      "Nodrail: run limit solo: 2 of 2 live sessions with key.issue ENG-1 are active in project; the oldest is another run's, last active less than a minute ago. Stop that run or end its session; else its lease runs out 1 min from now if it stays quiet. Then retry.",
    );
    expect(
      runLimitReason({
        id: "one",
        max: 1,
        active: 1,
        across: "project",
        per: "brief.customer",
        value: "acme",
        holder: {
          run: "feat/a",
          session: "0123456789ab",
          idle_seconds: 90,
          expires_in_seconds: 500,
        },
      }),
    ).toBe(
      "Nodrail: run limit one: 1 of 1 subagent dispatches with brief.customer acme are active in project; the oldest is run feat/a's, last active 2 min ago. It is given back when that dispatch finishes or its session stops or ends; else its lease runs out 9 min from now if it stays quiet. If that session has ended, `nodrail leases release 0123456789ab --confirm-ended` frees it now. Then retry.",
    );
    expect(
      runLimitReason({
        id: "solo",
        max: 1,
        active: 0,
        across: "project",
        per: "key.issue",
        missing_value: true,
      }),
    ).toBe(
      "Nodrail: run limit solo counts live sessions per key.issue, and this call has no value for it. Give it one from a source key issue declares (see keys: in nodrail.yaml).",
    );
    expect(pathLockReason({ id: "db", holder: null })).toContain(
      "held by another active run",
    );
  });
});

describe("the paths a call changes", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });
  const repository = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "nodrail-touch-")));
    roots.push(root);
    spawnSync("git", ["init", "-q"], { cwd: root });
    return root;
  };

  test("are repository-relative, for every file-changing tool, and outside paths are left out", () => {
    const root = repository();
    mkdirSync(join(root, "src"));
    const event = (tool_name: string, tool_input: object) => ({
      tool_name,
      tool_input,
      cwd: join(root, "src"),
    });
    expect(touchedPaths(event("Write", { file_path: "a.ts" }))).toEqual([
      "src/a.ts",
    ]);
    expect(
      touchedPaths(event("MultiEdit", { file_path: join(root, "b.ts") })),
    ).toEqual(["b.ts"]);
    expect(
      touchedPaths(event("NotebookEdit", { notebook_path: "../n.ipynb" })),
    ).toEqual(["n.ipynb"]);
    expect(
      touchedPaths(
        event("apply_patch", {
          command:
            "*** Begin Patch\n*** Add File: x.ts\n+a\n*** Update File: ../y.ts\n*** Move to: ../z.ts\n*** Delete File: /etc/passwd\n*** End Patch",
        }),
      ),
    ).toEqual(["src/x.ts", "y.ts", "z.ts"]);
    expect(touchedPaths(event("Edit", { file_path: "/etc/hosts" }))).toEqual(
      [],
    );
    expect(touchedPaths(event("Edit", {}))).toEqual([]);
    expect(touchedPaths(event("apply_patch", {}))).toEqual([]);
    expect(touchedPaths(event("Read", { file_path: "a.ts" }))).toBeNull();
    expect(touchedPaths({ tool_name: "Edit" })).toBeNull();
    expect(
      touchedPaths({ tool_name: "Edit", tool_input: { file_path: "a.ts" } }),
    ).toEqual([]);
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "nodrail-none-")));
    roots.push(outside);
    expect(
      touchedPaths({
        tool_name: "Edit",
        tool_input: { file_path: "a.ts" },
        cwd: outside,
      }),
    ).toEqual([]);
  });

  test("only file changes in PreToolUse are coordinated", () => {
    const document = compile(
      `${LEVEL}- path_lock: P\n  exclusive_paths: ["**"]\n`,
    );
    if (!document.ok) throw new Error("expected a document");
    const stdin = (fields: object) => JSON.stringify(fields);
    const input = { document: document.document, connected: false };
    expect(touchPlan(stdin({ hook_event_name: "PostToolUse" }), input)).toBe(
      null,
    );
    expect(touchPlan("{", input)).toBe(null);
    const plain: PolicyDocument = { version: 1, rules: [] };
    expect(
      touchPlan(stdin({ hook_event_name: "PreToolUse", tool_name: "Edit" }), {
        ...input,
        document: plain,
      }),
    ).toBe(null);
  });

  test("a change names its repository by digest: every clone and worktree of a remote agree", () => {
    const one = repository();
    const two = repository();
    // Without a remote, each repository is its own.
    expect(repositoryDigest(one, one)).not.toBe(repositoryDigest(two, two));
    for (const root of [one, two])
      spawnSync(
        "git",
        ["remote", "add", "origin", "git@github.com:acme/app.git"],
        { cwd: root },
      );
    expect(repositoryDigest(one, one)).toBe(repositoryDigest(two, two));
    expect(repositoryDigest(one, one)).toBe(
      createHash("sha256").update("remote:github.com/acme/app").digest("hex"),
    );
    const plan = writePlan(
      `${LEVEL}- rule: R\n  tool: files\n  operation: file.write\n  resource: { kind: file, match: any }\n  effect: allow\n`,
      { cwd: one },
    );
    expect(plan).toMatchObject({
      repository: repositoryDigest(one, one),
      paths: [createHash("sha256").update("a.ts").digest("hex")],
      locks: [],
    });
    // The digest names no remote and no folder.
    const { event: _, ...told } = plan as Record<string, unknown>;
    expect(JSON.stringify(told)).not.toMatch(/acme|github|nodrail-touch/);
  });

  test("without a session or a run, a lock can't be asked for, so the change is denied", async () => {
    const root = repository();
    const document = compile(
      `${LEVEL}- path_lock: P\n  id: p\n  exclusive_paths: ["**"]\n`,
    );
    if (!document.ok) throw new Error("expected a document");
    const send = vi.fn();
    const plan = touchPlan(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: { file_path: "a.ts" },
        cwd: root,
      }),
      { document: document.document, connected: true },
    );
    const answer = await sendTouches(plan!, {
      target: {
        url: "http://127.0.0.1:9",
        token: "t",
        workspaceRevision: "a".repeat(64),
        fetch: send,
      },
      env: {},
    });
    expect(answer.refusal).toContain("could not confirm this run's path locks");
    expect(send).not.toHaveBeenCalled();
  });

  test("an answer that leaves out a lock asked for denies", async () => {
    const root = repository();
    const plan = writePlan(LOCKED, { cwd: root, session_id: "s" });
    const answer = await sendTouches(plan!, {
      target: {
        url: "http://127.0.0.1:9",
        token: "t",
        workspaceRevision: "a".repeat(64),
        fetch: async () => Response.json({ locks: [] }),
      },
      env: { NODRAIL_RUN: "r" },
    });
    expect(answer.refusal).toContain("could not confirm");
  });
});
