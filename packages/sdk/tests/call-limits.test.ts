import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  releaseDispatchOutcome,
  releaseSubagentCalls,
  runLimitGate,
} from "../src/hook-run-limit.ts";
import { compilePolicies } from "../src/yaml.ts";
import { runLimitsOf } from "../src/policies.ts";

// Run limits that count calls (engine level 12), counted by the hook on
// this machine: which calls hold a slot, and when it is given back.

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);

const policy = (fields: string, level = 12) => {
  const compiled = compile(`- required_engine_version: ${level}
- run_limit: Two heavy suites at a time
  id: heavy
  max_active_runs: 2
  count: calls
${fields}`);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return compiled.document;
};

/** One slot, for one command's calls. */
function oneHeavy() {
  const one = compile(`- required_engine_version: 12
- run_limit: One heavy suite
  id: heavy
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }`);
  if (!one.ok) throw new Error(JSON.stringify(one.issues));
  return one.document;
}

function clone() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-calls-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (spawnSync("git", ["init", "--quiet"], { cwd: root }).status !== 0)
    throw new Error("could not initialize Git test repo");
  return root;
}

const event = (cwd: string, fields: Record<string, unknown>) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "s1",
    tool_use_id: "t1",
    cwd,
    tool_name: "Bash",
    tool_input: { command: "./heavy.sh" },
    ...fields,
  });

const at = (minutes: number) =>
  new Date(Date.parse("2026-01-01T00:00:00Z") + minutes * 60_000);

describe("compiling a limit that counts calls", () => {
  test("its matcher compiles as a rule's, and it needs engine level 12", () => {
    const document = policy(
      "  command: { list: heavy }\n- list: heavy\n  items: [./heavy.sh, pnpm test]",
    );
    const [limit] = runLimitsOf(document);
    expect(limit).toMatchObject({
      id: "heavy",
      count: "calls",
      across: "project",
    });
    expect(limit!.calls!.map((match) => match.resource)).toEqual(
      expect.arrayContaining([
        { kind: "command", match: "exact", value: "./heavy.sh" },
      ]),
    );
    const old = compile(`- required_engine_version: 11
- run_limit: Heavy
  max_active_runs: 1
  count: calls
  command: { prefix: pnpm test }`);
    expect(old.ok).toBe(false);
    expect(JSON.stringify(old)).toContain("required_engine_version: 12");
  });

  test("a matcher without count: calls, and calls without a matcher, are refused", () => {
    const cases = [
      ["  max_active_runs: 1\n  command: { prefix: x }", "set count: calls"],
      ["  max_active_runs: 1\n  count: calls", "says which"],
      [
        "  max_active_runs: 1\n  count: calls\n  across: environment\n  wait: 5\n  command: { prefix: x }",
        "wait",
      ],
      [
        "  max_active_runs: 1\n  count: calls\n  tool: shell",
        "needs operation, resource",
      ],
    ] as const;
    for (const [fields, said] of cases) {
      const compiled = compile(
        `- required_engine_version: 12\n- run_limit: L\n${fields}`,
      );
      expect(compiled.ok, fields).toBe(false);
      expect(JSON.stringify(compiled), fields).toContain(said);
    }
  });
});

describe("a limit that counts calls at the hook", () => {
  const place = (
    cwd: string,
    minutes = 0,
    document = policy("  command: { prefix: ./heavy.sh }"),
  ) => ({
    document,
    connected: false,
    env: { HOME: cwd },
    now: at(minutes),
    host: "claude-code",
  });

  test("two matching calls hold the slots, a third is denied naming the oldest holder, and an outcome frees one", () => {
    const cwd = clone();
    const first = runLimitGate(
      event(cwd, { session_id: "a", tool_use_id: "a1" }),
      place(cwd),
    );
    const second = runLimitGate(
      event(cwd, { session_id: "b", tool_use_id: "b1" }),
      place(cwd),
    );
    expect(first.refusal).toBeUndefined();
    expect(second.refusal).toBeUndefined();
    const third = runLimitGate(
      event(cwd, { session_id: "c", tool_use_id: "c1" }),
      place(cwd),
    );
    expect(third.refusal).toContain(
      "run limit heavy: 2 of 2 calls are active in project",
    );
    expect(third.refusal).toContain("given back when that call finishes");
    expect(third.denial).toMatchObject({
      kind: "run_limit",
      id: "heavy",
      active: 2,
      max: 2,
    });
    // Calls the matcher doesn't cover hold nothing and are never refused.
    expect(
      runLimitGate(
        event(cwd, {
          session_id: "c",
          tool_use_id: "c2",
          tool_input: { command: "ls" },
        }),
        place(cwd),
      ).refusal,
    ).toBeUndefined();
    // a1's outcome gives its slot back.
    releaseDispatchOutcome(
      {
        hook_event_name: "PostToolUse",
        session_id: "a",
        tool_use_id: "a1",
        cwd,
      },
      { env: { HOME: cwd }, document: place(cwd).document },
    );
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c3" }),
        place(cwd),
      ).refusal,
    ).toBeUndefined();
  });

  test("a failed call's outcome frees its slot too, and a chain holds one when any part matches", () => {
    const cwd = clone();
    runLimitGate(
      event(cwd, {
        session_id: "a",
        tool_use_id: "a1",
        tool_input: { command: "cd x && ./heavy.sh --all" },
      }),
      place(cwd),
    );
    runLimitGate(
      event(cwd, { session_id: "b", tool_use_id: "b1" }),
      place(cwd),
    );
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c1" }),
        place(cwd),
      ).refusal,
    ).toContain("2 of 2");
    releaseDispatchOutcome(
      {
        hook_event_name: "PostToolUseFailure",
        session_id: "a",
        tool_use_id: "a1",
        cwd,
      },
      { env: { HOME: cwd }, document: place(cwd).document },
    );
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c1" }),
        place(cwd),
      ).refusal,
    ).toBeUndefined();
  });

  test("a call whose outcome never comes holds its slot for 10 minutes, then it is free", () => {
    const cwd = clone();
    runLimitGate(
      event(cwd, { session_id: "a", tool_use_id: "a1" }),
      place(cwd),
    );
    runLimitGate(
      event(cwd, { session_id: "b", tool_use_id: "b1" }),
      place(cwd),
    );
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c1" }),
        place(cwd, 9),
      ).refusal,
    ).toContain("2 of 2");
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c1" }),
        place(cwd, 11),
      ).refusal,
    ).toBeUndefined();
  });

  test("on Codex a call's place ends with its session or after 10 minutes, never with a turn", () => {
    const cwd = clone();
    const here = (minutes: number) => ({
      ...place(cwd, minutes),
      document: oneHeavy(),
      host: "codex",
    });
    const asks = (session: string, minutes: number) =>
      runLimitGate(
        event(cwd, {
          session_id: session,
          tool_use_id: `${session}${minutes}`,
        }),
        here(minutes),
      ).refusal;
    const tell = (name: string) =>
      runLimitGate(
        JSON.stringify({ hook_event_name: name, session_id: "a", cwd }),
        here(1),
      );
    expect(asks("a", 0)).toBeUndefined();
    for (const name of ["Stop", "UserPromptSubmit"]) {
      tell(name);
      expect(asks("b", 2), name).toContain("1 of 1");
    }
    tell("SessionEnd");
    expect(asks("b", 3)).toBeUndefined();
    expect(asks("c", 12)).toContain("1 of 1");
    expect(asks("c", 14)).toBeUndefined();
  });

  test("the turn that made a call ends its place", () => {
    const cwd = clone();
    const document = place(cwd).document;
    runLimitGate(
      event(cwd, { session_id: "a", tool_use_id: "a1" }),
      place(cwd),
    );
    runLimitGate(
      event(cwd, { session_id: "b", tool_use_id: "b1" }),
      place(cwd),
    );
    runLimitGate(
      JSON.stringify({ hook_event_name: "Stop", session_id: "a", cwd }),
      { ...place(cwd), document },
    );
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c1" }),
        place(cwd),
      ).refusal,
    ).toBeUndefined();
  });

  test("a background call or one with no call id can't be counted, so it is blocked, or warned of with mode: warn", () => {
    const cwd = clone();
    const background = runLimitGate(
      event(cwd, {
        tool_input: { command: "./heavy.sh", run_in_background: true },
      }),
      place(cwd),
    );
    expect(background.refusal).toContain("background call has no outcome");
    const unnamed = runLimitGate(
      event(cwd, { tool_use_id: undefined }),
      place(cwd),
    );
    expect(unnamed.refusal).toContain("no stable session and tool call id");
    const warned = runLimitGate(
      event(cwd, {
        tool_input: { command: "./heavy.sh", run_in_background: true },
      }),
      place(cwd, 0, policy("  command: { prefix: ./heavy.sh }\n  mode: warn")),
    );
    expect(warned.refusal).toBeUndefined();
    expect(warned.warning).toContain("can't count this call");
  });

  test("a session's other activity never renews a call's lease: it runs out 10 minutes after the call", () => {
    const cwd = clone();
    for (const session of ["a", "b"])
      runLimitGate(
        event(cwd, { session_id: session, tool_use_id: `${session}1` }),
        place(cwd),
      );
    for (const minutes of [2, 5, 9])
      for (const session of ["a", "b"])
        runLimitGate(
          event(cwd, {
            session_id: session,
            tool_use_id: `${session}-ls-${minutes}`,
            tool_input: { command: "ls" },
          }),
          place(cwd, minutes),
        );
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c1" }),
        place(cwd, 9.5),
      ).refusal,
    ).toContain("2 of 2");
    expect(
      runLimitGate(
        event(cwd, { session_id: "c", tool_use_id: "c2" }),
        place(cwd, 10.5),
      ).refusal,
    ).toBeUndefined();
  });

  test("the main agent's turn end keeps a subagent's call; the subagent's stop gives it back", () => {
    const cwd = clone();
    const here = { ...place(cwd), document: oneHeavy() };
    const sub = (agent: string, id: string) =>
      runLimitGate(
        event(cwd, { session_id: "a", agent_id: agent, tool_use_id: id }),
        here,
      );
    expect(sub("sub1", "x1").refusal).toBeUndefined();
    for (const name of ["Stop", "UserPromptSubmit"])
      runLimitGate(
        JSON.stringify({ hook_event_name: name, session_id: "a", cwd }),
        here,
      );
    expect(sub("sub2", "x2").refusal).toContain("1 of 1");
    // Another subagent's stop gives back nothing of sub1's.
    releaseSubagentCalls(
      {
        hook_event_name: "SubagentStop",
        session_id: "a",
        agent_id: "sub2",
        cwd,
      },
      here.env,
    );
    expect(sub("sub2", "x3").refusal).toContain("1 of 1");
    releaseSubagentCalls(
      {
        hook_event_name: "SubagentStop",
        session_id: "a",
        agent_id: "sub1",
        cwd,
      },
      here.env,
    );
    expect(sub("sub2", "x4").refusal).toBeUndefined();
  });

  test("a command sent to the background with & is blocked; redirections are not", () => {
    const cwd = clone();
    for (const command of [
      "./heavy.sh &",
      "nohup ./heavy.sh &",
      "./heavy.sh & echo started",
    ])
      expect(
        runLimitGate(
          event(cwd, { tool_use_id: command, tool_input: { command } }),
          place(cwd),
        ).refusal,
      ).toContain("sent to the background with &");
    for (const command of ["./heavy.sh 2>&1", "./heavy.sh && echo ok"])
      expect(
        runLimitGate(
          event(cwd, { tool_use_id: command, tool_input: { command } }),
          place(cwd),
        ).refusal,
      ).toBeUndefined();
  });

  test("a call refused by a full limit takes no place, and a session's own calls each hold one", () => {
    const cwd = clone();
    runLimitGate(
      event(cwd, { session_id: "a", tool_use_id: "a1" }),
      place(cwd),
    );
    runLimitGate(
      event(cwd, { session_id: "a", tool_use_id: "a2" }),
      place(cwd),
    );
    expect(
      runLimitGate(
        event(cwd, { session_id: "a", tool_use_id: "a3" }),
        place(cwd),
      ).refusal,
    ).toContain("2 of 2");
    const store = JSON.parse(
      readFileSync(join(cwd, ".git", "nodrail", "leases.json"), "utf8"),
    );
    expect(store.leases).toHaveLength(2);
    expect(
      store.leases.every((lease: { kind?: string }) => lease.kind === "call"),
    ).toBe(true);
  });
});
