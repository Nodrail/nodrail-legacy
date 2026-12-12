// What a run limit's wait leaves behind: a `run.waited` record, which no
// decision reads, and how long the calls under a limit took, which the
// refusal's retry-after is estimated from.
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { runLimitGate } from "../src/hook-run-limit.ts";
import { releaseDispatchOutcome } from "../src/lease-give-back.ts";
import { callDurations, retryAfter } from "../src/lease-durations.ts";
import {
  ledgerDirectory,
  MAX_EVENTS,
  readRun,
  readWholeRun,
  record,
  runFile,
} from "../src/ledger.ts";
import { MAX_WAITS } from "../src/record-wait.ts";
import { isAgentEvent, type RunEvent } from "../src/runs.ts";
import { compilePolicies } from "../src/yaml.ts";
import { readRun as releasedReadRun } from "./fixtures/released/ledger-0.16.1.ts";
import { cli } from "./run-cli.ts";
import {
  hookAnswer,
  ledgerEvents,
  scratchRepo,
} from "./support/hook-answers.ts";
import { watchedRepo } from "./support/watched-repo.ts";

const rules = (wait = "  wait: 1\n") => `- required_engine_version: 12
- rule: Commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- run_limit: One heavy suite at a time
  id: heavy
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }
${wait}`;

const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

/** A repository, its policy, and the hook's events in it. */
function project(text = rules()) {
  const { repo } = scratchRepo(text, "nodrail-waits-", "main");
  const compiled = compilePolicies([{ name: "rules.yaml", text }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  const event = (name: string, session: string, id: string) => ({
    hook_event_name: name,
    session_id: session,
    tool_use_id: id,
    cwd: repo,
    tool_name: "Bash",
    tool_input: { command: "./heavy.sh nightly" },
  });
  const env: Record<string, string> = { HOME: repo, NODRAIL_ISSUE: "ENG-77" };
  const place = () => ({
    document: compiled.document,
    connected: false,
    env,
    now: new Date(),
    host: "claude-code",
  });
  const store = join(repo, ".git", "nodrail");
  return {
    repo,
    env,
    store,
    start: (session: string, id: string, more: object = {}) =>
      runLimitGate(
        JSON.stringify({ ...event("PreToolUse", session, id), ...more }),
        place(),
      ),
    send: (name: string, session: string, id: string) =>
      name === "PostToolUse" || name === "PostToolUseFailure"
        ? releaseDispatchOutcome(event(name, session, id), place())
        : runLimitGate(JSON.stringify(event(name, session, id)), place()),
    /** Calls that ended a moment ago, each having taken this many seconds. */
    took: (...seconds: number[]) =>
      writeFileSync(
        join(store, "durations.json"),
        JSON.stringify({
          calls: seconds.map((each) => ({
            limit: "heavy",
            ms: each * 1000,
            at: new Date().toISOString(),
          })),
        }),
      ),
    waits: () =>
      ledgerEvents(ledgerDirectory(repo, env)).filter(
        ({ type }) => type === "run.waited",
      ),
  };
}

describe("run.waited", () => {
  test("records a wait that ended in a denial, and nothing of the call", () => {
    const p = project();
    p.start("a", "a1");
    expect(p.start("b", "b1").refusal).toContain("heavy");
    const [waited, ...more] = p.waits();
    expect(more).toEqual([]);
    expect(waited).toEqual({
      type: "run.waited",
      step: null,
      agent: "main",
      at: expect.any(String),
      key: "claude-code:b1",
      limits: ["heavy"],
      waited_ms: expect.any(Number),
      wait: 1,
      outcome: "denied",
    });
    expect(waited!.waited_ms).toBeGreaterThanOrEqual(1000);
    expect(waited!.waited_ms).toBeLessThan(3000);
    expect(JSON.stringify(waited)).not.toMatch(/heavy\.sh|nightly|ENG-77/);
  });

  test("records a wait that got a slot, under the subagent that waited", async () => {
    const p = project(rules("  wait: 8\n"));
    p.start("a", "a1");
    const freed = spawn("sh", [
      "-c",
      `sleep 1; rm '${join(p.store, "leases.json")}'`,
    ]);
    const answer = p.start("b", "b1", {
      agent_id: "sub-1",
      agent_type: "tester",
    });
    expect(answer.refusal).toBeUndefined();
    if (freed.exitCode === null)
      await new Promise((done) => freed.on("close", done));
    expect(p.waits()).toMatchObject([
      {
        limits: ["heavy"],
        outcome: "admitted",
        wait: 8,
        agent: "tester",
        step: "sub-1",
      },
    ]);
    const ms = p.waits()[0]!.waited_ms as number;
    expect(ms).toBeGreaterThan(200);
    expect(ms).toBeLessThan(8000);
  }, 20_000);

  test("a call that doesn't wait records none", () => {
    const free = project();
    free.start("a", "a1");
    expect(free.waits()).toEqual([]);
    const atOnce = project(rules(""));
    atOnce.start("a", "a1");
    expect(atOnce.start("b", "b1").refusal).toBeDefined();
    expect(atOnce.waits()).toEqual([]);
  });

  test("audit mode holds no call, so it records none", async () => {
    const r = watchedRepo(rules());
    await r.call("Bash", { command: "./heavy.sh" });
    await r.call("Bash", { command: "./heavy.sh" }, { session_id: "s-2" });
    expect(r.watched()).toMatchObject([{ reason: "limit", rule: "heavy" }]);
    expect(r.events().some(({ type }) => type === "run.waited")).toBe(false);
  });

  test("one that can't be written changes no answer, and is said", () => {
    const p = project();
    // A file where the ledger's folder would be.
    p.env.NODRAIL_LEDGER = join(p.repo, "rules.yaml");
    expect(p.start("a", "a1").refusal).toBeUndefined();
    const { refusal, denial } = p.start("b", "b1");
    expect(denial).toMatchObject({ kind: "run_limit", id: "heavy" });
    expect(refusal).toContain("This call waited 1 s for a slot");
    expect(refusal).toContain("this wait wasn't recorded");
  });
});

test("recording waits half a second at most for a run another hook holds", async () => {
  const p = project();
  p.start("a", "a1");
  const directory = ledgerDirectory(p.repo, p.env);
  const held = join(p.repo, "held");
  const holder = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `import { writeFileSync } from "node:fs";
import { withRunLock } from ${JSON.stringify(new URL("../src/ledger.ts", import.meta.url).href)};
withRunLock(${JSON.stringify(directory)}, "session:b", () => {
  writeFileSync(${JSON.stringify(held)}, "");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12_000);
});`,
    ],
    { cwd: join(import.meta.dirname, ".."), stdio: "ignore" },
  );
  onTestFinished(() => void holder.kill("SIGKILL"));
  while (!existsSync(held)) await new Promise((done) => setTimeout(done, 25));
  const began = Date.now();
  const { refusal, denial } = p.start("b", "b1");
  const took = Date.now() - began;
  expect(denial).toMatchObject({ id: "heavy" });
  expect(refusal).toContain("this wait wasn't recorded");
  expect(refusal).toContain("is busy");
  // The limit's own second, then the half second, with room to spare.
  expect(took).toBeGreaterThanOrEqual(1500);
  expect(took).toBeLessThan(3500);
}, 30_000);

const at = "2026-12-12T10:00:00.000Z";
const WAITED: Extract<RunEvent, { type: "run.waited" }> = {
  type: "run.waited",
  step: null,
  agent: "main",
  at,
  limits: ["heavy"],
  waited_ms: 4200,
  wait: 10,
  outcome: "admitted",
};

describe("reading run.waited", () => {
  const ledger = () => mkdtempSync(join(tmpdir(), "nodrail-waited-"));
  const append = (directory: string, event: object) =>
    appendFileSync(
      runFile(directory, "r"),
      `${JSON.stringify({ run: "r", event })}\n`,
    );
  const started: RunEvent = {
    type: "step.started",
    step: "s",
    agent: "qa",
    at,
  };

  test("the released 0.16.1 reads past it", () => {
    const directory = ledger();
    record(directory, "r", started);
    record(directory, "r", WAITED);
    expect(readWholeRun(directory, "r")).toEqual([started, WAITED]);
    expect(releasedReadRun(directory, "r")).toEqual([started]);
  });

  test("a later nodrail's fields and values are read, and never written", () => {
    const directory = ledger();
    const later = { ...WAITED, outcome: "handed_over", queue: 3 };
    expect(() => record(directory, "r", later)).toThrow();
    append(directory, later);
    append(directory, { ...WAITED, wait: 600 });
    expect(readWholeRun(directory, "r")).toMatchObject([
      { outcome: "handed_over" },
      { wait: 600 },
    ]);
  });

  test("it is no agent's work, and no decision reads it", () => {
    expect(isAgentEvent(WAITED)).toBe(false);
    const directory = ledger();
    record(directory, "r", started);
    record(directory, "r", WAITED);
    expect(readRun(directory, "r")).toEqual([started]);
  });

  test("waits never bring a run nearer its most events", () => {
    const directory = ledger();
    const line = (event: object) => `${JSON.stringify({ run: "r", event })}\n`;
    const file = runFile(directory, "r");
    writeFileSync(
      file,
      line(started).repeat(MAX_EVENTS - 1) + line(WAITED).repeat(5),
    );
    expect(readRun(directory, "r")).toHaveLength(MAX_EVENTS - 1);
    appendFileSync(file, line(started));
    expect(() => readRun(directory, "r")).toThrow("Start a new run");
  });

  test("a run keeps a bounded number of them, and the hook says nothing past it", () => {
    const p = project();
    p.start("a", "a1");
    p.start("b", "b1");
    const directory = ledgerDirectory(p.repo, p.env);
    const run = "session:b";
    appendFileSync(
      runFile(directory, run),
      `${JSON.stringify({ run, event: WAITED })}\n`.repeat(MAX_WAITS - 1),
    );
    const { refusal, denial } = p.start("b", "b2");
    expect(denial).toMatchObject({ id: "heavy" });
    expect(refusal).not.toContain("recorded");
    expect(p.waits()).toHaveLength(MAX_WAITS);
  });

  test("runs show says it in words", async () => {
    const r = watchedRepo(rules(), "on");
    const run = "feat/x";
    record(r.ledger, run, WAITED);
    record(r.ledger, run, { ...WAITED, outcome: "denied", waited_ms: 10_000 });
    const was = process.env.NODRAIL_LEDGER;
    process.env.NODRAIL_LEDGER = r.ledger;
    const shown = await cli(["runs", "show", run]);
    if (was === undefined) delete process.env.NODRAIL_LEDGER;
    else process.env.NODRAIL_LEDGER = was;
    expect(shown.stdout).toContain(
      "main waited 4.2 s for run limit heavy: admitted",
    );
    expect(shown.stdout).toContain(
      "main waited 10 s for run limit heavy: denied",
    );
  });
});

describe("how long calls under a limit take", () => {
  const durations = (p: ReturnType<typeof project>) =>
    callDurations(p.store, new Date());

  test("a call's outcome records it, with nothing else of the call", async () => {
    const p = project();
    for (const [id, end] of [
      ["a1", "PostToolUse"],
      ["a2", "PostToolUseFailure"],
    ] as const) {
      p.start("a", id);
      await new Promise((done) => setTimeout(done, 60));
      p.send(end, "a", id);
    }
    expect(durations(p)).toHaveLength(2);
    for (const { limit, ms } of durations(p)) {
      expect(limit).toBe("heavy");
      expect(ms).toBeGreaterThanOrEqual(50);
      expect(ms).toBeLessThan(5000);
    }
    const text = readFileSync(join(p.store, "durations.json"), "utf8");
    expect(
      Object.keys((JSON.parse(text) as { calls: object[] }).calls[0]!).sort(),
    ).toEqual(["at", "limit", "ms"]);
  });

  test("a slot given back with no outcome says nothing of how long calls take", () => {
    const p = project();
    p.start("a", "a1");
    p.send("Stop", "a", "a1");
    expect(existsSync(join(p.store, "leases.json"))).toBe(false);
    expect(durations(p)).toEqual([]);
  });

  test("only the last 20 of a limit are kept", () => {
    const p = project();
    p.start("a", "a1");
    p.took(...Array.from({ length: 20 }, (_, index) => 100 + index));
    p.send("PostToolUse", "a", "a1");
    const kept = durations(p).map(({ ms }) => ms);
    expect(kept).toHaveLength(20);
    expect(kept[0]).toBe(101_000);
    expect(kept.at(-1)).toBeLessThan(60_000);
  });

  test.each([
    ["broken", "{"],
    ["another shape", JSON.stringify({ calls: [{ limit: 1 }] })],
    [
      "beyond belief",
      JSON.stringify({ calls: [{ limit: "heavy", ms: 1e300, at: ago(0) }] }),
    ],
    [
      "from far ahead",
      JSON.stringify({ calls: [{ limit: "heavy", ms: 1, at: ago(-1e6) }] }),
    ],
    ["far too large", `{"calls":[]}${" ".repeat(300_000)}`],
  ])("a file that is %s counts for nothing, and is replaced", (_, text) => {
    const p = project();
    p.start("a", "a1");
    writeFileSync(join(p.store, "durations.json"), text);
    expect(durations(p)).toEqual([]);
    expect(p.start("b", "b1").denial).toMatchObject({ id: "heavy" });
    expect(p.send("PostToolUse", "a", "a1")).toBeNull();
    expect(durations(p)).toHaveLength(1);
  });

  // Neither has an end to read to; Windows has neither.
  test.skipIf(process.platform === "win32").each([
    ["a pipe", (file: string) => void execFileSync("mkfifo", [file])],
    ["a device", (file: string) => symlinkSync("/dev/zero", file)],
  ])(
    "%s in its place is never read, so nothing waits on it",
    (_, make) => {
      const p = project(rules(""));
      p.start("a", "a1");
      const file = join(p.store, "durations.json");
      rmSync(file, { force: true });
      make(file);
      // In a process of its own: a read that never ends blocks its thread.
      const read = execFileSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          `import { callDurations } from ${JSON.stringify(new URL("../src/lease-durations.ts", import.meta.url).href)};
console.log(JSON.stringify(callDurations(${JSON.stringify(p.store)}, new Date())));`,
        ],
        {
          cwd: join(import.meta.dirname, ".."),
          encoding: "utf8",
          timeout: 8000,
          killSignal: "SIGKILL",
        },
      );
      expect(JSON.parse(read)).toEqual([]);
      expect(p.start("b", "b1").denial).toMatchObject({ id: "heavy" });
      expect(p.send("PostToolUse", "a", "a1")).toBeNull();
      expect(durations(p)).toHaveLength(1);
    },
    20_000,
  );

  test("a forged history frees no slot", () => {
    const p = project();
    p.start("a", "a1");
    p.took(0, 0, 0, 0);
    expect(p.start("b", "b1").denial).toMatchObject({ id: "heavy", active: 1 });
  });
});

describe("retry-after", () => {
  test("is the median of the recent calls that ran longer, less what the holder has run", () => {
    expect(retryAfter([30, 60, 90], 0)).toEqual({ seconds: 60, calls: 3 });
    expect(retryAfter([30, 60, 90], 10)).toEqual({ seconds: 50, calls: 3 });
    // Past 70 s, only the calls that ran longer say anything of this one.
    expect(retryAfter([30, 60, 80, 90, 100], 70)).toEqual({
      seconds: 20,
      calls: 3,
    });
    expect(retryAfter([30, 60, 90, 120], 0)).toEqual({ seconds: 75, calls: 4 });
  });

  test("isn't estimated from too few calls, nor for one longer than them all", () => {
    expect(retryAfter([], 0)).toBeNull();
    expect(retryAfter([30, 60], 0)).toBeNull();
    expect(retryAfter([30, 60, 90], 90)).toBeNull();
    // Enough calls, but too few that ran as long as this one has.
    expect(retryAfter([1, 1, 1, 1, 80, 90], 70)).toBeNull();
  });

  test("a denied call is told it, as an estimate", () => {
    const p = project();
    p.start("a", "a1");
    p.took(40, 45, 50);
    expect(p.start("b", "b1").refusal).toMatch(
      /This call waited 1 s for a slot; retry after about 4[34] s, an estimate from how long 3 recent calls under this limit took\./,
    );
  });

  test("a limit that doesn't wait tells it too", () => {
    const p = project(rules(""));
    p.start("a", "a1");
    p.took(300, 300, 300);
    expect(p.start("b", "b1").refusal).toContain(
      "Retry after about 5 min, an estimate from how long 3 recent calls under this limit took.",
    );
  });

  test("is never later than the end of the holder's lease", () => {
    const p = project(rules(""));
    p.start("a", "a1");
    p.took(1500, 1500, 1500);
    const { refusal } = p.start("b", "b1");
    expect(refusal).toContain(
      "Retry after about 10 min, an estimate from how long 3 recent calls under this limit took, and at most until the holder's lease runs out.",
    );
    expect(refusal).toContain("its lease runs out 10 min from now");
  });

  test("a limit that only warns tells no one to retry", () => {
    const p = project(rules("  mode: warn\n"));
    p.start("a", "a1");
    p.took(60, 60, 60);
    const { refusal, warning } = p.start("b", "b1");
    expect(refusal).toBeUndefined();
    expect(warning).toContain("This call goes ahead: the limit only warns.");
    expect(warning).not.toMatch(/retry/i);
  });

  test("a limit across this machine learns from its own store", async () => {
    const p = project(rules("  across: machine\n"));
    // What the calls really took: a slow machine adds to each one's 1.1 s.
    let longest = 0;
    for (const id of ["a1", "a2", "a3"]) {
      const started = performance.now();
      p.start("a", id);
      await new Promise((done) => setTimeout(done, 1100));
      p.send("PostToolUse", "a", id);
      longest = Math.max(longest, (performance.now() - started) / 1000);
    }
    expect(callDurations(p.store, new Date())).toEqual([]);
    p.start("a", "a4");
    const [, seconds] =
      /Retry after about (\d+) s, an estimate from how long 3 recent calls/.exec(
        p.start("b", "b1").refusal ?? "",
      ) ?? [];
    expect(Number(seconds)).toBeGreaterThanOrEqual(1);
    expect(Number(seconds)).toBeLessThanOrEqual(Math.ceil(longest));
  });

  test("with too little history, nothing is claimed", () => {
    const p = project();
    p.start("a", "a1");
    p.took(40, 45);
    const { refusal } = p.start("b", "b1");
    expect(refusal).toContain(
      "This call waited 1 s for a slot. Retry after 1 s or more: too few recent calls say when a slot frees.",
    );
    expect(refusal).not.toContain("about 1 s");
  });

  test("the hook's own answer carries it", async () => {
    const r = watchedRepo(rules(), "on");
    await r.call("Bash", { command: "./heavy.sh" });
    const denied = await r.call(
      "Bash",
      { command: "./heavy.sh" },
      { session_id: "s-2" },
    );
    expect(hookAnswer(denied.stdout)).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining(
        "Retry after 1 s or more",
      ),
    });
  });
});
