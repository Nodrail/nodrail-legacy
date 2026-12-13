// Which stores and which run a governed call is counted in. The host's event
// says the folder the call runs in, and on some hosts the agent picks that
// folder for each call: it may say where a relative path is, never which
// project's stops, limits, budgets and gates hold. Every call here is a real
// hook process, installed in a project as `nodrail apply` installs it.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { accessChecks } from "../src/hook-access.ts";
import type { HookConnection } from "../src/hook-connection.ts";
import { hookProject } from "../src/hook-command.ts";
import { touchPlans } from "../src/hook-touches.ts";
import {
  callFolder,
  callRun,
  nodrailDirectory,
  placeCall,
} from "../src/run-key.ts";
import { listLeases } from "../src/lease-list.ts";
import { evidenceOf } from "../src/document-kinds.ts";
import { compilePolicies } from "../src/yaml.ts";
import { EVIDENCE_RUN_PRODUCER, recordEvidence } from "../src/evidence.ts";
import { ledgerDirectory, readRun, record } from "../src/ledger.ts";
import { workRevision } from "../src/revision.ts";
import { stopInLedger } from "../src/run-stop.ts";
import { self } from "./run-cli.ts";

const ALLOW = `- required_engine_version: 6
- rule: Anything in the shell
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
`;
const BUDGET = `${ALLOW}- budget: Calls
  id: calls
  per: run
  tool_calls: 2
  otherwise: deny
`;
const ONE_SESSION = `${ALLOW}- run_limit: One session
  id: one
  max_active_runs: 1
  count: sessions
  across: project
`;
const GATED = `${ALLOW}- gate: QA before a push
  id: qa
  command: { prefix: git push }
  requires:
    - { agent: qa, verdict: pass }
  otherwise: deny
`;

const QUERIED = `${ALLOW.replace("version: 6", "version: 10")}- queries:
    passed: { agent: qa, where: { verdict: pass }, since: 7d }
- gate: QA lately
  id: lately
  command: { prefix: git push }
  requires:
    - { query: passed, where: { count: { min: 1 } } }
  otherwise: deny
`;

const TESTED = `${ALLOW}- contracts:
    shapes:
      ci: { properties: { status: { values: [passed, failed], report: true } } }
    evidence:
      tests: { shape: ci, producers: [{ class: runtime-observed }], subject: revision }
- gate: Tested
  id: tested
  command: { prefix: git push }
  requires:
    - { evidence: tests, authority: runtime-observed, subject: revision, where: { status: passed } }
  otherwise: deny
`;

function git(cwd: string, ...args: string[]) {
  const ran = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { cwd, encoding: "utf8" },
  );
  if (ran.status !== 0) throw new Error(ran.stderr);
}

/** A repository with one commit, on branch `work`. */
function repository(folder: string) {
  mkdirSync(join(folder, "src"), { recursive: true });
  git(folder, "init", "--quiet", "-b", "work");
  writeFileSync(join(folder, "src", "a.txt"), "a\n");
  git(folder, "add", "src");
  git(folder, "commit", "--quiet", "-m", "first");
  return folder;
}

type Host = "claude-code" | "codex" | "copilot";

function project(rules: string, { inGit = true } = {}) {
  const base = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-place-")),
  );
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const outside = join(base, "outside");
  for (const folder of [home, outside]) mkdirSync(folder);
  const root = join(base, "app");
  if (inGit) repository(root);
  else mkdirSync(root);
  const nested = repository(join(root, "vendor", "lib"));
  const clone = repository(join(base, "clone"));
  mkdirSync(join(root, ".nodrail"));
  const policy = join(root, ".nodrail", "effective.yaml");
  const list = join(root, ".nodrail", "protected.txt");
  writeFileSync(policy, rules);
  writeFileSync(list, ".nodrail\n");
  // Nothing of the person's own: no run named, no moved ledger.
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    USERPROFILE: home,
  };
  let calls = 0;
  const hook = (
    event: Record<string, unknown>,
    host: Host = "codex",
    {
      from = root,
      extra = {},
      rules: own,
    }: { from?: string; extra?: object; rules?: string } = {},
  ) => {
    calls += 1;
    const ran = spawnSync(
      process.execPath,
      [
        ...self.slice(0, 1),
        import.meta.resolve("tsx"),
        ...self.slice(2),
        "hook",
        ...(own ? [own] : [policy, "--protect-list", list]),
        ...(host === "claude-code" ? [] : ["--host", host]),
      ],
      {
        cwd: from,
        encoding: "utf8",
        env: {
          ...env,
          ...(host === "claude-code" ? { CLAUDE_PROJECT_DIR: root } : {}),
          ...extra,
        },
        input: JSON.stringify(
          host === "copilot"
            ? {
                sessionId: "s1",
                toolCallId: `t${calls}`,
                toolName: "bash",
                toolArgs: JSON.stringify({ command: `echo ${calls}` }),
                cwd: root,
                ...event,
              }
            : {
                hook_event_name: "PreToolUse",
                session_id: "s1",
                tool_use_id: `t${calls}`,
                tool_name: "Bash",
                tool_input: { command: `echo ${calls}` },
                cwd: root,
                ...event,
              },
        ),
      },
    );
    return {
      denied: ran.status === 2 || /"deny"/.test(ran.stdout),
      said: ran.stdout + ran.stderr,
    };
  };
  const at = {
    "the project": root,
    "a folder of the project": join(root, "src"),
    "a folder outside git": outside,
    "a nested repository": nested,
    "another repository": clone,
    "a folder that isn't there": join(base, "nowhere"),
  };
  return { base, home, root, nested, outside, clone, env, at, hook };
}

type Folder = keyof ReturnType<typeof project>["at"];
const folders: Folder[] = [
  "the project",
  "a folder of the project",
  "a folder outside git",
  "a nested repository",
  "another repository",
  "a folder that isn't there",
];
const hosts: Host[] = ["codex", "claude-code", "copilot"];
const everywhere = hosts.flatMap((host) =>
  folders.map((folder) => [host, folder] as const),
);

const stop = (
  root: string,
  env: Record<string, string | undefined>,
  run = "app/work",
) =>
  stopInLedger(ledgerDirectory(root, env), run, {
    reason: "enough",
    at: new Date(),
  });

describe("a call is counted in its policy's project, wherever it runs", () => {
  test.each(everywhere)("%s: a stopped run stays stopped in %s", (host, to) => {
    for (const rules of [ALLOW, BUDGET]) {
      const { root, env, at, hook } = project(rules);
      stop(root, env);
      const { denied, said } = hook({ cwd: at[to] }, host);
      expect(denied, said).toBe(true);
      expect(said).toContain("run app/work was stopped");
    }
  });

  test.each(everywhere)("%s: a full run limit holds in %s", (host, to) => {
    const { root, at, hook } = project(ONE_SESSION);
    const first = hook({}, host);
    expect(first.denied, first.said).toBe(false);
    const other =
      host === "copilot" ? { sessionId: "s2" } : { session_id: "s2" };
    const second = hook({ ...other, cwd: at[to] }, host);
    expect(second.denied, second.said).toBe(true);
    expect(second.said).toContain("run limit one");
    expect(existsSync(join(root, ".git", "nodrail", "leases.json"))).toBe(true);
  });

  test.each(everywhere)("%s: a spent budget holds in %s", (host, to) => {
    const { at, hook } = project(BUDGET);
    for (let call = 0; call < 2; call += 1)
      expect(hook({}, host).denied).toBe(false);
    const last = hook({ cwd: at[to] }, host);
    expect(last.denied, last.said).toBe(true);
  });

  test("a gate isn't met by what another repository's run recorded", () => {
    const { nested, env, hook } = project(GATED);
    record(ledgerDirectory(nested, env), "lib/work", {
      type: "step.finished",
      step: "q1",
      agent: "qa",
      at: new Date().toISOString(),
      verdict: "pass",
      findings: [],
      usage: {},
    });
    const push = { tool_input: { command: "git push" } };
    expect(hook({ ...push, cwd: nested }).denied).toBe(true);
  });

  test("the project's budget counts a call that runs elsewhere, once", () => {
    const { root, outside, env, hook } = project(BUDGET);
    expect(hook({ cwd: outside }).denied).toBe(false);
    const counted = readRun(ledgerDirectory(root, env), "app/work");
    expect(counted.filter((each) => each.type === "action")).toHaveLength(1);
    expect(hook({}).denied).toBe(false);
    expect(hook({}).denied).toBe(true);
  });
});

const push = { tool_input: { command: "git push" } };

// 0.16.1 judged a call by the folder it ran in: whatever it refused there is
// refused still, now that the call is counted in its project as well.
describe("what the folder a call runs in refuses, it still refuses", () => {
  type Hook = ReturnType<typeof project>["hook"];
  /** QA passes the work in `cwd`, as the host tells it. */
  function pass(
    hook: Hook,
    cwd: string,
    host: Host = "claude-code",
    options?: Parameters<Hook>[2],
  ) {
    const qa = { agent_id: "q1", agent_type: "qa", cwd };
    hook({ ...qa, hook_event_name: "SubagentStart" }, host, options);
    const said = "ok\n```nodrail-receipt\nverdict: pass\n```\n";
    const end = { hook_event_name: "SubagentStop" };
    hook({ ...qa, ...end, last_assistant_message: said }, host, options);
  }

  test.each(everywhere.filter(([host]) => host !== "copilot"))(
    "%s: a gate the project's work met, for a push in %s",
    (host, to) => {
      const { root, at, hook } = project(GATED);
      pass(hook, root, host);
      expect(hook(push, host).denied).toBe(false);
      const own = ["the project", "a folder of the project"].includes(to);
      const { denied, said } = hook({ ...push, cwd: at[to] }, host);
      expect(denied, said).toBe(!own);
    },
  );

  test("a saved query is asked of the runs where the call runs", () => {
    const { root, nested, hook } = project(QUERIED);
    pass(hook, root);
    expect(hook(push, "claude-code").denied).toBe(false);
    const there = { ...push, cwd: nested };
    const { denied, said } = hook(there, "claude-code");
    expect(denied, said).toBe(true);
    expect(said).toContain("passed");
    pass(hook, nested);
    expect(hook(there, "claude-code").denied).toBe(false);
  });

  test("and what it let through, its own work met, goes on", () => {
    for (const host of ["codex", "claude-code"] as const) {
      const { nested, hook } = project(GATED);
      pass(hook, nested, host);
      expect(hook({ ...push, cwd: nested }, host).denied).toBe(false);
      expect(hook(push, host).denied).toBe(true);
    }
  });

  test("evidence is about the work where the call runs", () => {
    const { root, nested, clone, env, hook } = project(TESTED);
    const ignored = join(root, ".git", "info", "exclude");
    writeFileSync(ignored, ".nodrail\nvendor\n");
    const compiled = compilePolicies([{ name: "r.yaml", text: TESTED }]);
    if (!compiled.ok || compiled.document.version === 1) throw new Error();
    const { contract } = evidenceOf(compiled.document.gates[0]!)[0]!;
    const now = new Date().toISOString();
    const tested = (folder: string) =>
      recordEvidence(ledgerDirectory(folder, env), {
        type: "evidence.recorded",
        event: randomUUID(),
        evidence: "tests",
        contract,
        projection: contract,
        producer: { class: "runtime-observed", id: EVIDENCE_RUN_PRODUCER },
        subject: { kind: "revision", digest: workRevision(folder)! },
        observed: { exit_code: 0, started_at: now, finished_at: now },
        validation: { state: "valid", issues: [] },
        value: { status: "passed" },
      });
    tested(root);
    expect(hook(push).denied).toBe(false);
    for (const cwd of [nested, clone]) {
      // Not the commit that was tested, whichever project the session is in.
      writeFileSync(join(cwd, "src", "a.txt"), "untested\n");
      const { denied, said } = hook({ ...push, cwd });
      expect(denied, said).toBe(true);
      tested(cwd);
      expect(hook({ ...push, cwd }).denied).toBe(false);
    }
  });

  test("a budget spent there, and a run limit full there", () => {
    const spent = project(BUDGET);
    for (let call = 0; call < 2; call += 1)
      spent.hook({ cwd: spent.nested }, "codex", { from: spent.nested });
    expect(spent.hook({ cwd: spent.nested, session_id: "s2" }).denied).toBe(
      true,
    );

    const full = project(ONE_SESSION);
    const home = join(full.home, ".nodrail", "effective.yaml");
    mkdirSync(join(full.home, ".nodrail"));
    writeFileSync(home, ONE_SESSION);
    const there = { from: full.nested, rules: home };
    expect(full.hook({ cwd: full.nested }, "codex", there).denied).toBe(false);
    const other = { cwd: full.nested, session_id: "s2" };
    expect(full.hook(other).denied).toBe(true);
  });

  test("a push its gate refuses isn't counted in the project", () => {
    const { root, nested, hook } = project(
      `${BUDGET}${GATED.slice(ALLOW.length)}`,
    );
    for (let call = 0; call < 3; call += 1)
      expect(hook({ ...push, cwd: nested }).denied).toBe(true);
    expect(hook({ cwd: root }).denied).toBe(false);
  });

  test("worktrees inside a bare repository's folder are each their own work", () => {
    const { base, hook } = project(ALLOW);
    const bare = join(base, "bare.git");
    git(base, "clone", "--quiet", "--bare", join(base, "clone"), bare);
    const [one, feat] = ["one", "feat"].map((name) =>
      worktree(bare, join(bare, name), name),
    ) as [string, string];
    mkdirSync(join(one, ".nodrail"));
    const rules = join(one, ".nodrail", "effective.yaml");
    writeFileSync(rules, GATED);
    const there = { from: one, rules, extra: { CLAUDE_PROJECT_DIR: one } };
    pass(hook, one, "claude-code", there);
    const ask = (cwd: string, session_id: string) =>
      hook({ ...push, cwd, session_id }, "claude-code", there).denied;
    expect(ask(one, "s1")).toBe(false);
    expect(ask(feat, "b")).toBe(true);
  });

  test.each(["claude-code", "copilot", "codex"] as const)(
    "%s: a stop holds in the worktree a session moved to, with no ledger kept",
    (host) => {
      const { base, root, env, hook } = project(ALLOW);
      const tree = worktree(root, join(base, "next"), "next");
      expect(hook({}, host).denied).toBe(false);
      const directory = ledgerDirectory(root, env);
      const at = new Date();
      stopInLedger(directory, "app/work", { reason: "enough", at });
      expect(hook({ cwd: tree }, host).denied).toBe(true);
      // Work of its own there goes on.
      const other = { cwd: tree, session_id: "s2", sessionId: "s2" };
      expect(hook(other, host, { from: tree }).denied).toBe(false);
    },
  );

  test("Codex: a session's first call in an untested worktree", () => {
    const { base, root, hook } = project(GATED);
    const tree = worktree(root, join(base, "next"), "next");
    // Another session's, on the branch this one starts on.
    for (const name of ["SubagentStart", "SubagentStop"])
      hook({
        hook_event_name: name,
        session_id: "s0",
        agent_id: "q1",
        agent_type: "qa",
        last_assistant_message: "```nodrail-receipt\nverdict: pass\n```\n",
      });
    const first = hook({ ...push, cwd: tree });
    expect(first.denied).toBe(true);
    expect(first.said).toContain("Gate qa");
  });

  test("Codex: and its calls count in the run of the folder it started in", () => {
    const { base, root, hook } = project(BUDGET);
    const tree = worktree(root, join(base, "next"), "next");
    expect(hook({ cwd: tree }).denied).toBe(false);
    // Another session's, which is in that run from the start.
    expect(hook({ session_id: "s2" }).denied).toBe(false);
    expect(hook({}).denied).toBe(true);
  });
});

// The folder of a session's first call names no run for the calls after it.
describe("a session whose first call runs elsewhere, then switches branch", () => {
  const elsewhere = [
    "a folder outside git",
    "a nested repository",
    "a folder that isn't there",
  ] as const;
  const cases = (["codex", "claude-code"] as const).flatMap((host) =>
    elsewhere.map((folder) => [host, folder] as const),
  );
  const passed: Parameters<typeof record>[2] = {
    type: "step.finished",
    step: "q1",
    agent: "qa",
    at: new Date().toISOString(),
    verdict: "pass",
    findings: [],
    usage: {},
  };

  test.each(cases)(
    "%s, %s: the gate asks about the branch it pushes from",
    (host, to) => {
      const { root, env, at, hook } = project(GATED);
      record(ledgerDirectory(root, env), "app/work", passed);
      hook({ cwd: at[to] }, host);
      git(root, "switch", "--quiet", "-c", "untested");
      expect(hook(push, host).denied).toBe(true);
    },
  );

  test.each(cases)(
    "%s, %s: the budget holds from the first call, once for each",
    (host, to) => {
      const { root, at, hook } = project(BUDGET);
      expect(hook({ cwd: at[to] }, host).denied).toBe(false);
      git(root, "switch", "--quiet", "-c", "other");
      expect(hook({}, host).denied).toBe(false);
      const third = hook({}, host);
      expect(third.denied, third.said).toBe(true);
    },
  );

  test.each(cases)("%s, %s: and a stop of the run it began in", (host, to) => {
    const { root, env, at, hook } = project(BUDGET);
    hook({ cwd: at[to] }, host);
    git(root, "switch", "--quiet", "-c", "other");
    stop(root, env);
    expect(hook({}, host).denied).toBe(true);
  });

  test.each(cases)(
    "%s, %s: a stop of the branch it is on, with no rule that counts",
    (host, to) => {
      const { root, env, at, hook } = project(ALLOW);
      hook({ cwd: at[to] }, host);
      git(root, "switch", "--quiet", "-c", "other");
      stop(root, env, "app/other");
      expect(hook({}, host).said).toContain("run app/other was stopped");
    },
  );

  test("one ledger for every folder: the first call's run isn't the project's", () => {
    const { base, root, outside, hook } = project(GATED);
    const ledger = join(base, "ledger");
    record(ledger, "app/work", passed);
    const shared = { extra: { NODRAIL_LEDGER: ledger } };
    hook({ cwd: outside }, "codex", shared);
    expect(hook({ ...push, cwd: root }, "codex", shared).denied).toBe(true);
  });
});

/** A worktree of `root` on a branch of its own. */
function worktree(root: string, folder: string, branch: string) {
  git(root, "worktree", "add", "--quiet", "-b", branch, folder);
  return realpathSync.native(folder);
}

describe("what is placed where the call runs", () => {
  const placed = (
    cwd: string | undefined,
    project: string,
    { session, env = {} }: { session?: string; env?: object } = {},
  ) => {
    const event = placeCall(
      { cwd, session_id: "s1" },
      { project, session },
      { HOME: tmpdir(), ...env },
    );
    return {
      folder: callFolder(event),
      run: callRun(event, { HOME: tmpdir(), ...env }, { pin: false }),
    };
  };

  test("a worktree keeps its branch and its work, inside the project or beside it", () => {
    const { base, root } = project(ALLOW);
    for (const [at, branch] of [
      [join(base, "beside"), "beside"],
      [join(root, ".worktrees", "inside"), "inside"],
    ] as const) {
      const tree = worktree(root, at, branch);
      expect(placed(tree, root)).toEqual({
        folder: tree,
        run: `${branch}/${branch}`,
      });
      // From a project installed in the worktree, the main checkout too.
      expect(placed(root, tree)).toEqual({ folder: root, run: "app/work" });
    }
  });

  test("a submodule is work of the project that has it", () => {
    const { root, clone } = project(ALLOW);
    git(
      root,
      ...["-c", "protocol.file.allow=always", "submodule", "--quiet", "add"],
      ...[clone, "sub"],
    );
    expect(placed(join(root, "sub"), root)).toEqual({
      folder: root,
      run: "app/work",
    });
  });

  test("git's own folders hold no branch's work", () => {
    const { root } = project(ALLOW);
    for (const cwd of [join(root, ".git"), join(root, ".git", "refs")])
      expect(placed(cwd, root)).toEqual({ folder: root, run: "app/work" });
  });

  test("a link to the project is the project", () => {
    const { base, root } = project(ALLOW);
    const link = join(base, "link");
    symlinkSync(root, link, "junction");
    expect(placed(join(link, "src"), root).run).toBe("app/work");
    expect(placed(join(root, "src"), link).run).toBe("app/work");
  });

  test("a call of no folder, and one in a project outside git, are the project's", () => {
    const { base, root } = project(ALLOW);
    expect(placed(undefined, root).folder).toBe(root);
    const plain = join(base, "outside");
    expect(placed(root, plain)).toEqual({ folder: plain, run: "session:s1" });
  });

  test("a relative NODRAIL_LEDGER is one folder, wherever calls run", () => {
    const { root } = project(ALLOW);
    const env = { NODRAIL_LEDGER: "ledger" };
    expect(placed(join(root, "src"), root, { env }).folder).toBe(root);
  });

  test("where the host gives each call a folder, the run is the session's", () => {
    const { base, root, outside } = project(ALLOW);
    const tree = worktree(root, join(base, "other"), "other");
    // Its work is read in the worktree, for its gates; its run stays.
    expect(placed(tree, root, { session: root })).toEqual({
      folder: tree,
      run: "app/work",
    });
    expect(placed(tree, root, { session: outside }).run).toBe("app/work");
  });

  test("a project that isn't there places nothing, and says so", () => {
    const { base, root } = project(ALLOW);
    expect(() => placed(root, join(base, "gone"))).toThrow("isn't there");
  });

  test("a host's event can't say where its call is counted", () => {
    const { root, outside, env, hook } = project(ALLOW);
    stop(root, env);
    const forged = { nodrail_place: { folder: outside, start: outside } };
    expect(hook({ cwd: outside, ...forged }).denied).toBe(true);
  });
});

describe("whose policy judges the call", () => {
  const seat = { env: {}, home: "/home/me", cwd: "/work/session" };
  const of = (values: object, paths: string[] = [], more = {}) =>
    hookProject({ values, paths }, { ...seat, ...more }, posix);

  test("a home reached through a link is the person's still", () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "home-")));
    onTestFinished(() => rmSync(base, { recursive: true, force: true }));
    mkdirSync(join(base, "real", ".nodrail"), { recursive: true });
    symlinkSync(join(base, "real"), join(base, "home"), "junction");
    const rules = (home: string) => [
      join(base, home, ".nodrail", "effective.yaml"),
    ];
    for (const [home, path] of [
      ["home", "real"],
      ["real", "home"],
    ] as const)
      expect(of({}, rules(path), { home: join(base, home) })).toBe(
        "/work/session",
      );
  });

  test("the project its installed files are in", () => {
    expect(of({ connect: "/work/app/.nodrail/connect.json" })).toBe(
      "/work/app",
    );
    expect(of({ "protect-list": "/work/app/.nodrail/protected.txt" })).toBe(
      "/work/app",
    );
    expect(of({}, ["/work/app/.nodrail/effective.yaml"])).toBe("/work/app");
  });

  test("rules of the person, or kept elsewhere: the session's project", () => {
    for (const path of [
      "/home/me/.nodrail/effective.yaml",
      "/etc/rules.yaml",
    ]) {
      expect(of({}, [path])).toBe("/work/session");
      const env = { CLAUDE_PROJECT_DIR: "/work/claude" };
      expect(of({}, [path], { env })).toBe("/work/claude");
    }
  });

  test.each([
    ["C:\\Work\\App\\.nodrail\\effective.yaml", "C:\\Work\\App"],
    ["C:/Work/App/.nodrail/effective.yaml", "C:\\Work\\App"],
    ["\\\\host\\share\\app\\.nodrail\\effective.yaml", "\\\\host\\share\\app"],
    // The home folder, in another case.
    ["c:\\users\\ME\\.nodrail\\effective.yaml", "D:\\session"],
  ])("on Windows, %s", (path, root) => {
    const place = { env: {}, home: "C:\\Users\\me", cwd: "D:\\session" };
    expect(hookProject({ values: {}, paths: [path] }, place, win32)).toBe(root);
  });
});

describe("through the hook", () => {
  test("a person's own rules count each project apart", () => {
    const one = project(ONE_SESSION);
    const rules = join(one.home, ".nodrail", "effective.yaml");
    mkdirSync(join(one.home, ".nodrail"));
    writeFileSync(rules, ONE_SESSION);
    const ask = (from: string, session_id: string, cwd = from) =>
      one.hook({ session_id, cwd }, "codex", { from, rules });
    expect(ask(one.root, "a").denied).toBe(false);
    expect(ask(one.clone, "b").denied).toBe(false);
    expect(ask(one.root, "c", one.clone).denied).toBe(true);
  });

  test("a session that moves to another worktree goes on there", () => {
    const { base, root, hook } = project(BUDGET);
    const tree = worktree(root, join(base, "next"), "next");
    for (const cwd of [root, tree])
      expect(hook({ cwd }, "claude-code").denied).toBe(false);
    // The run it started is still the one its calls are counted in.
    expect(hook({ cwd: tree }, "claude-code").denied).toBe(true);
  });

  test("a stopped run stays stopped from its other worktree, where the agent picks the folder", () => {
    const { base, root, env, hook } = project(ALLOW);
    const tree = worktree(root, join(base, "next"), "next");
    stop(root, env);
    expect(hook({ cwd: tree }, "codex").denied).toBe(true);
  });

  test("a call's slot is given back, wherever its outcome is told from", () => {
    const { root, outside, env, hook } = project(
      `${ONE_SESSION.replace("count: sessions", "count: dispatches")}- rule: Agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`,
    );
    const dispatch = {
      tool_name: "Agent",
      tool_input: { subagent_type: "qa", prompt: "x" },
      tool_use_id: "d1",
      cwd: outside,
    };
    const held = () => listLeases(nodrailDirectory(root, env), new Date());
    hook(dispatch, "claude-code");
    expect(held()).toHaveLength(1);
    hook({ ...dispatch, hook_event_name: "PostToolUse" }, "claude-code");
    expect(held()).toHaveLength(0);
  });

  test("a stop kept where calls used to be counted still holds there", () => {
    const { nested, env, hook } = project(ALLOW);
    stopInLedger(ledgerDirectory(nested, env), "lib/work", {
      reason: "enough",
      at: new Date(),
    });
    const { denied, said } = hook({ cwd: nested });
    expect(denied).toBe(true);
    expect(said).toContain("run lib/work was stopped");
    expect(hook({}).denied).toBe(false);
  });

  test("a project that isn't there refuses the call", () => {
    const { base, outside, hook } = project(ALLOW);
    const { denied, said } = hook({ cwd: outside }, "claude-code", {
      rules: join(base, "app", ".nodrail", "effective.yaml"),
      extra: { CLAUDE_PROJECT_DIR: join(base, "gone") },
    });
    expect(denied, said).toBe(false);
    const own = join(base, "rules.yaml");
    writeFileSync(own, ALLOW);
    const gone = hook({ cwd: outside }, "claude-code", {
      rules: own,
      extra: { CLAUDE_PROJECT_DIR: join(base, "gone") },
    });
    expect(gone.denied).toBe(true);
    expect(gone.said).toContain("isn't there");
  });
});

describe("what a connected project tells the control plane", () => {
  const settings = {
    decide: "cloud",
    enforce: "on",
    url: "https://nodrail.example",
    lock: "../nodrail.lock.yaml",
    workspace: "test",
    environment: "dev",
    policy_digest: "a".repeat(64),
    workspace_revision: "b".repeat(64),
  } satisfies HookConnection;

  test("the run is the project's, so a stop or a pause there holds", async () => {
    const { root, env, at } = project(ALLOW);
    const asked: (string | null)[] = [];
    const access = accessChecks(
      {
        url: settings.url,
        token: "fixture",
        workspaceRevision: settings.workspace_revision,
        fetch: async (url, init) => {
          asked.push(
            new URL(new Request(url, init).url).searchParams.get("run"),
          );
          return new Response("{}", { status: 500 });
        },
      },
      settings,
      "entry",
      { env },
    );
    for (const cwd of Object.values(at))
      await access(
        JSON.stringify(
          placeCall({ cwd, session_id: "s1" }, { project: root }, env),
        ),
      );
    expect(asked).toEqual(Object.values(at).map(() => "app/work"));
  });

  test("the run where the call runs is asked about too, and its stop holds", async () => {
    const { root, nested, env } = project(ALLOW);
    const asked: (string | null)[][] = [];
    const access = accessChecks(
      {
        url: settings.url,
        token: "fixture",
        workspaceRevision: settings.workspace_revision,
        fetch: async (url, init) => {
          const query = new URL(new Request(url, init).url).searchParams;
          asked.push([query.get("run"), query.get("session") && "session"]);
          return Response.json({
            agent: "entry",
            paused: false,
            workspace: "test",
            environment: "dev",
            project_id: null,
            ...(query.get("run") === "lib/work"
              ? {
                  run_stopped: {
                    at: "2026-12-12T10:00:00Z",
                    by: "person",
                    reason: "enough",
                  },
                }
              : {}),
          });
        },
      },
      { ...settings, project_id: null } as unknown as HookConnection,
      "entry",
      { env },
    );
    const ask = (cwd: string) =>
      access(
        JSON.stringify(
          placeCall({ cwd, session_id: "s1" }, { project: root }, env),
        ),
      );
    expect((await ask(root)).accessRefusal).toBeUndefined();
    expect((await ask(nested)).accessRefusal).toContain(
      "run lib/work was stopped",
    );
    // It takes no place among the other run's sessions.
    expect(asked).toEqual([
      ["app/work", "session"],
      ["app/work", "session"],
      ["lib/work", null],
    ]);
  });

  test("a session in two runs is asked about both, in its own project too", async () => {
    const { root, outside, env, hook } = project(BUDGET);
    const asked: (string | null)[][] = [];
    const access = accessChecks(
      {
        url: settings.url,
        token: "fixture",
        workspaceRevision: settings.workspace_revision,
        fetch: async (url, init) => {
          const query = new URL(new Request(url, init).url).searchParams;
          asked.push([query.get("run"), query.get("session") && "session"]);
          return Response.json({
            agent: "entry",
            paused: false,
            workspace: "test",
            environment: "dev",
            project_id: null,
            ...(query.get("run") === "app/other"
              ? {
                  run_stopped: {
                    at: "2026-12-12T10:00:00Z",
                    by: "person",
                    reason: "enough",
                  },
                }
              : {}),
          });
        },
      },
      { ...settings, project_id: null } as unknown as HookConnection,
      "entry",
      { env },
    );
    const ask = (cwd: string) =>
      access(
        JSON.stringify(
          placeCall({ cwd, session_id: "s1" }, { project: root }, env),
        ),
      );
    // Its first call is counted in the project's run, then it moves on.
    hook({ cwd: outside, session_id: "s1" });
    git(root, "switch", "--quiet", "-c", "other");
    expect((await ask(root)).accessRefusal).toContain(
      "run app/other was stopped",
    );
    expect(asked).toEqual([
      ["app/work", "session"],
      ["app/other", null],
    ]);
  });

  test("a path lock covers the project's files, and a second clone's as before", () => {
    const { root, outside, nested, clone, env } = project(ALLOW);
    const compiled = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 6
- path_lock: Sources
  id: sources
  exclusive_paths: ["src/**"]
`,
      },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const locks = (cwd: string, file_path: string) => {
      const plans = touchPlans(
        JSON.stringify(
          placeCall(
            {
              hook_event_name: "PreToolUse",
              session_id: "s1",
              cwd,
              tool_name: "Edit",
              tool_input: { file_path, old_string: "a", new_string: "b" },
            },
            { project: root },
            env,
          ),
        ),
        { document: compiled.document, connected: true },
      );
      return plans.flatMap((plan) => ("locks" in plan ? plan.locks : []));
    };
    const file = join(root, "src", "a.txt");
    for (const cwd of [root, join(root, "src"), outside, nested, clone])
      expect(locks(cwd, file), cwd).toEqual(["sources"]);
    expect(locks(nested, "../../src/a.txt")).toEqual(["sources"]);
    expect(locks(clone, join(clone, "src", "a.txt"))).toEqual(["sources"]);
    expect(locks(root, join(root, "README.md"))).toEqual([]);
  });
});
