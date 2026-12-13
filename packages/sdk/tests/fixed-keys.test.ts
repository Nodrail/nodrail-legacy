// How a run's key works: its value is fixed once set, a step counts for the
// value it was started under, and a gate that reads the key holds while the
// branch or the environment gives another one. Through the installed hook's
// command line, and over ledgers as they were written.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, onTestFinished, test } from "vitest";
import { readRuns } from "../src/ledger";
import { compilePolicies } from "../src/compile";
import { keyProblems } from "../src/hook-keys";
import { currentBranch } from "../src/run-key";
import { pinKey, pinnedKey, pinnedKeys } from "../src/run-keys";
import { countsHere, keyMismatch } from "../src/key-mismatch";
import type { RunEvent } from "../src/runs";
import { queryRuns } from "../src/step-reducer";
import { stepKeys } from "../src/step-keys";
import { self } from "./run-cli.ts";
import { commitAll, hookAnswer, scratchRepo } from "./support/hook-answers.ts";

const BRANCH = "branch:([A-Z][A-Z0-9]+-\\d+)";
const BRANCH_YAML = `"branch:([A-Z][A-Z0-9]+-\\\\d+)"`;
const AT = "2026-12-12T10:00:00.000Z";
const NOW = new Date("2026-12-12T11:00:00Z");

const rules = (from: string) => `- required_engine_version: 10
- contracts:
    shapes:
      work-brief:
        properties:
          issue: { type: string, max: 80, report: true }
    agents:
      reviewer: { brief: work-brief }
    keys:
      issue: { from: [${from}] }
- queries:
    shipped:
      agent: reviewer
      where: { verdict: ship }
      since: 7d
- rule: Look around and push
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- rule: Agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
- gate: Shipped before a push
  id: shipped-push
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue }
`;

/** A repository on `branch` with one commit, and one session's hook in it. */
function scratch(branch: string, from: string) {
  const { repo, file } = scratchRepo(rules(from), "nodrail-fixed-", branch);
  commitAll(repo);
  const git = (...args: string[]) => {
    const { status, stderr } = spawnSync("git", args, { cwd: repo });
    if (status !== 0) throw new Error(String(stderr));
  };
  // A process per event, as a host runs it: the branch is read once in each.
  const send = async (event: object) => {
    const { stdout, stderr } = spawnSync(
      process.execPath,
      [...self, "hook", file],
      {
        input: JSON.stringify({ session_id: "s-1", cwd: repo, ...event }),
        encoding: "utf8",
      },
    );
    return { stdout, stderr };
  };
  const call = (tool_name: string, tool_input: object, rest: object = {}) =>
    send({ hook_event_name: "PreToolUse", tool_name, tool_input, ...rest });
  const push = async (rest: object = {}) => {
    const { stdout } = await call("Bash", { command: "git push" }, rest);
    const answer = hookAnswer(stdout);
    return answer.permissionDecision === "allow" || !stdout
      ? "allow"
      : answer.permissionDecisionReason;
  };
  const done = {
    repo,
    git,
    push,
    ls: () => call("Bash", { command: "ls" }),
    dispatch: (issue: string, id = `d-${issue}`, rest: object = {}) =>
      call(
        "Agent",
        {
          subagent_type: "reviewer",
          description: "review",
          prompt: `Review.\n\n\`\`\`nodrail-brief\nissue: ${issue}\n\`\`\`\n`,
        },
        { tool_use_id: id, ...rest },
      ),
    start: (id = "r1", rest: object = {}) =>
      send({
        hook_event_name: "SubagentStart",
        agent_id: id,
        agent_type: "reviewer",
        ...rest,
      }),
    ship: (id = "r1", rest: object = {}) =>
      send({
        hook_event_name: "SubagentStop",
        agent_id: id,
        agent_type: "reviewer",
        last_assistant_message:
          "Done.\n\n```nodrail-receipt\nverdict: ship\n```\n",
        stop_hook_active: false,
        ...rest,
      }),
    keys: () =>
      readRuns(join(repo, ".git", "nodrail", "runs"))
        .flatMap(({ events }) => events)
        .flatMap((event) =>
          event.type === "run.key"
            ? [`${event.value}${event.ignored ? " ignored" : ""}`]
            : [],
        ),
  };
  /** A reviewer dispatched with this issue in its brief, who ships. */
  const review = async (
    issue = "ENG-1",
    id = "r1",
    rest: object = {},
    where: object = {},
  ) => {
    await done.dispatch(issue, `d-${id}`, rest);
    await done.start(id, { ...rest, ...where });
    await done.ship(id, { ...rest, ...where });
  };
  return { ...done, review };
}

describe("through the hook", { timeout: 120_000 }, () => {
  const saved = process.env.NODRAIL_ISSUE;
  afterEach(() => {
    if (saved === undefined) delete process.env.NODRAIL_ISSUE;
    else process.env.NODRAIL_ISSUE = saved;
  });

  test("a Codex command is judged on the branch of the folder it runs in", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    await s.review();
    const folder = join(mkdtempSync(join(tmpdir(), "nodrail-tree-")), "w");
    s.git("worktree", "add", "-q", "-b", "ENG-2", folder);
    const push = (workdir: string) =>
      s.push({ tool_input: { command: "git push", workdir } });
    expect(await push(folder)).toContain("the branch gives ENG-2");
    expect(await push(s.repo)).toBe("allow");
  });

  test("two issues in turn, each in its own session", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    for (const [issue, session_id] of [
      ["ENG-1", "s-1"],
      ["ENG-2", "s-2"],
    ] as const) {
      if (issue === "ENG-2") s.git("switch", "-q", "-c", issue);
      const mine = { session_id };
      expect(await s.push(mine)).toContain(`for issue ${issue} has count 0`);
      await s.review(issue, `r-${issue}`, mine);
      expect(await s.push(mine)).toBe("allow");
    }
  });

  test("a reviewer in a worktree of its own counts, unless its branch names another", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    const tree = (branch: string) => {
      const folder = join(mkdtempSync(join(tmpdir(), "nodrail-tree-")), "w");
      s.git("worktree", "add", "-q", "-b", branch, folder);
      return { cwd: folder };
    };
    await s.ls();
    await s.review("ENG-1", "r1", {}, tree("ENG-2"));
    expect(await s.push()).toContain("has count 0");
    await s.review("ENG-1", "r2", {}, tree("worktree-agent-a1"));
    expect(await s.push()).toBe("allow");
    // The call's own folder is the one read, after an earlier cd too.
    expect(await s.push(tree("ENG-3"))).toContain("the branch gives ENG-3");
  });

  test("a rebase holds the push only until it is over", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    await s.review();
    s.git("checkout", "-q", "--detach");
    expect(await s.push()).toContain("the branch gives none now");
    s.git("switch", "-q", "ENG-1");
    expect(await s.push()).toBe("allow");
  });

  test("one command can't switch and push, nor name another issue", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    s.git("branch", "ENG-2");
    await s.ls();
    await s.review();
    const run = (command: string) => s.push({ tool_input: { command } });
    expect(await run("git switch ENG-2 && git push")).toContain(
      "changes branch before the part the gate covers",
    );
    expect(await run("cd ../other && git push")).toContain("changes folder");
    expect(await run("git push origin HEAD:ENG-2")).toContain(
      "this command names ENG-2",
    );
    for (const fine of [
      "git push origin ENG-1",
      "git push && git switch ENG-2",
      "git status; git push",
      // With slashes on Windows too: a backslash is the shell's own.
      `cd ${s.repo.replaceAll("\\", "/")} && git push`,
    ])
      expect(await run(fine), fine).toBe("allow");
  });

  test("after a literal cd, the key is read in that folder", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    mkdirSync(join(s.repo, "app", "src"), { recursive: true });
    const slashed = (path: string) => path.replaceAll("\\", "/");
    const away = mkdtempSync(join(tmpdir(), "nodrail-tree-"));
    const tree = (branch: string) => {
      const folder = join(away, branch);
      s.git("worktree", "add", "-q", "-b", branch, folder);
      return slashed(folder);
    };
    const other = scratchRepo(rules(BRANCH_YAML), "nodrail-other-", "ENG-1");
    commitAll(other.repo);
    await s.ls();
    await s.review();
    const run = (command: string, rest: object = {}) =>
      s.push({ tool_input: { command }, ...rest });
    const app = { cwd: join(s.repo, "app") };
    for (const [command, rest] of [
      ["cd app && git push"],
      ["cd ./app/src; git push"],
      ["cd 'app' && cd src && git push"],
      ["cd app && git status && git push"],
      ["cd .. && git push", app],
      [`cd ${slashed(s.repo)} && git push`, app],
      ["cd app || exit 1; git push"],
    ] as [string, object?][])
      expect(await run(command, rest), command).toBe("allow");

    // The folder it runs in decides, not the one the call starts in.
    const two = tree("ENG-2");
    expect(await run(`cd ${two} && git push`)).toContain("gives ENG-2");
    expect(await run(`cd ${slashed(s.repo)} && git push`, { cwd: two })).toBe(
      "allow",
    );
    // A cd that may not hold when the push runs: every folder has to agree.
    for (const command of [
      `cd ${two} || git push`,
      `cd ${two} | cat; git push`,
      `cd app && cd ${two}; git push`,
    ])
      expect(await run(command), command).toContain("gives ENG-2");

    for (const command of [
      "cd && git push",
      "cd - && git push",
      "cd ~ && git push",
      'cd "$D" && git push',
      "cd ap* && git push",
      "cd missing; git push",
      "pushd app && git push",
      "CDPATH=/tmp; cd app && git push",
      `cd ${slashed(other.repo)} && git push`,
      "for d in app; do cd app; git push; done",
    ])
      expect(await run(command), command).not.toBe("allow");
    expect(await run("cd missing; git push")).toContain("changes folder");
    expect(await run(`cd ${slashed(other.repo)} && git push`)).toContain(
      "changes folder",
    );
    expect(await run(`cd app && git switch -q main && git push`)).not.toBe(
      "allow",
    );
  });

  test("with the environment first, the branch checked out may be named", async () => {
    process.env.NODRAIL_ISSUE = "ENG-1";
    const s = scratch(
      "feat/ENG-2-login",
      `"env:NODRAIL_ISSUE", ${BRANCH_YAML}`,
    );
    await s.ls();
    await s.review();
    const run = (command: string) => s.push({ tool_input: { command } });
    for (const fine of [
      "git push origin feat/ENG-2-login",
      "git push origin HEAD:feat/ENG-2-login",
      "git push origin HEAD:refs/heads/feat/ENG-2-login",
      "git push origin +feat/ENG-2-login:feat/ENG-2-login",
    ])
      expect(await run(fine), fine).toBe("allow");
    for (const other of [
      "git push origin ENG-2",
      "git push origin feat/ENG-2-login:ENG-3",
      "git push origin feat/ENG-2-login-2",
    ])
      expect(await run(other), other).toContain("this command names ENG-");
  });

  test("a value only a brief gave holds the gate, and its steps don't count", async () => {
    const s = scratch("main", `"brief:issue", ${BRANCH_YAML}`);
    await s.ls();
    await s.review("ENG-9");
    expect(s.keys()).toEqual(["ENG-9"]);
    expect(await s.push()).toContain("which groups and limits the run but");
    s.git("switch", "-q", "-c", "ENG-9");
    expect(await s.push()).toContain("shipped for issue ENG-9 has count 0");
    await s.review("ENG-9", "r2");
    expect(await s.push()).toBe("allow");
  });

  test("a value the environment gives meets the gate on any branch, as a job's does", async () => {
    process.env.NODRAIL_ISSUE = "ENG-1";
    const s = scratch("main", `"env:NODRAIL_ISSUE", "brief:issue"`);
    expect(await s.push()).toContain("shipped for issue ENG-1 has count 0");
    await s.review();
    expect(await s.push()).toBe("allow");
  });

  test("a brief listed before the branch doesn't change the run's key", async () => {
    const s = scratch("ENG-1", `"brief:issue", ${BRANCH_YAML}`);
    await s.ls();
    await s.review();
    const said = await s.dispatch("ENG-2");
    expect(said.stderr).toContain("so ENG-2 from brief:issue is ignored");
    expect(s.keys()).toEqual(["ENG-1", "ENG-2 ignored"]);
    expect(await s.push()).toBe("allow");
  });

  test("a step whose brief names another value counts for neither", async () => {
    const s = scratch("ENG-1", `"brief:issue", ${BRANCH_YAML}`);
    await s.ls();
    await s.dispatch("ENG-2");
    await s.start();
    await s.ship();
    const held = await s.push();
    expect(held).toContain("shipped for issue ENG-1 has count 0");
    expect(held).toContain("1 step of this issue's runs isn't counted");
    s.git("switch", "-q", "-c", "ENG-2");
    expect(await s.push({ session_id: "s-2" })).toContain(
      "shipped for issue ENG-2 has count 0",
    );
  });

  test("a branch listed before the environment doesn't change the run's key", async () => {
    process.env.NODRAIL_ISSUE = "ENG-1";
    const s = scratch("main", `${BRANCH_YAML}, "env:NODRAIL_ISSUE"`);
    s.git("checkout", "-q", "--detach");
    await s.ls();
    await s.review();
    expect(await s.push()).toBe("allow");
    s.git("switch", "-q", "-c", "ENG-2");
    const held = await s.push();
    expect(held).toContain("this run's issue is ENG-1");
    expect(held).toContain("the branch gives ENG-2");
    expect(s.keys()).toEqual(["ENG-1"]);
  });

  test("a step that finished before the run had a key counts for none", async () => {
    const s = scratch("main", BRANCH_YAML);
    s.git("checkout", "-q", "--detach");
    await s.ls();
    await s.review();
    s.git("switch", "-q", "-c", "ENG-2");
    await s.ls();
    const held = await s.push();
    expect(held).toContain("shipped for issue ENG-2 has count 0");
    expect(held).toContain("1 step of this issue's runs isn't counted");
  });

  test("after a switch, the gate holds until the branch is back", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    await s.review();
    expect(await s.push()).toBe("allow");
    s.git("switch", "-q", "-c", "ENG-2");
    const held = await s.push();
    expect(held).toContain("this run's issue is ENG-1");
    expect(held).toContain("the branch gives ENG-2");
    expect(held).toContain("start a new session on this branch");
    expect(held).toContain("NODRAIL_RUN");
    // Only the gate that reads the key holds.
    expect((await s.ls()).stdout).not.toContain("deny");
    s.git("checkout", "-q", "--detach");
    expect(await s.push()).toContain("the branch gives none now");
    s.git("switch", "-q", "ENG-1");
    expect(await s.push()).toBe("allow");
  });

  test("a step that runs on another issue's branch counts for neither", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    s.git("switch", "-q", "-c", "ENG-2");
    await s.review();
    s.git("switch", "-q", "ENG-1");
    const held = await s.push();
    expect(held).toContain("shipped for issue ENG-1 has count 0");
    expect(held).toContain("1 step of this issue's runs isn't counted");
    // Once more, on the branch: this one counts.
    await s.review("ENG-1", "r2");
    expect(await s.push()).toBe("allow");
  });

  test.each([
    ["away while it runs", "ENG-1", "ENG-2"],
    ["back while it runs", "ENG-2", "ENG-1"],
  ])("a switch %s leaves the step uncounted", async (_, starts, ends) => {
    const s = scratch("ENG-1", BRANCH_YAML);
    s.git("branch", "ENG-2");
    await s.ls();
    s.git("switch", "-q", starts);
    await s.dispatch("ENG-1");
    await s.start();
    s.git("switch", "-q", ends);
    await s.ship();
    s.git("switch", "-q", "ENG-1");
    expect(await s.push()).toContain("shipped for issue ENG-1 has count 0");
  });

  test("a child that worked on another branch counts for none once resumed", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    s.git("switch", "-q", "-c", "ENG-2");
    await s.dispatch("ENG-1");
    await s.start();
    s.git("switch", "-q", "ENG-1");
    await s.start();
    await s.ship();
    expect(await s.push()).toContain("has count 0");
  });

  test("a session begun on a branch with no issue gets one from its next branch", async () => {
    const s = scratch("main", BRANCH_YAML);
    await s.ls();
    await s.ls();
    expect(s.keys()).toEqual([]);
    s.git("switch", "-q", "-c", "ENG-1");
    await s.ls();
    expect(s.keys()).toEqual(["ENG-1"]);
    await s.review();
    expect(await s.push()).toBe("allow");
    // Set, it stays: another branch only holds the gate.
    s.git("switch", "-q", "-c", "ENG-2");
    expect(await s.push()).toContain("this run's issue is ENG-1");
    expect(s.keys()).toEqual(["ENG-1"]);
  });

  test("NODRAIL_RUN doesn't bring another issue's run to this branch", async () => {
    const saved = process.env.NODRAIL_RUN;
    onTestFinished(() => {
      if (saved === undefined) delete process.env.NODRAIL_RUN;
      else process.env.NODRAIL_RUN = saved;
    });
    process.env.NODRAIL_RUN = "shipped-run";
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    await s.review();
    expect(await s.push()).toBe("allow");
    s.git("switch", "-q", "-c", "ENG-2");
    // A host started with that run, on this branch.
    expect(await s.push({ session_id: "s-2" })).toContain(
      "this run's issue is ENG-1 (from the branch), and the branch gives ENG-2",
    );
    // Set in a command it is the command's own, not the hook's: no rule
    // allows that command, and the run stays this session's.
    delete process.env.NODRAIL_RUN;
    expect(
      await s.push({
        session_id: "s-3",
        tool_input: { command: "NODRAIL_RUN=shipped-run git push" },
      }),
    ).not.toBe("allow");
    expect(await s.push({ session_id: "s-3" })).toContain(
      "shipped for issue ENG-2 has count 0",
    );
  });
});

describe("in a process that outlives the call", () => {
  test("the branch is read again for the gate", () => {
    const { repo } = scratchRepo(rules(BRANCH_YAML), "nodrail-again-", "ENG-1");
    commitAll(repo);
    const compiled = compilePolicies([{ name: "r", text: rules(BRANCH_YAML) }]);
    if (!compiled.ok) throw new Error("the rules don't compile");
    const problem = () =>
      keyProblems(
        { cwd: repo, env: {} },
        [key("ENG-1")],
        compiled.document,
      )("issue");
    expect(currentBranch(repo)).toBe("ENG-1");
    expect(problem()).toBeNull();
    spawnSync("git", ["switch", "-q", "-c", "ENG-2"], { cwd: repo });
    expect(problem()).toContain("the branch gives ENG-2");
  });
});

const key = (value: string, source = BRANCH, ignored = false): RunEvent => ({
  type: "run.key",
  at: AT,
  name: "issue",
  value,
  source,
  ...(ignored ? { ignored: true as const } : {}),
});
const start = (step: string): RunEvent => ({
  type: "step.started",
  step,
  agent: "reviewer",
  at: AT,
});
const finish = (step: string): RunEvent => ({
  type: "step.finished",
  step,
  agent: "reviewer",
  at: AT,
  verdict: "ship",
  findings: [],
  usage: {},
});
const dispatch = (id?: string): RunEvent => ({
  type: "action",
  step: null,
  agent: "main",
  at: AT,
  tool: "claude-code",
  operation: "agent",
  outcome: "allow",
  ...(id ? { key: id } : {}),
});
const count = (events: RunEvent[], issue: string) => {
  const answer = queryRuns(
    [{ run: "r", events }],
    { since: "7d", measures: ["count"], keys: { issue } },
    { now: NOW },
  );
  return [answer.rows[0]?.values.count ?? 0, answer.uncounted ?? 0];
};

describe("a run's key", () => {
  const ISSUE = {
    from: ["env:NODRAIL_ISSUE", "brief:issue", BRANCH],
    share: "local" as const,
  };
  const pin = (events: RunEvent[], value: string, source: string) =>
    pinKey(events, "issue", { value, source }, AT);

  test("keeps its first value, whatever source gives another", () => {
    const first = pin([], "ENG-1", BRANCH)!;
    for (const source of ISSUE.from)
      expect(pin([first], "ENG-2", source)).toMatchObject({ ignored: true });
    expect(pin([first], "ENG-1", "env:NODRAIL_ISSUE")).toBeNull();
  });

  test("an older ledger's later pins are read as ignored", () => {
    const old = [key("ENG-1"), key("ENG-2", "brief:issue")];
    expect(pinnedKey(old, "issue")?.value).toBe("ENG-1");
    expect(pinnedKeys(old)).toEqual({ issue: "ENG-1" });
    const steps = [dispatch("d"), start("a"), finish("a")];
    expect(count([key("ENG-1"), ...steps, key("ENG-2")], "ENG-1")).toEqual([
      1, 0,
    ]);
    expect(count([key("ENG-1"), ...steps, key("ENG-2")], "ENG-2")).toEqual([
      0, 0,
    ]);
  });
});

describe("the value a step counts for", () => {
  test("is the one set when it started", () => {
    const [pinned, sent] = [key("ENG-1"), dispatch("d")];
    for (const [events, counted] of [
      [
        [pinned, sent, start("a"), finish("a")],
        [1, 0],
      ],
      [
        [sent, start("a"), pinned, finish("a")],
        [0, 1],
      ],
      [
        [sent, start("a"), finish("a"), pinned],
        [0, 1],
      ],
    ] as const)
      expect(count([...events], "ENG-1")).toEqual(counted);
  });

  test("is none when its start was never seen", () => {
    expect(count([key("ENG-1"), finish("a")], "ENG-1")).toEqual([0, 1]);
  });

  test("is none when its dispatch named another, and only for that one", () => {
    const other = key("ENG-2", "brief:issue", true);
    expect(
      count(
        [
          key("ENG-1"),
          other,
          dispatch("d1"),
          start("a"),
          finish("a"),
          dispatch("d2"),
          start("b"),
          finish("b"),
        ],
        "ENG-1",
      ),
    ).toEqual([1, 1]);
  });

  test("is none for every step that could be the one dispatched for another", () => {
    const other = key("ENG-2", "brief:issue", true);
    expect(
      count(
        [
          key("ENG-1"),
          dispatch("d1"),
          other,
          dispatch("d2"),
          start("a"),
          start("b"),
          finish("a"),
          finish("b"),
        ],
        "ENG-1",
      ),
    ).toEqual([0, 2]);
  });

  test("isn't held back by a dispatch that failed, or never ran long ago", () => {
    const other = key("ENG-2", "brief:issue", true);
    const failed: RunEvent = {
      type: "action.result",
      step: null,
      agent: "main",
      at: AT,
      key: "d1",
      execution: "failed",
    };
    const steps = [dispatch("d"), start("a"), finish("a")];
    expect(
      count([key("ENG-1"), other, dispatch("d1"), failed, ...steps], "ENG-1"),
    ).toEqual([1, 0]);
    const early = { ...dispatch("d1"), at: "2026-12-12T08:00:00.000Z" };
    expect(
      count([key("ENG-1"), other, early as RunEvent, ...steps], "ENG-1"),
    ).toEqual([1, 0]);
  });

  test("is none for a child no dispatch can be told to have started", () => {
    const other = key("ENG-2", "brief:issue", true);
    expect(count([key("ENG-1"), start("a"), finish("a")], "ENG-1")).toEqual([
      0, 1,
    ]);
    // A stray start takes the dispatch's place, and the child it started
    // has none left.
    const stray = [other, dispatch("d1"), start("stray"), start("a")];
    expect(count([key("ENG-1"), ...stray, finish("a")], "ENG-1")).toEqual([
      0, 1,
    ]);
    const failed: RunEvent = {
      type: "action.result",
      step: null,
      agent: "main",
      at: AT,
      key: "d2",
      execution: "failed",
    };
    const atOnce = [other, dispatch("d1"), dispatch("d2"), start("b"), failed];
    expect(
      count([key("ENG-1"), ...atOnce, start("a"), finish("a")], "ENG-1"),
    ).toEqual([0, 1]);
  });

  test("stays none for a resumed child, and for a Codex child's later turns", () => {
    const other = key("ENG-2", "brief:issue", true);
    const first = [key("ENG-1"), other, dispatch("d1"), start("a")];
    const later = [finish("a"), dispatch("d2")];
    for (const again of ["a", "a#2"])
      expect(
        stepKeys([...first, ...later, start(again), finish(again)], again),
      ).toEqual({});
    // A turn of a child that counts needs no dispatch of its own.
    const good = [key("ENG-1"), dispatch("d1"), start("a"), finish("a")];
    expect(stepKeys([...good, start("a#2")], "a#2")).toEqual({
      issue: "ENG-1",
    });
  });

  test("stays none for the later of two dispatches sent at once", () => {
    const other = key("ENG-2", "brief:issue", true);
    const events = [key("ENG-1"), other, dispatch("d1"), dispatch("d2")];
    expect(
      stepKeys([...events, start("a"), finish("a"), start("b")], "b"),
    ).toEqual({});
  });

  test("is none where its folder gave another", () => {
    const away: RunEvent = {
      type: "run.unkeyed",
      step: "a",
      at: AT,
      names: ["issue"],
    };
    const steps = [key("ENG-1"), dispatch("d1")];
    expect(stepKeys([...steps, away, start("a")], "a")).toEqual({});
    expect(stepKeys([...steps, start("a"), away, finish("a")], "a")).toEqual(
      {},
    );
    expect(
      stepKeys([...steps, start("a"), away, finish("a"), start("a#2")], "a#2"),
    ).toEqual({});
    const another = [start("a"), away, dispatch("d2"), start("b")];
    expect(stepKeys([...steps, ...another], "b")).toEqual({ issue: "ENG-1" });
  });

  test("is none from where an older hook moved the run to another value", () => {
    const before = [dispatch("d1"), start("a"), finish("a"), dispatch("d2")];
    const events = [key("ENG-1"), ...before, start("b")];
    const moved = key("ENG-2", "env:NODRAIL_ISSUE");
    const after = [finish("b"), dispatch("d3"), start("c"), finish("c")];
    expect(count([...events, moved, ...after], "ENG-1")).toEqual([1, 2]);
    expect(count([...events, moved, ...after], "ENG-2")).toEqual([0, 0]);
  });

  test("is read for the step a sender reports", () => {
    const events = [
      key("ENG-1"),
      dispatch("d"),
      start("a"),
      finish("a"),
      start("b"),
    ];
    expect(stepKeys(events, "a")).toEqual({ issue: "ENG-1" });
    expect(stepKeys([finish("a")], "a")).toEqual({});
  });
});

describe("a key and where it is read now", () => {
  const mismatch = (
    pinned: { value: string; source: string },
    live: { env?: string; branch?: string | null },
    from = ["env:NODRAIL_ISSUE", "brief:issue", BRANCH],
  ) =>
    keyMismatch(
      { name: "issue", declaration: { from, share: "local" } },
      pinned,
      {
        env: { NODRAIL_ISSUE: live.env },
        branch: () => live.branch ?? null,
      },
    );

  const ENV = "env:NODRAIL_ISSUE";

  test("agree when the sources together give the run's value", () => {
    expect(
      mismatch({ value: "ENG-1", source: BRANCH }, { branch: "ENG-1-x" }),
    ).toBeNull();
    expect(
      mismatch(
        { value: "ENG-1", source: ENV },
        { env: "ENG-1", branch: "ENG-2" },
        [ENV],
      ),
    ).toBeNull();
    // The source read first says, so a later one that differs holds nothing.
    expect(
      mismatch(
        { value: "ENG-1", source: ENV },
        { env: "ENG-1", branch: "UTF-8" },
      ),
    ).toBeNull();
    const two = ["branch:(ENG-\\d+)", "branch:(DOC-\\d+)"];
    expect(
      mismatch(
        { value: "ENG-1", source: two[0]! },
        { branch: "ENG-1-DOC-5" },
        two,
      ),
    ).toBeNull();
  });

  test("disagree when they give another, or the branch none now", () => {
    const branchFirst = mismatch(
      { value: "ENG-1", source: ENV },
      { env: "ENG-1", branch: "ENG-2" },
      [BRANCH, ENV],
    );
    expect(branchFirst).toContain(
      "this run's issue is ENG-1 (from NODRAIL_ISSUE), and the branch gives ENG-2",
    );
    expect(branchFirst).toContain(
      "change which source is read first in keys.issue.from, add a pattern, or rename the branch",
    );
    expect(
      mismatch(
        { value: "ENG-1", source: BRANCH },
        { env: "ENG-2", branch: "ENG-1" },
      ),
    ).toContain("NODRAIL_ISSUE gives ENG-2");
    expect(
      mismatch({ value: "ENG-1", source: BRANCH }, { branch: null }),
    ).toContain("the branch gives none now");
  });

  test("a value only a dispatch's brief gave meets no gate", () => {
    const brief = { value: "ENG-1", source: "brief:issue" };
    expect(mismatch(brief, { branch: "main" })).toContain(
      "meets no gate: start a new session with NODRAIL_ISSUE set, or on a branch that names the issue",
    );
    expect(mismatch(brief, {}, ["brief:issue"])).toContain(
      "add an env: or branch: source to keys.issue.from",
    );
    expect(mismatch(brief, { branch: "ENG-1" })).toBeNull();
  });

  test("a step counts where its folder gives the run's value, or none", () => {
    const counts = (source: string, branch: string | null) =>
      countsHere(
        { from: [ENV, "brief:issue", BRANCH] },
        { value: "ENG-1", source },
        { env: {}, branch: () => branch },
      );
    expect(counts(BRANCH, "ENG-1")).toBe(true);
    expect(counts(BRANCH, "worktree-agent-a1b2")).toBe(true);
    expect(counts(BRANCH, null)).toBe(true);
    expect(counts(BRANCH, "ENG-2")).toBe(false);
    expect(counts("brief:issue", "main")).toBe(false);
    expect(counts("brief:issue", "ENG-1")).toBe(true);
  });
});
