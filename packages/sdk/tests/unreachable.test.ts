// What a connected hook does when the control plane can't answer: blocks,
// unless the entries the call needs are marked `unreachable: allow` (engine
// level 11). Stops and pauses can't be: a call goes ahead only within the
// grace of an answer that said its run and agent go ahead.
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { HANDBACK_ACTION } from "../src/hook-runs";
import { hookCommand } from "../src/hook-command.ts";
import {
  ask,
  BREAKER_MS,
  OPEN_TIMEOUT_MS,
  reachFile,
  reachOf,
  reachRef,
  STOP_GRACE_MS,
  Unanswered,
} from "../src/hook-unreachable.ts";
import { STANDING_REUSE_MS } from "../src/hook-budget-standing.ts";
import { readRun } from "../src/ledger.ts";
import { permissionChanges } from "../src/permission-changes.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

/** The runs' locks taken, in order. */
const locks = vi.hoisted(() => [] as string[]);
vi.mock("../src/local-lock.ts", async (original) => {
  const real = await original<typeof import("../src/local-lock.ts")>();
  return {
    ...real,
    withProcessLock: ((path: string, ...rest: [never]) => {
      if (path.endsWith(".jsonl.lock")) locks.push(path);
      return real.withProcessLock(path, ...rest);
    }) as typeof real.withProcessLock,
  };
});

/** An event type the ledger can't take, as when the disk is full. */
const ledger = vi.hoisted(() => ({ fails: null as string | null }));
vi.mock("../src/ledger.ts", async (original) => {
  const real = await original<typeof import("../src/ledger.ts")>();
  const record: typeof real.record = (directory, run, event) => {
    if (event.type === ledger.fails) throw new Error("no space left");
    real.record(directory, run, event);
  };
  return { ...real, record };
});

const rule = `- rule: Publish
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  effect: allow
`;
const budget = (unreachable = "") => `- budget: Shared publishing
  id: daily
  count: { tool: outbox, operation: publish }
  limit: 5
  per: day
  timezone: UTC
  across: environment
${unreachable}`;
const limit = (unreachable = "") => `- run_limit: Two runs
  id: two-runs
  max_active_runs: 2
  across: environment
${unreachable}`;

/** A shared budget and a run limit that both go ahead unanswered. */
const ALLOWED = `- required_engine_version: 11
${rule}${budget("  unreachable: allow\n")}${limit("  unreachable: allow\n")}`;
/** Only the run limit goes ahead unanswered: the budget still blocks. */
const BUDGET_HOLDS = `- required_engine_version: 11
${rule}${budget()}${limit("  unreachable: allow\n")}`;
/** Only the budget goes ahead unanswered: the run limit still blocks. */
const LIMIT_HOLDS = `- required_engine_version: 11
${rule}${budget("  unreachable: allow\n")}${limit()}`;
/** The run limit only warns, so it needn't say allow; the budget does. */
const LIMIT_WARNS = `- required_engine_version: 11
${rule}${budget("  unreachable: allow\n")}${limit("  mode: warn\n")}`;
/** A telemetry budget that goes ahead unanswered, and nothing else. */
const TELEMETRY = `- required_engine_version: 11
${rule}- budget: Run spend
  id: run-spend
  spend: { source: telemetry }
  limit: 2000
  per: run
  across: run
  unreachable: allow
`;
/** Every shared entry goes ahead unanswered; the call also needs an approval. */
const EVIDENCE_HOLDS = `- required_engine_version: 13
- contracts:
    keys:
      issue: { from: [env:ISSUE], share: cloud }
    shapes:
      approval: { properties: { status: { values: [approved], report: true } } }
    evidence:
      approval:
        shape: approval
        subject: key.issue
        producers: [{ class: externally-verified, verifier: ci }]
${rule}- gate: Approved
  id: approved
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  requires:
    - { evidence: approval, authority: externally-verified, subject: key.issue }
  otherwise: deny
${budget("  unreachable: allow\n")}${limit("  unreachable: allow\n")}`;
/** Today's policy: nothing goes ahead unanswered. */
const DEFAULT = `- required_engine_version: 6
${rule}${budget()}${limit()}`;

const compile = (text: string) => {
  const result = compilePolicies([{ name: "rules.yaml", text }]);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const remove of cleanup.splice(0).reverse()) remove();
});

const call = {
  tool_name: "mcp__outbox__publish",
  tool_input: { message: "hello" },
  session_id: "s1",
};

const clear = {
  agent: "main",
  paused: false,
  workspace: "example",
  environment: "dev",
  project_id: null,
};

/** What fetch throws when nothing listens: no connection. */
const refused = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    }),
  });

/** Never answers: aborted by the request's own time limit. */
const hang = (init: RequestInit) => {
  const started = performance.now();
  return new Promise<Response>((_, reject) =>
    init.signal?.addEventListener("abort", () => {
      waits.push(performance.now() - started);
      reject(init.signal?.reason);
    }),
  );
};
/** How long each hung request waited for its time limit, in order. */
const waits: number[] = [];

type Down = false | "timeout" | 503;
/** What the control plane does: `up` for all of it, the rest per request. */
type State = {
  up: true | Down;
  stopped?: boolean;
  paused?: boolean;
  /** Only the access check goes unanswered. */
  accessDown?: boolean;
  /** The access check answers with this instead. */
  access?: () => Response;
  policy?: () => Response;
  reserve?: Down;
  start?: Down;
  standing?: Down;
  /** A started budget's lease runs out before the call is answered. */
  expires?: boolean;
  /** The evidence status only; met when it answers. */
  evidence?: Down;
  /** It answers that nothing was sent for the key. */
  noEvidence?: boolean;
};

function answer(down: Down, init: RequestInit) {
  if (down === "timeout") return hang(init);
  if (down === 503) return new Response("down", { status: 503 });
  throw refused();
}

/** The access check's answer: clear, paused or stopped, as `state` says. */
function accessAnswer(state: State) {
  return Response.json({
    ...clear,
    ...(state.paused ? { paused: true, paused_agents: ["main"] } : {}),
    ...(state.stopped
      ? {
          run_stopped: {
            at: new Date().toISOString(),
            reason: "a person stopped it",
            by: "person",
          },
        }
      : {}),
  });
}

/** A control plane that answers, or one that doesn't, as `state` says. */
function server(state: State, asked: string[], policy: string) {
  return vi.fn(async (url: string, init: RequestInit) => {
    asked.push(new URL(url).pathname);
    if (state.up !== true) return answer(state.up, init);
    if (url.endsWith("/runtime/policy"))
      return (
        state.policy?.() ??
        Response.json({
          source: {
            text: policy,
            digest: createHash("sha256").update(policy).digest("hex"),
          },
        })
      );
    const down = (
      [
        ["/runtime/access", state.accessDown ? false : undefined],
        ["/budgets/standing", state.standing],
        ["/budgets/reserve", state.reserve],
        ["/budgets/start", state.start],
        ["/evidence/status", state.evidence],
      ] as const
    ).find(([path, how]) => url.includes(path) && how !== undefined);
    if (down) return answer(down[1]!, init);
    if (url.includes("/evidence/status"))
      return Response.json({
        ...(state.noEvidence
          ? {
              met: false,
              reason_code: "no_event",
              event_id: null,
              verifier: null,
              received_at: null,
            }
          : {
              met: true,
              reason_code: "met",
              event_id: "e1",
              verifier: { name: "ci", revoked_at: null },
              received_at: new Date().toISOString(),
            }),
        feature: "evidence.keyed",
      });
    if (url.includes("/runtime/access") && state.access) return state.access();
    if (url.includes("/budgets/standing"))
      return Response.json({ budgets: [] });
    if (url.includes("/runtime/access")) return accessAnswer(state);
    const until = new Date(Date.now() + 5_000).toISOString();
    if (url.endsWith("/reserve"))
      return Response.json({
        expires_at: until,
        limits: [
          {
            id: "daily",
            name: "Shared publishing",
            label: "enforced-allowance",
            unit: "calls",
            limit: 5,
            used: 0,
            reserved: 0,
            unknown: 0,
            unread: 0,
            amount: 1,
            state: "ok",
            effect: "deny",
            resets: null,
          },
        ],
      });
    return Response.json({
      claim_id: JSON.parse(init.body as string).claim_id,
      expires_at: until,
      started_at: new Date(
        state.expires ? Date.parse(until) - 1 : Date.now(),
      ).toISOString(),
    });
  });
}

/** `policy` is what the lock pins; `local`, what the rule file says now. */
function setup(policy: string, local = policy) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-unreachable-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cleanup.push(homeAt(root));
  const file = writeHookConnection(root, policy, "on");
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, local);
  writeFileSync(join(root, "detached-sender.test.mjs"), "");
  const document = compile(local);
  const policyDigest = createHash("sha256").update(local).digest("hex");
  const ledger = join(root, "runs");
  const env = {
    NODRAIL_LEDGER: ledger,
    NODRAIL_RUN: "shared",
    ISSUE: "ENG-1",
    HOST_TOKEN: "test-token",
    NODRAIL_URL: HOOK_DESTINATION.url,
  };
  let n = 0;
  const run = async (
    input: Record<string, unknown> = call,
    host?: "copilot",
  ) => {
    n += 1;
    let stdout = "";
    let stderr = "";
    const code = await hookCommand(
      { values: { connect: file, host }, now: new Date(), paths: [rules] },
      {
        env,
        self: [join(root, "detached-sender.test.mjs")],
        readStdin: async () =>
          JSON.stringify({
            ...input,
            ...(host
              ? { toolCallId: `t${n}`, sessionId: "s1" }
              : { tool_use_id: `t${n}`, hook_event_name: "PreToolUse" }),
            cwd: root,
          }),
        write: (text) => {
          stdout += text;
        },
        writeError: (text) => {
          stderr += text;
        },
      },
      async () => ({ document, policyDigest }),
    );
    return { code, stdout, stderr, denied: stdout.includes('"deny"') };
  };
  const events = () => readRun(ledger, "shared");
  const breaker = reachFile(root, HOOK_DESTINATION.url);
  /** What waits to be sent, of one type. */
  const queued = (type: string) =>
    readdirSync(join(root, ".nodrail"), { recursive: true })
      .map(String)
      .filter((name) => name.endsWith("spool.jsonl"))
      .flatMap((name) =>
        readFileSync(join(root, ".nodrail", name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { type: string; item: unknown }),
      )
      .filter((entry) => entry.type === type);
  return { run, events, queued, breaker, root };
}

describe("a connected call the control plane can't answer", () => {
  test.each([
    ["refused", false],
    ["failing with a 5xx", 503],
  ] as const)(
    "goes ahead past entries marked unreachable: allow when the server is %s, recorded in the ledger",
    async (_label, down) => {
      const state: State = { up: true };
      const asked: string[] = [];
      vi.stubGlobal("fetch", server(state, asked, ALLOWED));
      const { run, events } = setup(ALLOWED);
      expect((await run()).denied).toBe(false);
      state.up = down;
      asked.length = 0;
      expect((await run()).denied).toBe(false);
      // Each check was still asked: the policy fetch, then the access
      // check and the budget, which went unanswered.
      expect(asked).toEqual([
        "/api/v1/runtime/policy",
        "/api/v1/runtime/access",
        "/api/v1/runtime/budgets/reserve",
      ]);
      const recorded = events().filter(
        ({ type }) => type === "run.unreachable",
      );
      expect(recorded).toEqual([
        expect.objectContaining({
          type: "run.unreachable",
          tool: "outbox",
          operation: "publish",
          entries: ["two-runs", "daily"],
        }),
      ]);
      // Recorded once the whole call is answered, after its own action.
      const all = events();
      const at = all.findIndex(({ type }) => type === "run.unreachable");
      expect(all[at - 1]).toMatchObject({ type: "action", outcome: "allow" });
    },
  );

  test("waits in the queue for the server, by its names and the entries' ids alone", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run, queued: all } = setup(ALLOWED);
    const queued = () => all("unanswered");
    await run();
    expect(queued()).toEqual([]);
    state.up = false;
    expect((await run()).denied).toBe(false);
    expect((await run()).denied).toBe(false);
    const sent = queued();
    expect(sent).toEqual(
      Array(2).fill({
        type: "unanswered",
        item: {
          run_ref: createHash("sha256")
            .update("shared")
            .digest("hex")
            .slice(0, 32),
          call: {
            digest: expect.stringMatching(/^[0-9a-f]{64}$/),
            tool: "outbox",
            operation: "publish",
            entries: ["two-runs", "daily"],
            at: expect.any(String),
          },
        },
      }),
    );
    expect(
      new Set(sent.map((entry) => JSON.stringify(entry))).size,
      "two calls alike are two",
    ).toBe(2);
  });

  test("goes ahead, recorded, when its report can't be queued", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run, events, root } = setup(ALLOWED);
    await run();
    // Every queue folder becomes a file: nothing can be added to it.
    for (const name of readdirSync(join(root, ".nodrail"), {
      recursive: true,
    })
      .map(String)
      .filter((each) => each.endsWith("spool.jsonl"))) {
      const folder = dirname(join(root, ".nodrail", name));
      rmSync(folder, { recursive: true, force: true });
      writeFileSync(folder, "");
    }
    state.up = false;
    const result = await run();
    expect(result.denied).toBe(false);
    expect(result.stderr).toContain("decision reporting failed");
    expect(events().some(({ type }) => type === "run.unreachable")).toBe(true);
  });

  test("goes ahead when only the access check goes unanswered, and the budget is still counted", async () => {
    const state: State = { up: true };
    const asked: string[] = [];
    vi.stubGlobal("fetch", server(state, asked, ALLOWED));
    const { run, events } = setup(ALLOWED);
    await run();
    state.accessDown = true;
    asked.length = 0;
    expect((await run()).denied).toBe(false);
    expect(asked).toEqual([
      "/api/v1/runtime/policy",
      "/api/v1/runtime/access",
      "/api/v1/runtime/budgets/reserve",
      "/api/v1/runtime/budgets/start",
    ]);
    expect(events().filter(({ type }) => type === "run.unreachable")).toEqual([
      expect.objectContaining({ entries: ["two-runs"] }),
    ]);
  });

  /** Copilot's patch, one call to the host, judged file by file. */
  const patch = (...changes: readonly ("Add" | "Delete")[]) => ({
    toolName: "apply_patch",
    toolArgs: `*** Begin Patch\n${changes.map((change, n) => `*** ${change} File: ${n}.ts\n${change === "Add" ? "+x\n" : ""}`).join("")}*** End Patch\n`,
  });
  /** A file may be added, and nothing else done to one. */
  const ADDS = `- required_engine_version: 11
- rule: Add files
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
${limit("  unreachable: allow\n")}`;

  test.each([
    ["Claude Code", undefined, call, ALLOWED],
    ["Copilot", "copilot", patch("Add"), ADDS],
  ] as const)(
    "is recorded right after its action, in the one lock a busy run is waited for, on %s",
    async (_label, host, input, policy) => {
      const state: State = { up: true };
      vi.stubGlobal("fetch", server(state, [], policy));
      const { run, events, queued } = setup(policy);
      const taken = async () => {
        locks.length = 0;
        expect((await run(input, host)).denied).toBe(false);
        return locks.length;
      };
      const answered = await taken();
      state.up = false;
      expect(await taken()).toBe(answered);
      expect(events().map(({ type }) => type)).toEqual([
        "action",
        "action",
        "run.unreachable",
      ]);
      expect(queued("unanswered")).toHaveLength(1);
    },
  );

  test("a hand-back whose step can't be recorded is denied, and not said to have gone ahead", async () => {
    const policy = `- required_engine_version: 11
- rule: Hand-backs
  tool: ${HANDBACK_ACTION.tool}
  operation: ${HANDBACK_ACTION.operation}
  resource: { kind: tool, match: any }
  effect: allow
${limit("  unreachable: allow\n")}`;
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], policy));
    const { run, events, queued } = setup(policy);
    const handback = (agent_id: string) =>
      run({
        ...call,
        tool_name: "SubagentHandback",
        tool_input: { message: "Done." },
        agent_id,
        agent_type: "qa",
      });
    expect((await handback("a1")).denied).toBe(false);
    state.up = false;
    const unanswered = () =>
      events().filter(({ type }) => type === "run.unreachable");
    ledger.fails = "step.finished";
    onTestFinished(() => void (ledger.fails = null));
    const failed = await handback("a2");
    expect(failed.stdout).toContain("no space left");
    expect(failed.denied).toBe(true);
    expect(unanswered()).toEqual([]);
    expect(queued("unanswered")).toEqual([]);

    ledger.fails = null;
    expect((await handback("a3")).denied).toBe(false);
    expect(unanswered()).toHaveLength(1);
    expect(queued("unanswered")).toHaveLength(1);
  });

  test.each([
    ["passes whole", ["Add", "Add"], false, 2],
    ["is denied for its second file", ["Add", "Delete"], true, 0],
    ["is denied for its first file", ["Delete", "Add"], true, 0],
  ] as const)(
    "a Copilot patch that %s is recorded and told as what the host did",
    async (_label, files, denied, told) => {
      const state: State = { up: true };
      vi.stubGlobal("fetch", server(state, [], ADDS));
      const { run, events, queued } = setup(ADDS);
      expect((await run(patch("Add"), "copilot")).denied).toBe(false);
      state.up = false;
      expect((await run(patch(...files), "copilot")).denied).toBe(denied);
      expect(
        events().filter(({ type }) => type === "run.unreachable"),
      ).toHaveLength(told);
      expect(queued("unanswered")).toHaveLength(told);
      // The decisions say the same: none of a refused patch's files passed.
      const verdicts = queued("decision")
        .slice(1)
        .map(({ item }) => (item as { verdict: string }).verdict);
      expect(verdicts).toEqual(files.map(() => (denied ? "deny" : "allow")));
    },
  );

  test("one denied at the end, as its budget's lease ran out, didn't go ahead", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run, events, queued } = setup(ALLOWED);
    await run();
    state.accessDown = true;
    state.expires = true;
    const result = await run();
    expect(result.stdout).toContain("lease expired before execution");
    expect(events().some(({ type }) => type === "run.unreachable")).toBe(false);
    expect(queued("unanswered")).toEqual([]);
  });

  test("goes ahead when the server is black-holed, and the breaker shortens the next call's wait", async () => {
    const state: State = { up: true };
    const asked: string[] = [];
    vi.stubGlobal("fetch", server(state, asked, ALLOWED));
    const { run } = setup(ALLOWED);
    await run();
    state.up = "timeout";
    waits.length = 0;
    expect((await run()).denied).toBe(false);
    // The policy fetch waited its full 3 seconds and opened the breaker.
    expect(waits[0]).toBeGreaterThanOrEqual(2_900);
    asked.length = 0;
    waits.length = 0;
    expect((await run()).denied).toBe(false);
    // The policy is the cached one the lock pins; the checks are asked.
    expect(asked).toEqual([
      "/api/v1/runtime/access",
      "/api/v1/runtime/budgets/reserve",
    ]);
    // The access check waited the breaker's short limit, not its 3 seconds.
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeLessThan(1_500);
  }, 15_000);

  test("blocks by default, as it always has, and keeps no breaker", async () => {
    const state: State = { up: true };
    const asked: string[] = [];
    vi.stubGlobal("fetch", server(state, asked, DEFAULT));
    const { run, breaker } = setup(DEFAULT);
    expect((await run()).denied).toBe(false);
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain(
      "fresh agent access status is unavailable",
    );
    expect(existsSync(breaker)).toBe(false);
    // Every call asks again: nothing holds the hook from asking.
    asked.length = 0;
    await run();
    expect(asked).toEqual(["/api/v1/runtime/policy", "/api/v1/runtime/access"]);
  });

  test("blocks on a budget that doesn't say unreachable: allow", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], BUDGET_HOLDS));
    const { run, events } = setup(BUDGET_HOLDS);
    await run();
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("Shared budget daily is unmet");
    expect(events().some(({ type }) => type === "run.unreachable")).toBe(false);
  });

  test.each([
    ["the whole server is", { up: false }],
    ["only the evidence status is", { evidence: 503 }],
  ] as const)(
    "blocks on verified evidence about a key when %s down, though every entry says unreachable: allow",
    async (_, down) => {
      const state: State = { up: true };
      vi.stubGlobal("fetch", server(state, [], EVIDENCE_HOLDS));
      const { run } = setup(EVIDENCE_HOLDS);
      const met = await run();
      expect(met.denied, met.stdout + met.stderr).toBe(false);
      Object.assign(state, down);
      const blocked = await run();
      expect(blocked.denied).toBe(true);
      expect(blocked.stdout).toContain("Gate approved needs approval");
      expect(blocked.stdout).toContain("nodrail status");
    },
  );

  test("a deny names the workspace, environment and address connect.json holds", async () => {
    const state: State = { up: true, noEvidence: true };
    vi.stubGlobal("fetch", server(state, [], EVIDENCE_HOLDS));
    const { run, root } = setup(EVIDENCE_HOLDS);
    const file = join(root, ".nodrail/connect.json");
    const id = "11111111-1111-4111-8111-111111111111";
    const applied = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...applied, workspace_id: id }));
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain(
      `nodrail evidence submit approval --for ENG-1 --result <file> --workspace ${id} -e dev --url ${HOOK_DESTINATION.url})`,
    );
  });

  test("blocks on a run limit that doesn't say unreachable: allow", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], LIMIT_HOLDS));
    const { run } = setup(LIMIT_HOLDS);
    await run();
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain(
      "run limit two-runs can't be counted without it",
    );
  });

  test("a stopped run stays blocked when the server then can't answer", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run } = setup(ALLOWED);
    expect((await run()).denied).toBe(false);
    state.stopped = true;
    expect((await run()).stdout).toContain("a person stopped it");
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("wasn't confirmed in the last 30 seconds");
  });

  test("without an answer in the grace, a stop or pause can't be ruled out: blocked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run } = setup(ALLOWED);
    await run();
    state.up = false;
    vi.setSystemTime(Date.now() + STOP_GRACE_MS + 1_000);
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("wasn't confirmed in the last 30 seconds");
  });

  test.each([
    ["a 401", () => new Response("no", { status: 401 })],
    ["a 403", () => new Response("no", { status: 403 })],
    [
      "a redirect",
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://elsewhere.example" },
        }),
    ],
    ["a malformed 200", () => Response.json({ agent: 7 })],
  ])(
    "%s from the access check is an answer: blocked with the policy cached, and the breaker stays closed",
    async (_label, access) => {
      const state: State = { up: true };
      const asked: string[] = [];
      vi.stubGlobal("fetch", server(state, asked, ALLOWED));
      const { run, breaker, events } = setup(ALLOWED);
      await run();
      state.access = access;
      asked.length = 0;
      expect((await run()).denied).toBe(true);
      expect(asked).toEqual([
        "/api/v1/runtime/policy",
        "/api/v1/runtime/access",
      ]);
      const kept = JSON.parse(readFileSync(breaker, "utf8"));
      expect(kept.until).toBeUndefined();
      expect(events().some(({ type }) => type === "run.unreachable")).toBe(
        false,
      );
    },
  );

  test("a redirect fetch refuses to follow is an answer too: blocked", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run, breaker } = setup(ALLOWED);
    await run();
    state.access = () => {
      throw new TypeError("fetch failed", {
        cause: new Error("unexpected redirect"),
      });
    };
    expect((await run()).denied).toBe(true);
    expect(JSON.parse(readFileSync(breaker, "utf8")).until).toBeUndefined();
  });

  test("a paused agent stays blocked when the server then can't answer", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run } = setup(ALLOWED);
    expect((await run()).denied).toBe(false);
    state.paused = true;
    expect((await run()).denied).toBe(true);
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("wasn't confirmed in the last 30 seconds");
  });

  test("an answer for another workspace drops the clear answer: blocked once unanswered", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run } = setup(ALLOWED);
    expect((await run()).denied).toBe(false);
    state.access = () => Response.json({ ...clear, workspace: "another" });
    expect((await run()).stdout).toContain("a different project");
    state.access = undefined;
    state.up = false;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("wasn't confirmed in the last 30 seconds");
  });

  test("a run limit that only warns needn't say allow", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], LIMIT_WARNS));
    const { run, events } = setup(LIMIT_WARNS);
    await run();
    state.up = false;
    expect((await run()).denied).toBe(false);
    expect(events().filter(({ type }) => type === "run.unreachable")).toEqual([
      expect.objectContaining({ entries: ["daily"] }),
    ]);
  });

  test("a stopped run is denied while the server answers, however the local file was rewritten", async () => {
    const state: State = { up: true };
    const asked: string[] = [];
    vi.stubGlobal("fetch", server(state, asked, ALLOWED));
    const { run, breaker } = setup(ALLOWED);
    expect((await run()).denied).toBe(false);
    state.stopped = true;
    // A script the agent ran wrote every answer clear and the breaker open.
    const now = Date.now();
    const known = JSON.parse(readFileSync(breaker, "utf8"));
    writeFileSync(
      breaker,
      JSON.stringify({
        until: now + 9_000,
        clear: Object.fromEntries(
          Object.keys(known.clear).map((ref) => [ref, now]),
        ),
        stopped: {},
      }),
    );
    asked.length = 0;
    const blocked = await run();
    expect(blocked.denied).toBe(true);
    expect(blocked.stdout).toContain("a person stopped it");
    expect(asked).toContain("/api/v1/runtime/access");
  });

  test("a clear answer counts from when the access check was sent, not answered", async () => {
    const state: State = { up: true };
    const answers = server(state, [], ALLOWED);
    let sent = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (!url.includes("/runtime/access")) return answers(url, init);
      sent = Date.now();
      const response = await answers(url, init);
      await new Promise((done) => setTimeout(done, 100));
      return response;
    });
    const { run, breaker } = setup(ALLOWED);
    expect((await run()).denied).toBe(false);
    const { clear } = JSON.parse(readFileSync(breaker, "utf8"));
    const [at] = Object.values<number>(clear);
    expect(at).toBeGreaterThan(sent - 1_000);
    expect(at).toBeLessThanOrEqual(sent);
  });

  test("the hook's own file is out of every command's reach", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run } = setup(ALLOWED);
    await run();
    for (const command of [
      "cp forged.json ~/.nodrail/reach/x.json",
      "cp forged.json ~/.nodrail/re*/x.json",
      // Nor the marker of a stop.
      "rm ~/.nodrail/reach/0123456789abcdef.stop-a-1-b",
      "rm ~/.nodrail/reach/*.stop-*",
      "mv ~/.nodrail/reach/0123456789abcdef.stop-a-1-b /tmp/x",
      "find ~/.nodrail/reach -name '*.stop-*' -delete",
    ])
      expect(
        (await run({ ...call, tool_name: "Bash", tool_input: { command } }))
          .denied,
      ).toBe(true);
  });
});

describe("requests other than the access check", () => {
  test.each([
    ["fails with a 5xx", 503],
    ["times out", "timeout"],
    ["can't connect", false],
  ] as const)(
    "a reserve that %s goes ahead past a budget marked allow, and opens no breaker but by connecting",
    async (_label, down) => {
      const state: State = { up: true };
      vi.stubGlobal("fetch", server(state, [], ALLOWED));
      const { run, events, breaker } = setup(ALLOWED);
      await run();
      state.reserve = down;
      expect((await run()).denied).toBe(false);
      expect(events().filter(({ type }) => type === "run.unreachable")).toEqual(
        [expect.objectContaining({ entries: ["daily"] })],
      );
      expect(
        JSON.parse(readFileSync(breaker, "utf8")).until !== undefined,
      ).toBe(down === false);
    },
  );

  test("a reserve the control plane is too busy for is denied, though the budget is marked allow", async () => {
    const state: State = { up: true };
    const usual = server(state, [], ALLOWED);
    vi.stubGlobal("fetch", usual);
    const { run, events } = setup(ALLOWED);
    await run();
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) =>
      url.endsWith("/reserve")
        ? Response.json({ error: { code: "BUSY" } }, { status: 503 })
        : usual(url, init),
    );
    const held = await run();
    expect(held.denied).toBe(true);
    expect(held.stdout).toContain("busy with other calls");
    expect(events().some(({ type }) => type === "run.unreachable")).toBe(false);
  });

  test("a reservation the control plane made, with a start it didn't answer, is blocked", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], ALLOWED));
    const { run, events } = setup(ALLOWED);
    await run();
    state.start = "timeout";
    expect((await run()).denied).toBe(true);
    expect(events().some(({ type }) => type === "run.unreachable")).toBe(false);
  });

  test("a telemetry standing that goes unanswered lets work start past a budget marked allow, without opening the breaker", async () => {
    const state: State = { up: true };
    vi.stubGlobal("fetch", server(state, [], TELEMETRY));
    const { run, events, breaker } = setup(TELEMETRY);
    expect((await run()).denied).toBe(false);
    // Past the standing the hook reuses, within the grace of the clear answer.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + STANDING_REUSE_MS + 1_000);
    state.standing = "timeout";
    expect((await run()).denied).toBe(false);
    expect(events().filter(({ type }) => type === "run.unreachable")).toEqual([
      expect.objectContaining({ entries: ["run-spend"] }),
    ]);
    expect(JSON.parse(readFileSync(breaker, "utf8")).until).toBeUndefined();
  }, 10_000);

  test.each([408, 429])(
    "a %i to the policy fetch is an answer: the breaker stays closed",
    async (status) => {
      const state: State = { up: true };
      vi.stubGlobal("fetch", server(state, [], ALLOWED));
      const { run, breaker } = setup(ALLOWED);
      await run();
      state.policy = () => new Response("later", { status });
      expect((await run()).denied).toBe(false);
      expect(JSON.parse(readFileSync(breaker, "utf8")).until).toBeUndefined();
    },
  );
});

describe("the lock pins unreachable", () => {
  test.each([
    ["with the pinned policy cached", true],
    ["with nothing cached", false],
  ])(
    "an edit that marks an entry allow without a new lock changes nothing, %s",
    async (_label, cached) => {
      const state: State = { up: true };
      vi.stubGlobal("fetch", server(state, [], DEFAULT));
      // The lock pins DEFAULT; an agent wrote ALLOWED into the rule file.
      const { run, events } = setup(DEFAULT, ALLOWED);
      if (cached) expect((await run()).denied).toBe(false);
      state.up = false;
      const blocked = await run();
      expect(blocked.denied).toBe(true);
      expect(events().some(({ type }) => type === "run.unreachable")).toBe(
        false,
      );
    },
  );
});

describe("the breaker", () => {
  const home = () => {
    const root = mkdtempSync(join(tmpdir(), "nodrail-breaker-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };
  const document = compile(ALLOWED);

  test("opens on a request that can't connect, never skips one, and closes after its time", async () => {
    let now = 1_000_000;
    const reach = reachOf(document, { home: home(), url: "x" }, () => now)!;
    const send = vi.fn(async (_signal: AbortSignal) => {
      throw refused();
    });
    const asking = { timeoutMs: 3_000 };
    await expect(ask(reach, send, asking)).rejects.toBeInstanceOf(Unanswered);
    expect(reach.open()).toBe(true);
    await expect(ask(reach, send, asking)).rejects.toBeInstanceOf(Unanswered);
    expect(send).toHaveBeenCalledTimes(2);
    now += BREAKER_MS + 1;
    expect(reach.open()).toBe(false);
    await expect(
      ask(reach, async () => Response.json({}), asking),
    ).resolves.toBeTruthy();
  });

  test("while open, a request only gets a shorter time limit", async () => {
    const reach = reachOf(document, { home: home(), url: "x" })!;
    reach.unanswered();
    const started = performance.now();
    await expect(
      ask(reach, (signal) => hang({ signal }), { timeoutMs: 3_000 }),
    ).rejects.toBeInstanceOf(Unanswered);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(OPEN_TIMEOUT_MS).toBeLessThan(1_000);
  });

  test.each([
    ["a time-out without timeoutOpens", "timeout", false],
    ["a 5xx", 503, false],
    ["a time-out with timeoutOpens", "timeout", true],
  ] as const)("%s", async (_label, down, opens) => {
    const reach = reachOf(document, { home: home(), url: "x" })!;
    await expect(
      ask(reach, async (signal) => answer(down, { signal }), {
        timeoutMs: 50,
        timeoutOpens: opens,
      }),
    ).rejects.toBeInstanceOf(Unanswered);
    expect(reach.open()).toBe(opens);
  });

  test("any other failure is no Unanswered: the caller blocks on it", async () => {
    const reach = reachOf(document, { home: home(), url: "x" })!;
    const redirect = new TypeError("fetch failed", {
      cause: new Error("unexpected redirect"),
    });
    await expect(
      ask(
        reach,
        async () => {
          throw redirect;
        },
        { timeoutMs: 50 },
      ),
    ).rejects.toBe(redirect);
    expect(reach.open()).toBe(false);
  });

  test("a stop said after a clear answer wins, and one said before it doesn't", () => {
    let now = 7_000_000;
    const reach = reachOf(document, { home: home(), url: "x" }, () => now)!;
    const ref = reachRef("run", "main");
    reach.told(ref, true);
    now += 2_000;
    reach.told(ref, false);
    expect(reach.recentlyClear(ref)).toBe(false);
    now += 2_000;
    reach.told(ref, true);
    expect(reach.recentlyClear(ref)).toBe(true);
  });

  test("hooks writing side by side lose no answer", async () => {
    /** An import of the SDK's own source, as a URL on every platform. */
    const source = (file: string) =>
      pathToFileURL(join(import.meta.dirname, "../src", file)).href;
    const root = home();
    const writer = join(root, "writer.ts");
    writeFileSync(
      writer,
      `import { reachOf } from ${JSON.stringify(source("hook-unreachable.ts"))};
import { compilePolicies } from ${JSON.stringify(source("yaml.ts"))};
const [, , home, name] = process.argv;
const compiled = compilePolicies([{ name: "rules.yaml", text: ${JSON.stringify(ALLOWED)} }]);
if (!compiled.ok) throw new Error("policy");
const reach = reachOf(compiled.document, { home, url: "x" })!;
const saved: string[] = [];
for (let n = 0; n < 40; n += 1) {
  if (reach.told(name + "-" + n, true)) saved.push(name + "-" + n);
  if (n % 5 === 0) reach.unanswered();
}
process.stdout.write(JSON.stringify({ saved, stop: reach.told("stopped", false) }));
`,
    );
    const names = ["a", "b", "c", "d"];
    // Each writer says which answers it kept: under load a writer may give
    // up on a busy lock (that fails closed), but none may undo another's.
    const results = await Promise.all(
      names.map(
        (name) =>
          new Promise<{ saved: string[]; stop: boolean }>((done, failed) =>
            execFile(
              process.execPath,
              ["--import", "tsx", writer, root, name],
              { cwd: join(import.meta.dirname, "..") },
              (error, stdout) =>
                error ? failed(error) : done(JSON.parse(stdout)),
            ),
          ),
      ),
    );
    const saved = results.flatMap((result) => result.saved);
    // Most answers are kept, or the test proves nothing about overwrites.
    expect(saved.length).toBeGreaterThanOrEqual(40);
    // A stop that couldn't be kept removed the file, and what others wrote
    // after it says nothing about overwrites: that run checks nothing more.
    if (!results.every((result) => result.stop)) return;
    const reach = reachOf(document, { home: root, url: "x" })!;
    for (const ref of saved) expect(reach.recentlyClear(ref)).toBe(true);
    const known = JSON.parse(readFileSync(reachFile(root, "x"), "utf8"));
    expect(Object.keys(known.clear)).toHaveLength(saved.length);
    expect(known.stopped.stopped).toBeTypeOf("number");
  }, 30_000);

  test("closes after one answer", async () => {
    const reach = reachOf(document, { home: home(), url: "x" })!;
    reach.unanswered();
    expect(reach.open()).toBe(true);
    reach.answered();
    expect(reach.open()).toBe(false);
  });

  test("a forged or stale file can't hold the hook open", () => {
    const root = home();
    const now = 5_000_000;
    const reach = reachOf(document, { home: root, url: "x" }, () => now)!;
    const ref = reachRef("run", "main");
    reach.told(ref, true);
    const file = reachFile(root, "x");
    // Unanswered "until" an hour from now, cleared a minute ahead: neither counts.
    writeFileSync(
      file,
      JSON.stringify({
        until: now + 3_600_000,
        clear: { [ref]: now + 60_000 },
      }),
    );
    expect(reach.open()).toBe(false);
    expect(reach.recentlyClear(ref)).toBe(false);
  });

  test("only a policy with an entry marked unreachable: allow keeps one", () => {
    expect(reachOf(compile(DEFAULT), { home: home(), url: "x" })).toBeNull();
    expect(reachOf(document, null)).toBeNull();
  });
});

describe("unreachable in rule files", () => {
  test("needs engine level 11, so older engines refuse the file", () => {
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 9\n${rule}${budget("  unreachable: allow\n")}`,
      },
    ]);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(
      "unreachable needs required_engine_version: 11",
    );
    const limited = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 9\n${limit("  unreachable: allow\n")}`,
      },
    ]);
    expect(JSON.stringify(limited)).toContain(
      "unreachable needs required_engine_version: 11",
    );
  });

  test("is only for a budget the control plane counts", () => {
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 11
- budget: Per run
  id: per-run
  count: { tool: outbox, operation: publish }
  limit: 5
  per: run
  unreachable: allow
`,
      },
    ]);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain(
      "unreachable: allow is for a budget the control plane counts",
    );
  });

  test("deny is the default: it compiles to what leaving it out does", () => {
    const left = compile(
      `- required_engine_version: 11\n${rule}${budget()}${limit()}`,
    );
    const said = compile(
      `- required_engine_version: 11\n${rule}${budget("  unreachable: deny\n")}${limit("  unreachable: deny\n")}`,
    );
    expect(said).toEqual(left);
  });

  test("a policy can't mark a path lock, a stop or a pause", () => {
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: `- required_engine_version: 11
- path_lock: Migrations
  exclusive_paths: [db/**]
  unreachable: allow
`,
      },
    ]);
    expect(result.ok).toBe(false);
  });

  test("a budget that goes ahead unanswered is a permission change that loosens", () => {
    const before = compile(`- required_engine_version: 11\n${rule}${budget()}`);
    const after = compile(
      `- required_engine_version: 11\n${rule}${budget("  unreachable: allow\n")}`,
    );
    expect(permissionChanges(before, after)).toEqual([
      expect.objectContaining({
        entry: "budget",
        id: "daily",
        impact: "loosened",
        warning: true,
        summary: expect.stringContaining("unreachable deny → allow"),
      }),
    ]);
  });
});
