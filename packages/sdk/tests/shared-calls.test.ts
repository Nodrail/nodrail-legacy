// Run limits that count calls in a connected project: what the hook tells
// the control plane of a call and of what ends, what it makes of an answer
// that doesn't say the call was counted, and what it does without one. The
// control plane here is a stand-in that counts as the real one does.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { countedPlaces } from "../src/end-counted.ts";
import { hookCommand } from "../src/hook-command.ts";
import { readRun } from "../src/ledger.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

const ref = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 32);

const limit = (fields = "", id = "heavy") => `- run_limit: Limit ${id}
  id: ${id}
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }
${fields}`;
const POLICY = (...limits: string[]) => `- required_engine_version: 12
- rule: Run commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- rule: Never the live database
  tool: shell
  operation: command.run
  resource: { kind: command, match: exact, value: ./heavy.sh --live }
  effect: deny
${limits.join("")}`;
const MACHINE = limit("  across: machine\n", "here");

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const remove of cleanup.splice(0).reverse()) remove();
});

type Server = {
  /** A control plane from before it counted calls: silent about them. */
  old?: boolean;
  /** Counts the call, then loses the answer; or doesn't answer at all. */
  lost?: boolean;
  down?: boolean;
  /** Takes requests and never answers them. */
  hangs?: boolean;
  paused?: boolean;
  /** What the access check answers instead: its status and error code. */
  fails?: [status: number, code: string];
  /** The places held: each call's key. */
  held: Set<string>;
  /** Each access check's query. */
  asked: Record<string, string>[];
};

const refused = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    }),
  });

/** One slot, taken by each call's key, as the control plane keeps it. */
function count(state: Server, sent: Record<string, string>) {
  if (sent.ended === "call") state.held.delete(sent.call!);
  if (sent.ended === "turn" || sent.ended === "session") state.held.clear();
  const ids = sent.calls?.split(",").filter(Boolean) ?? [];
  if (!ids.length) return sent.calls === undefined ? {} : { calls_counted: [] };
  if (state.held.size && !state.held.has(sent.call!))
    return {
      run_limit: {
        id: ids[0],
        max: 1,
        active: 1,
        across: "project",
        count: "calls",
        holder: { run: "feat/a", idle_seconds: 5, expires_in_seconds: 500 },
      },
    };
  state.held.add(sent.call!);
  return { run_limit: null, calls_counted: ids };
}

const controlPlane = (state: Server, policy: string) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (state.down) throw refused();
    if (state.hangs)
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal!.reason as Error),
        );
      });
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/runtime/policy"))
      return Response.json({
        source: {
          text: policy,
          digest: createHash("sha256").update(policy).digest("hex"),
        },
      });
    if (!pathname.endsWith("/runtime/access")) return Response.json({});
    const sent = Object.fromEntries(searchParams);
    state.asked.push(sent);
    const counted = state.old || state.paused ? {} : count(state, sent);
    if (state.lost && sent.calls) throw refused();
    if (state.fails && sent.calls)
      return Response.json(
        {
          error: { code: state.fails[1], message: "Counted elsewhere. Retry." },
        },
        { status: state.fails[0] },
      );
    return Response.json({
      agent: "main",
      paused: !!state.paused,
      workspace: "example",
      environment: "dev",
      project_id: null,
      run_limit: null,
      ...counted,
    });
  });

type Event = Record<string, unknown>;

/** A connected clone and its hook, run in-process on `host`'s events. */
function connected(
  policy: string,
  { host, enforce = "on" }: { host?: string; enforce?: "on" | "watch" } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-shared-calls-"));
  cleanup.push(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 20 }),
  );
  cleanup.push(homeAt(root));
  const repo = join(root, "app");
  mkdirSync(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "git@github.com:acme/app.git"], {
    cwd: repo,
  });
  const file = writeHookConnection(repo, policy, enforce);
  const rules = join(repo, "rules.yaml");
  writeFileSync(rules, policy);
  const sender = join(root, "detached-sender.test.mjs");
  writeFileSync(sender, "");
  const compiled = compilePolicies([{ name: "rules.yaml", text: policy }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  let { document } = compiled;
  const state: Server = { held: new Set(), asked: [] };
  vi.stubGlobal("fetch", controlPlane(state, policy));
  const ledger = join(root, "runs");
  const env = {
    HOME: root,
    NODRAIL_LEDGER: ledger,
    NODRAIL_RUN: "shared",
    HOST_TOKEN: "test-token",
    NODRAIL_URL: HOOK_DESTINATION.url,
  };
  const send = async (event: Event) => {
    let stdout = "";
    let stderr = "";
    const code = await hookCommand(
      { values: { connect: file, host }, now: new Date(), paths: [rules] },
      {
        env,
        self: [sender],
        readStdin: async () => JSON.stringify({ cwd: repo, ...event }),
        write: (text) => {
          stdout += text;
        },
        writeError: (text) => {
          stderr += text;
        },
      },
      async () => ({
        document,
        policyDigest: createHash("sha256").update(policy).digest("hex"),
      }),
    );
    return { code, stdout, stderr, denied: stdout.includes('"deny"') };
  };
  /** A shell call starting in a session, or ending in its outcome. */
  const shell = (id: string, command = "./heavy.sh", event: Event = {}) =>
    send({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_use_id: id,
      tool_name: "Bash",
      tool_input: { command },
      ...event,
    });
  const outcome = (id: string, command?: string, event: Event = {}) =>
    shell(id, command, { hook_event_name: "PostToolUse", ...event });
  const last = () => state.asked.at(-1)!;
  return {
    state,
    send,
    shell,
    outcome,
    last,
    /** Another policy is applied here. */
    apply: (next: string) => {
      const applied = compilePolicies([{ name: "rules.yaml", text: next }]);
      if (!applied.ok) throw new Error(JSON.stringify(applied.issues));
      document = applied.document;
    },
    events: () => readRun(ledger, "shared"),
  };
}

describe("what the hook tells the control plane of a call", () => {
  test("the ids of the limits it matches, and nothing of what it runs", async () => {
    const { shell, last, state } = connected(POLICY(limit()));
    expect((await shell("c1", "./heavy.sh --shard 3")).denied).toBe(false);
    expect(last()).toMatchObject({ calls: "heavy", event: "PreToolUse" });
    expect(last().subagent).toBeUndefined();
    expect(JSON.stringify(state.asked)).not.toContain("shard");
    // One that matches none says so, so silence is never taken for it.
    await shell("c2", "ls");
    expect(last().calls).toBe("");
    await shell("c3", "ls", { agent_id: "agent-1", agent_type: "worker" });
    expect(last().subagent).toBe(ref("agent-1"));
  });

  test("nothing, when no limit counts calls there", async () => {
    const { shell, outcome, last, state } = connected(POLICY(MACHINE));
    await shell("c1");
    expect(last().calls).toBeUndefined();
    state.asked.length = 0;
    await outcome("c1");
    expect(state.asked).toEqual([]);
  });

  test("a call without an end the hook sees is refused and not asked for", async () => {
    const { shell, last, state } = connected(POLICY(limit()));
    const spoken = await shell("c1", "./heavy.sh &");
    expect(spoken.denied).toBe(true);
    expect(spoken.stdout).toContain("background");
    expect(last().calls).toBe("");
    expect(state.held.size).toBe(0);
  });
});

describe("what the hook makes of the answer", () => {
  test("a full limit denies the call, saying whose it is and how it frees", async () => {
    const { shell, outcome, state } = connected(POLICY(limit()));
    await shell("c1");
    const asked = state.asked.length;
    const full = await shell("c2");
    expect(full.denied).toBe(true);
    expect(full.stdout).toContain("run limit heavy: 1 of 1 calls are active");
    expect(full.stdout).toContain("given back when that call finishes");
    expect(full.stdout).not.toContain("leases release");
    // It took no place, so it gives none back.
    expect(state.asked.length).toBe(asked + 1);
    await outcome("c1");
    expect((await shell("c3")).denied).toBe(false);
  });

  test("one that doesn't say it counted the call is never taken to have", async () => {
    const { shell, state } = connected(POLICY(limit()));
    state.old = true;
    const silent = await shell("c1");
    expect(silent.denied).toBe(true);
    expect(silent.stdout).toContain("limit.calls");
    // Only what the limit covers.
    expect((await shell("c2", "ls")).denied).toBe(false);
    const warns = connected(POLICY(limit("  mode: warn\n")));
    warns.state.old = true;
    const warned = await warns.shell("c1");
    expect(warned.denied).toBe(false);
    expect(warned.stderr).toContain("limit.calls");
  });

  test("a place whose answer was lost is given back, as the call is denied", async () => {
    const { shell, last, state } = connected(POLICY(limit()));
    state.lost = true;
    expect((await shell("c1")).denied).toBe(true);
    expect(last()).toMatchObject({ ended: "call" });
    expect(state.held.size).toBe(0);
  });

  test("a call counted there and denied here gives its place back", async () => {
    const { shell, state } = connected(POLICY(limit()));
    expect((await shell("c1", "./heavy.sh --live")).denied).toBe(true);
    expect(state.asked).toHaveLength(2);
    expect(state.held.size).toBe(0);
  });

  test("a call whose decision fails after it was counted gives its place back", async () => {
    const compiled = compilePolicies([
      { name: "rules.yaml", text: POLICY(limit()) },
    ]);
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const stdin = JSON.stringify({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_use_id: "c1",
      tool_name: "Bash",
      tool_input: { command: "./heavy.sh" },
    });
    const told: unknown[] = [];
    const places = countedPlaces(
      { stdin, copilot: null },
      {
        document: compiled.document,
        host: "claude-code",
        now: new Date(),
        connected: true,
        access: async (event) => told.push(JSON.parse(event)),
      },
    );
    const failing = () => Promise.reject(new Error("no disk"));
    await expect(places.keptUnless(failing)).rejects.toThrow("no disk");
    expect(told).toEqual([]);
    places.held(stdin);
    await expect(places.keptUnless(failing)).rejects.toThrow("no disk");
    expect(told).toMatchObject([
      { hook_event_name: "PostToolUseFailure", tool_use_id: "c1" },
    ]);
  });

  test.each(["", "  unreachable: allow\n"])(
    "a busy limit denies the call, as the control plane did answer (%j)",
    async (fields) => {
      const { shell, state, events } = connected(POLICY(limit(fields)));
      await shell("c0", "ls");
      state.fails = [409, "LIMIT_BUSY"];
      const denied = await shell("c1");
      expect(denied.denied).toBe(true);
      expect(denied.stdout).toContain("Counted elsewhere. Retry.");
      expect(events().some(({ type }) => type === "run.unreachable")).toBe(
        false,
      );
    },
  );

  test("a paused agent's call is refused for the pause", async () => {
    const { shell, state } = connected(POLICY(limit()));
    state.paused = true;
    const { denied, stdout } = await shell("c1");
    expect(denied).toBe(true);
    expect(stdout).toContain("paused");
    expect(stdout).not.toContain("limit.calls");
  });
});

describe("what the hook says has ended", () => {
  const session = { session_id: "s1" };
  const sent = async (host: string | undefined, event: Event) => {
    const { shell, send, state } = connected(POLICY(limit()), { host });
    await shell("c1");
    state.asked.length = 0;
    await send({ ...session, ...event });
    return state.asked.map(({ ended, subagent }) => ({ ended, subagent }));
  };
  const call = {
    tool_use_id: "c1",
    tool_name: "Bash",
    tool_input: { command: "./heavy.sh" },
  };

  test.each([
    ["PostToolUse", call, "call"],
    ["PostToolUseFailure", call, "call"],
    ["Stop", {}, "turn"],
    ["UserPromptSubmit", {}, "turn"],
    ["SessionStart", { source: "resume" }, "turn"],
    ["SessionStart", { source: "compact" }, undefined],
    ["SessionEnd", {}, "session"],
    ["SubagentStop", { agent_id: "a1", agent_type: "worker" }, "subagent"],
  ])("Claude Code's %s %j", async (name, fields, ended) => {
    expect(await sent(undefined, { hook_event_name: name, ...fields })).toEqual(
      [{ ended, ...(ended === "subagent" ? { subagent: ref("a1") } : {}) }],
    );
  });

  // A Codex command that outlives its call's wait runs on past the turn.
  test.each([
    ["PostToolUse", call, "call"],
    ["Stop", {}, undefined],
    ["UserPromptSubmit", {}, undefined],
    ["SessionStart", { source: "resume" }, undefined],
    [
      "SubagentStop",
      { agent_id: "a1", agent_type: "worker", last_assistant_message: "Done." },
      undefined,
    ],
  ])("Codex's %s %j", async (name, fields, ended) => {
    const said = await sent("codex", { hook_event_name: name, ...fields });
    expect(said.map((each) => each.ended)).toEqual([ended]);
  });

  test("a call another hook rewrote before it ran", async () => {
    const { shell, outcome, state } = connected(POLICY(limit()));
    await shell("c1");
    // Claude Code's outcome carries the command as it ran.
    await outcome("c1", "env CI=1 nice ./heavy.sh");
    expect(state.held.size).toBe(0);
  });

  test("a call the limit no longer matches, as a policy was applied meanwhile", async () => {
    const { shell, outcome, state, apply } = connected(POLICY(limit()));
    await shell("c1");
    apply(POLICY(limit().replace("./heavy.sh", "./other.sh")));
    await outcome("c1");
    expect(state.held.size).toBe(0);
  });

  test("a control plane that hangs holds up an outcome for a second at most", async () => {
    const { shell, outcome, state } = connected(POLICY(limit()));
    await shell("c1", "ls");
    state.hangs = true;
    const began = performance.now();
    await outcome("c1", "ls");
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  test("an outcome says nothing of what ran, whether or not it held a place", async () => {
    const { shell, outcome, state } = connected(POLICY(limit()));
    await shell("c1", "ls secret-folder");
    state.asked.length = 0;
    await outcome("c1", "ls secret-folder");
    expect(state.asked).toMatchObject([{ ended: "call" }]);
    expect(JSON.stringify(state.asked)).not.toContain("secret-folder");
  });

  test("Copilot's call takes a place and its result gives it back", async () => {
    const { send, state } = connected(POLICY(limit()), { host: "copilot" });
    const call = {
      sessionId: "s1",
      toolCallId: "c1",
      toolName: "bash",
      toolArgs: JSON.stringify({ command: "./heavy.sh" }),
    };
    expect((await send(call)).denied).toBe(false);
    expect(state.held.size).toBe(1);
    expect((await send({ ...call, toolCallId: "c2" })).denied).toBe(true);
    await send({
      ...call,
      toolResult: { resultType: "success", textResultForLlm: "ok" },
    });
    expect(state.held.size).toBe(0);
  });
});

describe("a limit across the machine in a connected project", () => {
  test("is counted by the hook, and refuses before a place is asked for", async () => {
    const { shell, outcome, state, last } = connected(
      POLICY(
        limit("  max_active_runs: 5\n").replace("  max_active_runs: 1\n", ""),
        MACHINE,
      ),
    );
    expect((await shell("c1")).denied).toBe(false);
    expect(last().calls).toBe("heavy");
    const full = await shell("c2");
    expect(full.denied).toBe(true);
    expect(full.stdout).toContain("run limit here");
    expect(last().calls).toBe("");
    expect(state.held.size).toBe(1);
    await outcome("c1");
    expect((await shell("c3")).denied).toBe(false);
  });

  test("is still counted while the control plane is down", async () => {
    const { shell, outcome, state } = connected(
      POLICY(
        MACHINE,
        `- run_limit: Runs
  id: runs
  max_active_runs: 9
  across: environment
  unreachable: allow
`,
      ),
    );
    await shell("c0", "ls");
    state.down = true;
    expect((await shell("c1")).denied).toBe(false);
    const full = await shell("c2");
    expect(full.denied).toBe(true);
    expect(full.stdout).toContain("run limit here");
    await outcome("c1");
    expect((await shell("c3")).denied).toBe(false);
  });
});

describe("a control plane that doesn't answer", () => {
  test("denies the calls the limit covers, unless it says unreachable: allow", async () => {
    const { shell, state } = connected(POLICY(limit()));
    await shell("c0", "ls");
    state.down = true;
    expect((await shell("c1")).denied).toBe(true);
  });

  test("goes ahead past one that allows it, recorded, and asks nothing of other calls", async () => {
    const { shell, state, events } = connected(
      POLICY(
        limit("  unreachable: allow\n"),
        limit("", "strict").replace("./heavy.sh", "./strict.sh"),
      ),
    );
    await shell("c0", "ls");
    state.down = true;
    expect((await shell("c1")).denied).toBe(false);
    expect((await shell("c2", "ls")).denied).toBe(false);
    const strict = await shell("c3", "./strict.sh");
    expect(strict.denied).toBe(true);
    expect(strict.stdout).toContain("run limit strict can't be counted");
    expect(
      events().flatMap((event) =>
        event.type === "run.unreachable" ? [event.entries] : [],
      ),
    ).toEqual([["heavy"], []]);
  });
});

test("what the hook refuses itself it refuses in an outage too", async () => {
  const { shell, state } = connected(POLICY(limit("  unreachable: allow\n")));
  await shell("c0", "ls");
  state.down = true;
  expect((await shell("c1")).denied).toBe(false);
  const background = await shell("c2", "./heavy.sh &");
  expect(background.denied).toBe(true);
  expect(background.stdout).toContain("background");
});

describe("audit mode", () => {
  const watched = (
    events: ReturnType<ReturnType<typeof connected>["events"]>,
  ) =>
    events.flatMap((event) =>
      event.type === "run.watched" ? [event.reason] : [],
    );

  test("a full shared limit holds nothing back, and is recorded", async () => {
    const { shell, events, state } = connected(POLICY(limit()), {
      enforce: "watch",
    });
    await shell("c1");
    expect((await shell("c2")).denied).toBe(false);
    expect(watched(events())).toEqual(["limit"]);
    // It counts what enforcement would: the call past it holds no place.
    expect(state.held.size).toBe(1);
  });

  test("a call the rules would have denied gives its place back", async () => {
    const { shell, events, state } = connected(POLICY(limit()), {
      enforce: "watch",
    });
    expect((await shell("c1", "./heavy.sh --live")).denied).toBe(false);
    expect(watched(events())).toEqual(["rule"]);
    expect(state.held.size).toBe(0);
  });

  test("a control plane that doesn't count calls is recorded, not trusted", async () => {
    const { shell, events, state } = connected(POLICY(limit()), {
      enforce: "watch",
    });
    state.old = true;
    expect((await shell("c1")).denied).toBe(false);
    expect(watched(events())).toEqual(["limit"]);
  });
});
