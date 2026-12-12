// Decision reporting to the control plane: the hook queues each
// decision and outcome on disk and a detached sender batches them to
// `POST /runtime/decisions`. Nothing here may change or delay a decision.
import { createServer, type IncomingMessage } from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from "vitest";
import {
  callKey,
  decisionItem,
  decisionSink,
  outcomeOf,
} from "../src/decision-report";
import {
  decisionDestination,
  decisionFolder,
} from "../src/decision-destination";
import { deny } from "../src/actions";
import { redactDecision, sendDecisionQueue } from "../src/decision-sender";
import type { Observed } from "../src/hook-telemetry";
import { CONTROL_PLANE_FEATURES } from "../src/protocol";
import { compilePolicies } from "../src/yaml";
import { enqueue, readStatus } from "../src/telemetry";
import { cli, homeAt, self } from "./run-cli.ts";
import { queued } from "./support/queue.ts";

const env = {
  NODRAIL_CREDENTIAL: "ndr_000000000000_secret",
  NODRAIL_URL: "http://127.0.0.1:9",
};

const folderFor = (home: string, file: string) =>
  decisionFolder(home, file, decisionDestination(file, env).binding);

const RULES = `- rule: Edit sources
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
`;

function compiled() {
  const result = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!result.ok) throw new Error("the test's rules don't compile");
  return result.document;
}

const fresh = (prefix = "nodrail-report-") =>
  mkdtempSync(join(tmpdir(), prefix));

const pre = (id: string, extra: object = {}) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: "s-1",
    tool_use_id: id,
    tool_name: "Write",
    tool_input: { file_path: "src/a.ts", content: "x" },
    cwd: "/work",
    ...extra,
  });

const post = (id: string, failed = false) =>
  JSON.stringify({
    hook_event_name: failed ? "PostToolUseFailure" : "PostToolUse",
    session_id: "s-1",
    tool_use_id: id,
    tool_name: "Write",
  });

function project(url = "http://127.0.0.1:9") {
  const dir = fresh();
  const rules = join(dir, "rules.yaml");
  writeFileSync(rules, RULES);
  const file = join(dir, "connect.json");
  writeFileSync(
    file,
    JSON.stringify({
      url,
      workspace: "acme",
      environment: "development",
      decide: "local",
      credential: { fromEnv: "NODRAIL_CREDENTIAL" },
    }),
  );
  return { dir, rules, file };
}

/** A file write the hook let through, as it judged it. */
const allowedWrite = (
  id: string,
  params: Record<string, string>,
  decision: Observed["judged"]["decision"],
): Observed["judged"] => ({
  result: { stdout: "", stderr: "", exitCode: 0 },
  action: {
    tool: "files",
    operation: "file.write",
    resource: { kind: "file", id },
    params,
  },
  decision,
});

describe("what the hook queues", () => {
  test("a call's key is the same at its decision and its outcome", () => {
    const key = callKey("claude-code", { session_id: "s", tool_use_id: "t" });
    expect(key).toMatch(/^claude-code:[0-9a-f]{40}$/);
    expect(callKey("claude-code", { session_id: "s", tool_use_id: "t" })).toBe(
      key,
    );
    expect(callKey("codex", { session_id: "s", tool_use_id: "t" })).not.toBe(
      key,
    );
    const outcome = outcomeOf(
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: "s",
        tool_use_id: "t",
      }),
      "claude-code",
    );
    expect(outcome).toEqual({ type: "outcome", key, outcome: "success" });
    expect(outcomeOf(post("t", true), "claude-code")?.outcome).toBe("failure");
    expect(outcomeOf(pre("t"), "claude-code")).toBeNull();
  });

  test.each([undefined, "2", -1, 1.5, Infinity])(
    "Copilot keeps the base idempotency key for an invalid part index %s",
    (index) => {
      const base = callKey("copilot", { tool_use_id: "call" });
      expect(
        callKey("copilot", { nodrail_call_part: { id: "call", index } }),
      ).toBe(base);
      expect(
        callKey("copilot", { nodrail_call_part: { id: "call", index: 0 } }),
      ).toBe(`${base}#0`);
    },
  );

  test.each([
    ["echo nodrail-check-0123456789abcdef", "nodrail-check-0123456789abcdef"],
    ["echo nodrail-check-0123456789abcdef\n", undefined],
    ["echo nodrail-check-0123456789abcdef && pwd", undefined],
    [null, undefined],
  ])("only reports an exact project check command (%s)", (command, token) => {
    const observed: Observed = {
      judged: {
        result: deny("paused"),
        action: {
          tool: "shell",
          operation: "command.run",
          resource: { kind: "command", id: "echo" },
          params: { command: "private arguments" },
        },
        decision: null,
        refusal: "paused",
      },
      event: { tool_input: { command } },
      pausedAgents: ["worker"],
      admission: { id: "receipt", call: "host:call" },
      agent: "worker",
      run: "run",
    };
    const item = decisionItem(observed, {
      host: "claude-code",
      document: compiled(),
      includeArguments: true,
      policyDigest: null,
    });
    expect(item?.check_token).toBe(token);
    expect(item).toMatchObject({
      idempotency_key: "host:call",
      admission_id: "receipt",
      paused_agents: ["worker"],
      run: { key: "run" },
      params: {},
      resource: { id: "redacted" },
    });
    expect(JSON.stringify(item)).not.toContain("private arguments");
  });

  test("a decision names the action, what the host was told, the rule and the policy", () => {
    const document = compiled();
    const observed: Observed = {
      judged: allowedWrite("src/a.ts", {}, {
        outcome: "allow",
        matchedRuleId: document.rules[0]!.id,
        explanation: "Allowed.",
      } as never),
      event: { session_id: "s", tool_use_id: "t" },
      agent: "dev",
      run: "feat/a",
      step: "dev-1",
      // The run's keys declared share: cloud go with it.
      keys: { issue: "ENG-7" },
    };
    const item = decisionItem(observed, {
      host: "claude-code",
      document,
      policyDigest: "c".repeat(64),
      includeArguments: true,
      now: new Date("2026-11-22T10:00:00Z"),
    });
    expect(item).toEqual({
      idempotency_key: callKey("claude-code", observed.event!),
      tool: "files",
      operation: "file.write",
      resource: { kind: "file", id: "src/a.ts" },
      params: {},
      agent: "dev",
      verdict: "allow",
      rule: { id: document.rules[0]!.id, name: "Edit sources" },
      reason: "Allowed.",
      decided_at: "2026-11-22T10:00:00.000Z",
      policy_digest: "c".repeat(64),
      run: {
        key: "feat/a",
        step: { id: "dev-1", agent: "dev" },
        keys: { issue: "ENG-7" },
      },
    });
    // Text no database holds is written as text one does, not left out.
    const odd = decisionItem(
      {
        ...observed,
        judged: allowedWrite("a\0\ud83d\u{1f600}", { "k\0": "\udc00" }, {
          outcome: "allow",
          matchedRuleId: null,
          explanation: "a\0",
        } as never),
      },
      {
        host: "claude-code",
        document,
        policyDigest: null,
        includeArguments: true,
      },
    );
    expect(odd).toMatchObject({
      resource: { id: "a\u2400\ufffd\u{1f600}" },
      params: { "k\u2400": "\ufffd" },
      reason: "a\u2400",
    });
    // A refusal before the call was described has nothing to record.
    expect(
      decisionItem(
        { ...observed, judged: { ...observed.judged, action: null } },
        { host: "claude-code", document, policyDigest: null },
      ),
    ).toBeNull();
  });

  test.each([
    [
      "a stopped run",
      { kind: "run_stopped", by: "guard", guard: "no-repeats" },
      { id: "no-repeats" },
    ],
    [
      "a full run limit",
      { kind: "run_limit", id: "two-runs", active: 2, max: 2 },
      { id: "two-runs" },
    ],
    ["a held path lock", { kind: "path_lock", id: "docs" }, { id: "docs" }],
    [
      "a used-up telemetry budget",
      { kind: "telemetry_budget", id: "tiny" },
      { id: "tiny" },
    ],
  ] as const)(
    "%s is reported by kind and id, with no values, even without arguments",
    (_label, denial, rule) => {
      const observed: Observed = {
        judged: {
          ...allowedWrite("private/a.ts", { query: "private term" }, null),
          refusal: "Nodrail: private term was refused",
          result: deny("Nodrail: private term was refused"),
          denial,
        },
        event: { session_id: "s", tool_use_id: "t" },
        agent: "dev",
        admission: { id: "receipt", call: "claude-code:call" },
        run: "feat/a",
        step: null,
      };
      const item = decisionItem(observed, {
        host: "claude-code",
        document: compiled(),
        policyDigest: null,
      });
      expect(item).toMatchObject({
        verdict: "deny",
        admission_id: "receipt",
        run: { key: "feat/a" },
        rule,
        denial,
        // Refused before it was recorded: no run ledger has it.
        recorded: false,
      });
      // Sent without arguments, it still says nothing of the call's values.
      expect(JSON.stringify(redactDecision(item!))).not.toContain("private");
    },
  );

  test("a rules' denial says whether a guard, gate, budget or no rule made it", () => {
    const denied = (decision: object) =>
      decisionItem(
        {
          judged: {
            ...allowedWrite("src/a.ts", {}, decision as never),
            result: deny("Nodrail: denied"),
          },
          event: null,
          agent: "dev",
          run: null,
          step: null,
        },
        { host: "claude-code", document: compiled(), policyDigest: null },
      );
    expect(
      denied({ outcome: "deny", reason: "guard", matchedRuleId: "no-repeats" }),
    ).toMatchObject({
      rule: { id: "no-repeats" },
      denial: { kind: "guard", id: "no-repeats" },
    });
    expect(
      denied({ outcome: "deny", reason: "budget", matchedRuleId: "calls" }),
    ).toMatchObject({ denial: { kind: "budget", id: "calls" } });
    expect(
      denied({
        outcome: "none",
        reason: "no_matching_rule",
        matchedRuleId: null,
      }),
    ).toMatchObject({ denial: { kind: "no_rule" } });
    expect(
      denied({ outcome: "deny", reason: "explicit_rule", matchedRuleId: "r" }),
    ).not.toHaveProperty("denial");
    // The rules decided each: the run ledger records it.
    expect(
      denied({ outcome: "deny", reason: "budget", matchedRuleId: "calls" }),
    ).not.toHaveProperty("recorded");
  });

  test("any refusal before the record says the call wasn't recorded, with or without a kind", () => {
    // An unnamed run, an unreachable control plane, another project's
    // policy, an unknown standing: refused with no kind to name.
    const item = decisionItem(
      {
        judged: {
          ...allowedWrite("src/a.ts", {}, null),
          refusal: "Nodrail: the control plane couldn't be reached",
          result: deny("Nodrail: the control plane couldn't be reached"),
        },
        event: null,
        agent: "dev",
        run: null,
        step: null,
      },
      { host: "claude-code", document: compiled(), policyDigest: null },
    );
    expect(item).toMatchObject({ verdict: "deny", recorded: false });
    expect(item).not.toHaveProperty("denial");
  });

  test("records a watch deny without resource identifiers, arguments or explanations", () => {
    const observed: Observed = {
      judged: {
        ...allowedWrite("private/a.ts", { query: "private term" }, null),
        refusal: "private term was refused",
        result: deny("private term was refused"),
      },
      watch: true,
      event: null,
      agent: "support",
      run: null,
      step: null,
    };
    const item = decisionItem(observed, {
      host: "claude-code",
      document: compiled(),
      policyDigest: null,
    });
    expect(item).toMatchObject({
      agent: "support",
      verdict: "would_deny",
      resource: { id: "redacted" },
      params: {},
    });
    expect(JSON.stringify(item)).not.toContain("private");
    expect(item).not.toHaveProperty("reason");
  });

  test("the hook's answer is the same with and without the sink, and never waits", async () => {
    const { rules, file } = project();
    const home = fresh("nodrail-home-");
    const restore = homeAt(home);
    const previous = process.env.NODRAIL_CREDENTIAL;
    process.env.NODRAIL_CREDENTIAL = env.NODRAIL_CREDENTIAL;
    process.env.NODRAIL_URL = env.NODRAIL_URL;
    try {
      const without = await cli(["hook", rules], pre("toolu_1"));
      const started = Date.now();
      const withSink = await cli(
        ["hook", rules, "--report", file],
        pre("toolu_1"),
      );
      // The control plane at 127.0.0.1:9 never answers; nothing waited on it.
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(withSink).toEqual(without);
      const denied = await cli(
        ["hook", rules],
        pre("toolu_2", {
          tool_name: "Bash",
          tool_input: { command: "rm -rf /" },
        }),
      );
      const deniedWith = await cli(
        ["hook", rules, "--report", file],
        pre("toolu_2", {
          tool_name: "Bash",
          tool_input: { command: "rm -rf /" },
        }),
      );
      expect(deniedWith).toEqual(denied);
      await cli(["hook", rules, "--report", file], post("toolu_1"));
      const folder = folderFor(home, file);
      const entries = queued(folder);
      expect(entries.map((entry) => entry.type)).toEqual([
        "decision",
        "decision",
        "outcome",
      ]);
      expect(entries[0].item).toMatchObject({
        verdict: "allow",
        policy_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(entries[1].item).toMatchObject({ verdict: "deny", rule: null });
      expect(entries[2].key).toBe(entries[0].item.idempotency_key);
    } finally {
      restore();
      if (previous === undefined) delete process.env.NODRAIL_CREDENTIAL;
      else process.env.NODRAIL_CREDENTIAL = previous;
      delete process.env.NODRAIL_URL;
    }
  });

  test("sends a recorded step and its receipt's reading before the decisions that follow", async () => {
    const { file, dir } = project();
    const folder = folderFor(dir, file);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "sending"), "1");
    const sink = decisionSink({
      file,
      env,
      host: "claude-code",
      document: compiled(),
      self: ["/nonexistent"],
      warn: () => undefined,
      home: dir,
    })!;
    const receipt =
      "```nodrail-receipt\nverdict: pass\nreason: the API key sk-live-secret\n```";
    sink.step(
      "run-1",
      {
        type: "step.finished",
        step: "s1",
        agent: "qa",
        at: new Date().toISOString(),
        verdict: "pass",
        findings: [],
        usage: { tokens: 12 },
      },
      { message: `Internal notes\n\n${receipt}`, via: "stop" },
      { issue: "ENG-7" },
    );
    sink.observe({
      judged: allowedWrite("src/a.ts", {}, null),
      event: { session_id: "s", tool_use_id: "t" },
      agent: "dev",
    });
    const plane = controlPlane();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen.map(({ path }) => path)).toEqual([
      "/api/v1/runtime/steps",
      "/api/v1/runtime/decisions",
      "/api/v1/runtime/heartbeat",
    ]);
    expect(plane.seen[0]!.body).toEqual({
      run: { key: "run-1", keys: { issue: "ENG-7" } },
      step: { id: "s1", agent: "qa" },
      agent: "qa",
      event: "finished",
      via: "stop",
      // The reading, never the block: its notes stay in the local ledger.
      receipt: { verdict: "pass", findings: [], usage: { tokens: 12 } },
    });
    expect(JSON.stringify(plane.seen)).not.toContain("sk-live-secret");
    expect(JSON.stringify(plane.seen)).not.toContain("Internal notes");
  });

  test("a report file that can't be read turns reporting off, not the hook", async () => {
    const { rules } = project();
    const result = await cli(
      ["hook", rules, "--report", join(fresh(), "missing.json")],
      pre("toolu_3"),
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("decision reporting is off");
  });

  test("the queue is bounded: past it, entries are dropped and counted", () => {
    const { file } = project();
    const home = fresh("nodrail-home-");
    const document = compiled();
    const sink = decisionSink({
      file,
      env,
      includeArguments: true,
      host: "claude-code",
      document,
      self: ["/nonexistent"],
      warn: () => undefined,
      home,
    });
    const folder = folderFor(home, file);
    // A sender is at work (its lock is fresh), so none starts here.
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "sending"), "1");
    const observed: Observed = {
      judged: allowedWrite("a", { content: "x".repeat(20_000) }, null),
      event: null,
      agent: null,
    };
    for (let index = 0; index < 40; index++) sink!.observe(observed);
    const kept = queued(folder).length;
    expect(kept).toBeGreaterThan(0);
    expect(kept).toBeLessThan(40);
    expect(readFileSync(join(folder, "dropped"), "utf8")).toHaveLength(
      40 - kept,
    );
  });
});

type Seen = { path: string; body: any };

/**
 * A control plane that records host decisions, deduplicating by key. It
 * advertises `features` (every one unless given; null: it has no
 * capabilities route), and records every other request in `seen`.
 */
function controlPlane(
  options: {
    /** An outage: this many requests fail, a heartbeat too. */
    failFirst?: number;
    /** It works, and fails on any request that holds one of these keys. */
    failOn?: (key: string) => boolean;
    refuse?: string[];
    features?: string[] | null;
  } = {},
) {
  const seen: Seen[] = [];
  const rows = new Map<string, string>();
  let failures = options.failFirst ?? 0;
  const send = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/capabilities")) {
      const features =
        options.features === undefined
          ? [...CONTROL_PLANE_FEATURES]
          : options.features;
      return features === null
        ? new Response("not found", { status: 404 })
        : Response.json({ features });
    }
    const body = JSON.parse(init.body as string);
    seen.push({ path, body });
    if (failures > 0) {
      failures -= 1;
      return new Response("{}", { status: 503 });
    }
    const keys: string[] = path.endsWith("/decisions")
      ? body.decisions.map((each: { idempotency_key: string }) => {
          return each.idempotency_key;
        })
      : [
          path.endsWith("/steps")
            ? body.step.id
            : (body.report_key ?? body.call_fingerprint ?? ""),
        ];
    if (options.failOn && keys.some(options.failOn))
      return new Response("{}", { status: 503 });
    if (path.endsWith("/decisions"))
      return Response.json({
        results: body.decisions.map((item: { idempotency_key: string }) => {
          const key = item.idempotency_key;
          if (options.refuse?.includes(key))
            return { key, error: { code: "IDEMPOTENCY_CONFLICT" } };
          if (!rows.has(key)) rows.set(key, `row-${rows.size + 1}`);
          return { key, action_id: rows.get(key) };
        }),
      });
    return Response.json({ recorded: true });
  }) as unknown as typeof fetch;
  return { seen, rows, send };
}

function queueFolder(entries: object[]) {
  const { dir, file } = project();
  const folder = folderFor(dir, file);
  for (const entry of entries) enqueue(folder, entry);
  return { folder, file };
}

const item = (key: string) => ({
  type: "decision",
  item: {
    idempotency_key: key,
    tool: "files",
    operation: "file.write",
    resource: { kind: "file", id: "a" },
    params: {},
    verdict: "allow",
    decided_at: "2026-11-22T10:00:00.000Z",
    policy_digest: null,
  },
});

describe("the sender", () => {
  test("batches decisions, then reports outcomes on the rows they got", async () => {
    const keys = Array.from(
      { length: 150 },
      (_, index) => `claude-code:${index}`,
    );
    const { folder, file } = queueFolder([
      ...keys.map(item),
      { type: "outcome", key: keys[0], outcome: "success" },
    ]);
    const plane = controlPlane();
    await sendDecisionQueue(folder, file, env, plane.send);
    const batches = plane.seen.filter((call) =>
      call.path.endsWith("/decisions"),
    );
    expect(batches.map((call) => call.body.decisions.length)).toEqual([
      100, 50,
    ]);
    expect(plane.seen.find(({ path }) => path.endsWith("/reports"))).toEqual({
      path: "/api/v1/runtime/actions/row-1/reports",
      body: { report_key: `${keys[0]}:outcome`, outcome: "success" },
    });
    expect(plane.seen.at(-1)).toEqual({
      path: "/api/v1/runtime/heartbeat",
      body: { policy_digest: null },
    });
    expect(readStatus(folder)).toMatchObject({ state: "ok", sent: 151 });
    expect(queued(folder)).toEqual([]);
  });

  test("settles each part of one Copilot patch from its single outcome", async () => {
    const event = { session_id: "s1", tool_use_id: "patch-1" };
    const key = callKey("copilot", event)!;
    const parts = [0, 1].map((index) =>
      callKey("copilot", {
        ...event,
        tool_use_id: `patch-1#${index}`,
        nodrail_call_part: { id: "patch-1", index },
      })!,
    );
    const { folder, file } = queueFolder([
      ...parts.map(item),
      { type: "outcome", key, outcome: "success" },
    ]);
    const plane = controlPlane();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen.filter(({ path }) => path.endsWith("/reports"))).toEqual(
      parts.map((part, index) => ({
        path: `/api/v1/runtime/actions/row-${index + 1}/reports`,
        body: { report_key: `${part}:outcome`, outcome: "success" },
      })),
    );
  });

  test.each([1, 2])(
    "settles a shared patch when %i part decisions were refused",
    async (rejected) => {
      const key = "copilot:patch";
      const parts = [`${key}#0`, `${key}#2`];
      const digest = "a".repeat(64);
      const { folder, file } = queueFolder([
        ...parts.map(item),
        {
          type: "outcome",
          key,
          outcome: "success",
          tokens: 8,
          settlements: parts.map((part) => ({
            key: part,
            policyDigest: digest,
          })),
        },
      ]);
      const plane = controlPlane({ refuse: parts.slice(0, rejected) });
      await sendDecisionQueue(folder, file, env, plane.send);
      expect(plane.seen.filter(({ path }) => path.endsWith("/settle"))).toEqual(
        parts.map((part) => ({
          path: "/api/v1/runtime/budgets/settle",
          body: {
            call_fingerprint: part,
            policy_digest: digest,
            outcome: "success",
            tokens: 8,
          },
        })),
      );
      expect(
        plane.seen.filter(({ path }) => path.endsWith("/reports")),
      ).toHaveLength(2 - rejected);
    },
  );

  test("a control plane that is down keeps the queue; the retry sends the same keys", async () => {
    const { folder, file } = queueFolder([item("k:1"), item("k:2")]);
    const plane = controlPlane({ failFirst: 2 });
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(readStatus(folder)).toMatchObject({
      state: "degraded",
      sent: 0,
      retryAfter: expect.any(Number),
    });
    expect(queued(folder)).toHaveLength(2);
    await sendDecisionQueue(folder, file, env, plane.send);
    const keysSent = plane.seen
      .filter(({ path }) => path.endsWith("/decisions"))
      .map((call) =>
        call.body.decisions.map(
          (entry: { idempotency_key: string }) => entry.idempotency_key,
        ),
      );
    expect(keysSent).toEqual([
      ["k:1", "k:2"],
      ["k:1", "k:2"],
    ]);
    expect(readStatus(folder)).toMatchObject({ state: "ok", sent: 2 });
    expect(plane.rows.size).toBe(2);
  });

  test.each([
    { url: "https://other.example" },
    { workspace: "other" },
    { environment: "production" },
    {},
  ])(
    "quarantines waiting decisions and receipts after reconnecting (%j)",
    async (changed) => {
      const { folder, file } = queueFolder([
        item("k:1"),
        {
          type: "step",
          item: { receipt: { text: "work from the old connection" } },
        },
        { type: "outcome", key: "k:1", outcome: "failure" },
      ]);
      const plane = controlPlane({ failFirst: 2 });
      await sendDecisionQueue(folder, file, env, plane.send);
      expect(plane.seen).toHaveLength(2);
      writeFileSync(
        file,
        JSON.stringify({
          ...JSON.parse(readFileSync(file, "utf8")),
          ...changed,
        }),
      );
      const currentEnv = Object.keys(changed).length
        ? env
        : { ...env, NODRAIL_CREDENTIAL: "new-token" };
      await sendDecisionQueue(folder, file, currentEnv, plane.send);
      expect(plane.seen).toHaveLength(2);
      expect(queued(folder)).toHaveLength(3);
      expect(readStatus(folder)?.error).toContain(
        "url" in changed
          ? "Pair NODRAIL_URL"
          : "another or unbound destination",
      );
    },
  );

  const step = (id: string) => ({
    type: "step",
    item: { run: { key: "r" }, step: { id, agent: "dev" }, event: "started" },
  });
  /** Moves the clock on, past the rest of what was set aside. */
  const later = (seconds: number) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => void vi.useRealTimers());
    vi.setSystemTime(Date.now() + seconds * 1_000);
  };

  test("one it fails on, while it works, holds up nothing: it is set aside with its outcome, and tried again", async () => {
    const keys = Array.from({ length: 12 }, (_, index) => `k:${index}`);
    const { folder, file } = queueFolder([
      ...keys.map(item),
      step("bad"),
      step("good"),
      item("k:after"),
      { type: "outcome", key: "k:7", outcome: "success" },
      { type: "outcome", key: "k:8", outcome: "success" },
    ]);
    const failing = { on: true };
    const plane = controlPlane({
      failOn: (key) => failing.on && (key === "k:7" || key === "bad"),
    });
    await sendDecisionQueue(folder, file, env, plane.send);
    expect([...plane.rows.keys()]).toEqual([
      ...keys.filter((key) => key !== "k:7"),
      "k:after",
    ]);
    // 12 decisions, a step and an outcome are in; nothing is lost.
    const status = readStatus(folder);
    expect(status).toMatchObject({
      sent: 14,
      rejected: 0,
      retrying: { error: "HTTP_503" },
    });
    expect(status?.retryAfter).toBeUndefined();
    const aside = queued(folder) as { type: string }[];
    expect(aside.map(({ type }) => type)).toEqual([
      "decision",
      "step",
      "outcome",
    ]);

    failing.on = false;
    later(31);
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(readStatus(folder)).toMatchObject({ sent: 17, rejected: 0 });
    expect(readStatus(folder)?.retrying).toBeUndefined();
    expect(queued(folder)).toEqual([]);
  });

  test("an outcome it fails on holds up nothing, and only the request that failed goes again", async () => {
    const target = (key: string) => ({ key, policyDigest: "a".repeat(64) });
    const { folder, file } = queueFolder([
      item("copilot:1#0"),
      item("copilot:1#1"),
      {
        type: "outcome",
        key: "copilot:1",
        outcome: "success",
        settlements: [target("settles"), target("sticks")],
      },
    ]);
    enqueue(folder, {
      type: "outcome",
      key: "copilot:1#0",
      outcome: "success",
    });
    const failing = { on: true };
    const plane = controlPlane({
      failOn: (key) =>
        failing.on && (key === "sticks" || key === "copilot:1#1:outcome"),
    });
    await sendDecisionQueue(folder, file, env, plane.send);
    // Two decisions, a settlement, and the first action's report, twice.
    expect(readStatus(folder)).toMatchObject({
      sent: 5,
      rejected: 0,
      retrying: { error: "HTTP_503" },
    });
    failing.on = false;
    plane.seen.length = 0;
    later(31);
    await sendDecisionQueue(folder, file, env, plane.send);
    const again = plane.seen
      .map(({ body }) => body.call_fingerprint ?? body.report_key)
      .filter(Boolean);
    expect(again).toEqual(["sticks", "copilot:1#1:outcome"]);
    expect(readStatus(folder)).toMatchObject({ sent: 7, rejected: 0 });
    expect(queued(folder)).toEqual([]);
  });

  test("one it keeps failing on is dropped after a day, and counted", async () => {
    const { folder, file } = queueFolder([item("k:1"), item("k:2")]);
    const plane = controlPlane({ failOn: (key) => key === "k:1" });
    await sendDecisionQueue(folder, file, env, plane.send);
    later(23 * 3_600);
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(queued(folder)).toHaveLength(1);
    later(2 * 3_600);
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(queued(folder)).toEqual([]);
    expect(readStatus(folder)).toMatchObject({
      sent: 1,
      rejected: 1,
      lastRejection: "HTTP_503",
    });
  });

  test.each(["k:1", "s"])(
    "a moment's failure costs %s no place in the order",
    async (once) => {
      const { folder, file } = queueFolder([
        item("k:1"),
        step("s"),
        item("k:2"),
      ]);
      let failures = 1;
      const plane = controlPlane({
        failOn: (key) => key === once && failures-- > 0,
      });
      await sendDecisionQueue(folder, file, env, plane.send);
      expect([...plane.rows.keys()]).toEqual(["k:1", "k:2"]);
      expect(readStatus(folder)).toMatchObject({ sent: 3, rejected: 0 });
      expect(queued(folder)).toEqual([]);
    },
  );

  test("a failure after the decisions went in counts nothing twice", async () => {
    const { folder, file } = queueFolder([
      item("k:1"),
      { type: "outcome", key: "k:1", outcome: "failure" },
    ]);
    let calls = 0;
    const plane = controlPlane();
    const flaky = (async (url: string, init: RequestInit) => {
      calls += 1;
      if (calls === 2) throw new Error("connection reset");
      return plane.send(url, init);
    }) as unknown as typeof fetch;
    await sendDecisionQueue(folder, file, env, flaky);
    expect(readStatus(folder)).toMatchObject({
      sent: 0,
      error: "connection reset",
    });
    await sendDecisionQueue(folder, file, env, flaky);
    expect(readStatus(folder)).toMatchObject({ state: "ok", sent: 2 });
    expect(plane.rows.size).toBe(1);
  });

  test("refusals are counted and never resent", async () => {
    const { folder, file } = queueFolder([
      item("k:1"),
      item("k:bad"),
      { type: "outcome", key: "k:bad", outcome: "success" },
    ]);
    const plane = controlPlane({ refuse: ["k:bad"] });
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(readStatus(folder)).toMatchObject({
      state: "degraded",
      sent: 1,
      rejected: 2,
      lastRejection: "IDEMPOTENCY_CONFLICT",
    });
    expect(queued(folder)).toEqual([]);
    const forbidden = queueFolder([item("k:2")]);
    await sendDecisionQueue(forbidden.folder, forbidden.file, env, (async (
      url: string,
    ) =>
      url.endsWith("/capabilities")
        ? Response.json({ features: [] })
        : Response.json(
            { error: { code: "FORBIDDEN" } },
            { status: 403 },
          )) as unknown as typeof fetch);
    expect(readStatus(forbidden.folder)).toMatchObject({
      rejected: 1,
      lastRejection: "FORBIDDEN",
    });
  });

  test("a credential that isn't set degrades sending and keeps the queue", async () => {
    const { folder, file } = queueFolder([item("k:1")]);
    await sendDecisionQueue(
      folder,
      file,
      { NODRAIL_URL: env.NODRAIL_URL },
      controlPlane().send,
    );
    expect(readStatus(folder)).toMatchObject({
      state: "degraded",
      error: "NODRAIL_CREDENTIAL isn't set",
    });
    expect(queued(folder)).toHaveLength(1);
  });
});

describe("end to end, detached", () => {
  const got: { url: string; body: any; auth: string | undefined }[] = [];
  let url = "";
  const server = createServer((request: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      got.push({
        url: request.url ?? "",
        body,
        auth: request.headers.authorization,
      });
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify(
          request.url?.endsWith("/capabilities")
            ? { features: CONTROL_PLANE_FEATURES }
            : request.url?.endsWith("/decisions")
              ? {
                  results: body.decisions.map(
                    (entry: { idempotency_key: string }) => ({
                      key: entry.idempotency_key,
                      action_id: "row-1",
                    }),
                  ),
                }
              : { recorded: true },
        ),
      );
    });
  });
  beforeAll(
    () =>
      new Promise<void>((done) =>
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
          done();
        }),
      ),
  );
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  test("the hook queues the decision and its sender records it in Nodrail", async () => {
    const { rules, file } = project(url);
    const home = fresh("nodrail-home-");
    const restore = homeAt(home);
    process.env.NODRAIL_CREDENTIAL = "ndr_000000000000_secret";
    process.env.NODRAIL_URL = url;
    let warned = "";
    try {
      const result = await cli(
        ["hook", rules, "--report", file],
        pre("toolu_9"),
      );
      expect(result.code).toBe(0);
      warned = result.stderr;
    } finally {
      restore();
      delete process.env.NODRAIL_CREDENTIAL;
      delete process.env.NODRAIL_URL;
    }
    // The sender is a detached process: on a busy Windows runner it can take
    // well over ten seconds to start, so wait until shortly before the
    // test's own deadline rather than a fixed count.
    const waited = Date.now();
    const deadline = waited + 25_000;
    const sent = () => got.filter(({ url }) => url.endsWith("/decisions"));
    while (sent().length === 0 && Date.now() < deadline)
      await new Promise((done) => setTimeout(done, 100));
    // When nothing arrived, say whether the hook warned (it never queued)
    // or the sender never reached the server in the time waited.
    // And what the folder holds: a queue the sender never took, the lock it
    // still holds (alive, or never started), or the status it ended with.
    const folder = decisionFolder(
      home,
      file,
      decisionDestination(file, { ...env, NODRAIL_URL: url }).binding,
    );
    const left = (() => {
      try {
        return readdirSync(folder, { recursive: true });
      } catch (error) {
        return (error as Error).message;
      }
    })();
    const seen = `after ${Date.now() - waited} ms the server saw ${JSON.stringify(got.map(({ url }) => url))}; the hook warned: ${JSON.stringify(warned)}; the folder held ${JSON.stringify(left)} with status ${JSON.stringify(readStatus(folder))}`;
    // It asks what the control plane reads first, and keeps the answer.
    expect(got[0], seen).toMatchObject({
      url: "/api/v1/runtime/capabilities",
    });
    expect(sent()[0], seen).toMatchObject({
      url: "/api/v1/runtime/decisions",
      auth: "Bearer ndr_000000000000_secret",
      body: { decisions: [{ verdict: "allow", tool: "files" }] },
    });
    expect(existsSync(self[2]!)).toBe(true);
  }, 30_000);
});
