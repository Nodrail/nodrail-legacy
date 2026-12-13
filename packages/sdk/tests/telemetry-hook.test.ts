// Telemetry budgets in the hook (M2): before a session, a subagent or a call
// starts, a connected hook asks the control plane where they stand, and
// denies further work once one is used up, or a subagent on a lever's model
// once it is past the lever's share. Without a control plane, every call
// they cover is denied.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { forgetStandings } from "../src/hook-budget-standing.ts";
import { hookCommand } from "../src/hook-command.ts";
import { runRef } from "../src/reporting-spans.ts";
import { callPlaces, placeCall } from "../src/run-key.ts";
import { sessionRef } from "../src/session-ref.ts";
import type { TelemetryBudgetStanding } from "../src/telemetry-budget.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

const RULES = `- required_engine_version: 6
- budget: Run spend
  id: run-spend
  spend: { source: telemetry }
  limit: 2000
  per: run
  across: run
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
`;

const EXHAUSTED =
  "Nodrail: budget run-spend used $20.13 of $20.00 this run (measured by telemetry, about a minute behind). Further work in this run is denied.";
const LEVER =
  "Nodrail: budget run-spend is past 50 %: subagents on claude-opus-* are denied; start it on another model.";

const standing = (
  state: TelemetryBudgetStanding["state"],
  used = state === "exhausted" ? 2013 : state === "lever" ? 1200 : 10,
): TelemetryBudgetStanding => ({
  id: "run-spend",
  name: "Run spend",
  unit: "usd_cents",
  used,
  limit: 2000,
  state,
  window: { per: "run", across: "run", endsAt: null },
  measuredThrough: "2026-11-28T10:00:00.000Z",
  ...(state === "lever"
    ? { lever: { model: "claude-opus-*", atPercent: 50 } }
    : {}),
});

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  forgetStandings();
  for (const remove of cleanup.splice(0).reverse()) remove();
});

const bash = { tool_name: "Bash", tool_input: { command: "ls" } };
const agent = (input: Record<string, unknown>) => ({
  tool_name: "Agent",
  tool_input: { description: "d", prompt: "go", ...input },
});

/** A project whose hook runs the rules above, connected or reporting only. */
function setup(
  mode: "on" | "watch" | null,
  extra: Record<string, string> = {},
) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-telemetry-budget-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cleanup.push(homeAt(root));
  const file = writeHookConnection(root, RULES, mode ?? undefined);
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, RULES);
  writeFileSync(join(root, "sender.test.mjs"), "");
  const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  const policy = {
    document: compiled.document,
    policyDigest: createHash("sha256").update(RULES).digest("hex"),
  };
  const io = (stdin: object, out: string[], err: string[]) => ({
    env: {
      NODRAIL_LEDGER: join(root, "runs"),
      NODRAIL_RUN: "shared",
      HOST_TOKEN: "test-token",
      NODRAIL_URL: HOOK_DESTINATION.url,
      CLAUDE_PROJECT_DIR: root,
      ...extra,
    },
    self: [join(root, "sender.test.mjs")],
    readStdin: async () => JSON.stringify(stdin),
    write: (text: string) => void out.push(text),
    writeError: (text: string) => void err.push(text),
  });
  /** The hook's answer to one event of the session, in this project. */
  const run = async (input: Record<string, unknown>, event = "PreToolUse") => {
    const [out, err]: string[][] = [[], []];
    const stdin = {
      session_id: "s1",
      tool_use_id: `t-${Math.random()}`,
      cwd: root,
      hook_event_name: event,
      ...input,
    };
    const values = mode ? { connect: file } : { report: file };
    const code = await hookCommand(
      {
        values: { ...values, unmatched: "allow" },
        now: new Date(),
        paths: [rules],
      },
      io(stdin, out, err),
      async () => policy,
    );
    return { code, stdout: out.join(""), stderr: err.join("") };
  };
  return { run, root, policyDigest: policy.policyDigest };
}

/** The control plane: the policy, access, and the standing it is given. */
function controlPlane(
  policyDigest: string,
  answer: () => Response | Promise<Response>,
) {
  const send = vi.fn((url: string) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/policy"))
      return Response.json({ source: { text: RULES, digest: policyDigest } });
    if (path.endsWith("/access"))
      return Response.json({
        agent: "host-test",
        paused: false,
        workspace: "example",
        environment: "dev",
        project_id: null,
      });
    if (path.endsWith("/budgets/standing")) return answer();
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", send);
  const standings = () =>
    send.mock.calls
      .map(([url]) => new URL(url))
      .filter((url) => url.pathname === "/api/v1/runtime/budgets/standing");
  return { send, standings };
}

/**
 * A control plane that says a lever is passed whenever a subagent's model
 * is declared, whatever it is: the hook still judges whether the lever
 * names that model.
 */
function leverForAnyModel(policyDigest: string) {
  const plane = controlPlane(policyDigest, () => {
    const [last] = plane.standings().slice(-1);
    return Response.json({
      budgets: [standing(last?.searchParams.get("model") ? "lever" : "ok")],
    });
  });
  return plane;
}

const denied = (stdout: string) =>
  JSON.parse(stdout).hookSpecificOutput as {
    permissionDecision: string;
    permissionDecisionReason: string;
  };

/** A connected project whose budgets all stand within their limits. */
function connectedWithin() {
  const { run, policyDigest } = setup("on");
  const plane = controlPlane(policyDigest, () =>
    Response.json({ budgets: [standing("ok")] }),
  );
  return { run, plane };
}

describe("connected: the control plane says where telemetry budgets stand", () => {
  test("a call goes ahead while every budget is within its limit", async () => {
    const { run, plane } = connectedWithin();
    expect(await run(bash)).toEqual({ code: 0, stdout: "", stderr: "" });
    const [asked] = plane.standings();
    // The run by its key's hash: a URL ends up in access logs.
    expect(Object.fromEntries(asked!.searchParams)).toEqual({
      run_ref: runRef("shared"),
      session: sessionRef("s1"),
    });
    const [, init] = plane.send.mock.calls.find(([url]) =>
      url.includes("/standing"),
    ) as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get("authorization")).toBe(
      "Bearer test-token",
    );
  });

  test("a session in two runs is asked about both, in its own project too", async () => {
    const { run, root, policyDigest } = setup("on", { NODRAIL_RUN: "" });
    const env = { NODRAIL_LEDGER: join(root, "runs") };
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    git("init", "--quiet", "-b", "work");
    git(
      ...["-c", "user.name=t", "-c", "user.email=t@example.test"],
      ...["commit", "--quiet", "--allow-empty", "-m", "a"],
    );
    // Its first call runs elsewhere and is counted in the project's run too;
    // then the session goes on in the project.
    const { work } = callPlaces(
      placeCall({ cwd: tmpdir(), session_id: "s1" }, { project: root }, env),
      env,
    );
    const elsewhere = runRef(work.run!);
    const plane = controlPlane(policyDigest, () => {
      const [last] = plane.standings().slice(-1);
      const spent = [...last!.searchParams.values()].includes(elsewhere);
      return Response.json({ budgets: [standing(spent ? "exhausted" : "ok")] });
    });
    expect(denied((await run(bash)).stdout).permissionDecisionReason).toBe(
      EXHAUSTED,
    );
    expect(plane.standings()).toHaveLength(2);
  });

  test("once a budget is used up, every further call is denied with its standing", async () => {
    const { run, policyDigest } = setup("on");
    controlPlane(policyDigest, () =>
      Response.json({ budgets: [standing("exhausted")] }),
    );
    const result = await run(bash);
    expect(result.code).toBe(0);
    expect(denied(result.stdout)).toEqual(
      expect.objectContaining({
        permissionDecision: "deny",
        permissionDecisionReason: EXHAUSTED,
      }),
    );
    // Starting a subagent is further work too.
    forgetStandings();
    const started = await run(agent({ subagent_type: "reviewer" }));
    expect(denied(started.stdout).permissionDecisionReason).toBe(EXHAUSTED);
  });

  test("a subagent on a lever's model is denied past its share; the main agent goes on", async () => {
    const { run, policyDigest } = setup("on");
    const plane = leverForAnyModel(policyDigest);
    const started = await run(
      agent({ subagent_type: "reviewer", model: "claude-opus-4-1" }),
    );
    expect(denied(started.stdout).permissionDecisionReason).toBe(LEVER);
    expect(plane.standings()[0]?.searchParams.get("model")).toBe(
      "claude-opus-4-1",
    );
    expect(await run(bash)).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(plane.standings()[1]?.searchParams.has("model")).toBe(false);
  });

  test("the declared model comes from the subagent's definition when the call names none", async () => {
    const { run, root, policyDigest } = setup("on");
    mkdirSync(join(root, ".claude", "agents"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "agents", "reviewer.md"),
      "---\nname: reviewer\nmodel: claude-opus-4-1\n---\nReview.\n",
    );
    writeFileSync(
      join(root, ".claude", "agents", "helper.md"),
      "---\nname: helper\nmodel: inherit\n---\nHelp.\n",
    );
    const plane = controlPlane(policyDigest, () =>
      Response.json({ budgets: [standing("lever")] }),
    );
    const reviewer = await run(agent({ subagent_type: "reviewer" }));
    expect(denied(reviewer.stdout).permissionDecisionReason).toBe(LEVER);
    expect(plane.standings()[0]?.searchParams.get("model")).toBe(
      "claude-opus-4-1",
    );
    // `inherit` matches no lever: the subagent starts.
    forgetStandings();
    expect((await run(agent({ subagent_type: "helper" }))).stdout).toBe("");
    expect(plane.standings()[1]?.searchParams.has("model")).toBe(false);
    // A type that can't name a file is never read from disk.
    forgetStandings();
    expect((await run(agent({ subagent_type: "../reviewer" }))).stdout).toBe(
      "",
    );
  });

  test("Claude Code's model aliases match the lever of their family, in the call and in a definition", async () => {
    const { run, root, policyDigest } = setup("on");
    const plane = leverForAnyModel(policyDigest);
    for (const model of ["opus", "opus[1m]", "opusplan"]) {
      forgetStandings();
      const started = await run(agent({ subagent_type: "x", model }));
      expect(denied(started.stdout).permissionDecisionReason).toBe(LEVER);
      expect(plane.standings().at(-1)?.searchParams.get("model")).toBe(model);
    }
    for (const model of ["sonnet", "haiku"]) {
      forgetStandings();
      expect((await run(agent({ subagent_type: "x", model }))).stdout).toBe("");
    }
    mkdirSync(join(root, ".claude", "agents"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "agents", "planner.md"),
      "---\nname: planner\nmodel: opus\n---\nPlan.\n",
    );
    forgetStandings();
    const planner = await run(agent({ subagent_type: "planner" }));
    expect(denied(planner.stdout).permissionDecisionReason).toBe(LEVER);
  });

  test("a definition in the person's own ~/.claude/agents declares the model too; the project's comes first", async () => {
    const home = mkdtempSync(join(tmpdir(), "nodrail-telemetry-home-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const { run, root, policyDigest } = setup("on", { HOME: home });
    const plane = leverForAnyModel(policyDigest);
    mkdirSync(join(home, ".claude", "agents"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "agents", "critic.md"),
      "---\nname: critic\nmodel: opus\n---\nCriticize.\n",
    );
    const critic = await run(agent({ subagent_type: "critic" }));
    expect(denied(critic.stdout).permissionDecisionReason).toBe(LEVER);
    expect(plane.standings().at(-1)?.searchParams.get("model")).toBe("opus");
    // The project's definition of the same type wins, as Claude Code's does.
    mkdirSync(join(root, ".claude", "agents"), { recursive: true });
    writeFileSync(
      join(root, ".claude", "agents", "critic.md"),
      "---\nname: critic\nmodel: sonnet\n---\nCriticize.\n",
    );
    forgetStandings();
    expect((await run(agent({ subagent_type: "critic" }))).stdout).toBe("");
    expect(plane.standings().at(-1)?.searchParams.get("model")).toBe("sonnet");
  });

  test("an answer is reused for ten seconds per run, never written to disk", async () => {
    const { run, plane } = connectedWithin();
    await run(bash);
    await run(bash);
    expect(plane.standings()).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 11_000, toFake: ["Date"] });
    try {
      await run(bash);
    } finally {
      vi.useRealTimers();
    }
    expect(plane.standings()).toHaveLength(2);
  });

  test("when the control plane can't say, the call is blocked", async () => {
    const { run, policyDigest } = setup("on");
    controlPlane(policyDigest, () => new Response(null, { status: 503 }));
    expect(denied((await run(bash)).stdout).permissionDecisionReason).toBe(
      "Nodrail: the control plane could not say where this run's telemetry budgets stand, so this action is blocked. Retry once it is reachable.",
    );
    forgetStandings();
    controlPlane(policyDigest, () => Response.json({ budgets: "nope" }));
    expect(denied((await run(bash)).stdout).permissionDecision).toBe("deny");
  });

  test("a subagent or session can't be refused as it starts: it is told", async () => {
    const { run, policyDigest } = setup("on");
    controlPlane(policyDigest, () =>
      Response.json({ budgets: [standing("exhausted")] }),
    );
    for (const event of ["SubagentStart", "SessionStart"]) {
      forgetStandings();
      const told = await run({ agent_id: "a1", agent_type: "reviewer" }, event);
      expect(told.code).toBe(0);
      expect(JSON.parse(told.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: EXHAUSTED,
        },
      });
    }
    forgetStandings();
    controlPlane(policyDigest, () =>
      Response.json({ budgets: [standing("ok")] }),
    );
    expect((await run({}, "SessionStart")).stdout).toBe("");
  });

  test("watched, nothing is denied, so nothing is asked", async () => {
    const { run, policyDigest } = setup("watch");
    const plane = controlPlane(policyDigest, () =>
      Response.json({ budgets: [standing("exhausted")] }),
    );
    expect((await run(bash)).stdout).toBe("");
    expect(plane.standings()).toHaveLength(0);
  });
});

test("without a control plane, every call a telemetry budget covers is denied", async () => {
  const { run } = setup(null);
  const send = vi.fn((_url: string) => new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", send);
  expect(denied((await run(bash)).stdout).permissionDecisionReason).toBe(
    "Nodrail: budget run-spend is measured by telemetry: telemetry budgets are enforced only on a control-plane-managed connection.",
  );
  expect(
    send.mock.calls.some(([url]) => String(url).includes("/standing")),
  ).toBe(false);
});
