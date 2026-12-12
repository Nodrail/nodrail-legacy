// How a run's key works: its value is fixed once set, a step counts for the
// value it was started under, and a gate that reads the key holds while the
// branch or the environment gives another one. Through the installed hook's
// command line, and over ledgers as they were written.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, onTestFinished, test } from "vitest";
import { readRuns } from "../src/ledger";
import { pinKey, pinnedKey, pinnedKeys } from "../src/run-keys";
import { keyMismatch } from "../src/key-mismatch";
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
  return {
    repo,
    git,
    push,
    ls: () => call("Bash", { command: "ls" }),
    dispatch: (issue: string, id = `d-${issue}`) =>
      call(
        "Agent",
        {
          subagent_type: "reviewer",
          description: "review",
          prompt: `Review.\n\n\`\`\`nodrail-brief\nissue: ${issue}\n\`\`\`\n`,
        },
        { tool_use_id: id },
      ),
    start: (id = "r1") =>
      send({
        hook_event_name: "SubagentStart",
        agent_id: id,
        agent_type: "reviewer",
      }),
    ship: (id = "r1") =>
      send({
        hook_event_name: "SubagentStop",
        agent_id: id,
        agent_type: "reviewer",
        last_assistant_message:
          "Done.\n\n```nodrail-receipt\nverdict: ship\n```\n",
        stop_hook_active: false,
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
}

describe("through the hook", { timeout: 120_000 }, () => {
  const saved = process.env.NODRAIL_ISSUE;
  afterEach(() => {
    if (saved === undefined) delete process.env.NODRAIL_ISSUE;
    else process.env.NODRAIL_ISSUE = saved;
  });

  test("a brief listed before the branch doesn't change the run's key", async () => {
    const s = scratch("ENG-1", `"brief:issue", ${BRANCH_YAML}`);
    await s.ls();
    await s.start();
    await s.ship();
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
    await s.start();
    await s.ship();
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
    await s.start();
    await s.ship();
    s.git("switch", "-q", "-c", "ENG-2");
    await s.ls();
    const held = await s.push();
    expect(held).toContain("shipped for issue ENG-2 has count 0");
    expect(held).toContain("1 step of this issue's runs isn't counted");
  });

  test("after a switch, the gate holds until the branch is back", async () => {
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    await s.start();
    await s.ship();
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

  test("NODRAIL_RUN doesn't bring another issue's run to this branch", async () => {
    const saved = process.env.NODRAIL_RUN;
    onTestFinished(() => {
      if (saved === undefined) delete process.env.NODRAIL_RUN;
      else process.env.NODRAIL_RUN = saved;
    });
    process.env.NODRAIL_RUN = "shipped-run";
    const s = scratch("ENG-1", BRANCH_YAML);
    await s.ls();
    await s.start();
    await s.ship();
    expect(await s.push()).toBe("allow");
    s.git("switch", "-q", "-c", "ENG-2");
    // A host started with that run, on this branch.
    expect(await s.push({ session_id: "s-2" })).toContain(
      "this run's issue is ENG-1, and the branch gives ENG-2",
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
    const steps = [start("a"), finish("a")];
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
    expect(count([key("ENG-1"), start("a"), finish("a")], "ENG-1")).toEqual([
      1, 0,
    ]);
    expect(count([start("a"), key("ENG-1"), finish("a")], "ENG-1")).toEqual([
      0, 1,
    ]);
    expect(count([start("a"), finish("a"), key("ENG-1")], "ENG-1")).toEqual([
      0, 1,
    ]);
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
    const steps = [start("a"), finish("a")];
    expect(
      count(
        [key("ENG-1"), other, dispatch("d1"), failed, dispatch("d2"), ...steps],
        "ENG-1",
      ),
    ).toEqual([1, 0]);
    const early = { ...dispatch("d1"), at: "2026-12-12T08:00:00.000Z" };
    expect(
      count(
        [key("ENG-1"), other, early as RunEvent, dispatch("d2"), ...steps],
        "ENG-1",
      ),
    ).toEqual([1, 0]);
  });

  test("is read for the step a sender reports", () => {
    const events = [key("ENG-1"), start("a"), finish("a"), start("b")];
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

  test("agree, or the source the key doesn't list isn't asked", () => {
    expect(
      mismatch({ value: "ENG-1", source: BRANCH }, { branch: "ENG-1-x" }),
    ).toBeNull();
    expect(
      mismatch(
        { value: "ENG-1", source: "env:NODRAIL_ISSUE" },
        { env: "ENG-1", branch: "ENG-2" },
        ["env:NODRAIL_ISSUE"],
      ),
    ).toBeNull();
    // A value the branch never gave needs none from it.
    expect(
      mismatch({ value: "ENG-1", source: "brief:issue" }, { branch: "main" }),
    ).toBeNull();
  });

  test("disagree when any of them gives another, or the branch none now", () => {
    expect(
      mismatch(
        { value: "ENG-1", source: "env:NODRAIL_ISSUE" },
        { env: "ENG-1", branch: "ENG-2" },
      ),
    ).toContain("the branch gives ENG-2");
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
});
