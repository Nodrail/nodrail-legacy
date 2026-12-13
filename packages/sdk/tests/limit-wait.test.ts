import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { releaseDispatchOutcome, runLimitGate } from "../src/hook-run-limit.ts";
import { read, type FullLease } from "../src/lease-store.ts";
import { admitWaiting } from "../src/limit-wait.ts";
import { runLimitsOf } from "../src/policies.ts";
import { compilePolicies } from "../src/yaml.ts";

// A run limit's bounded wait (engine level 12): a call that finds the
// limit full is held for at most `wait` seconds while another call holds
// the slot, then let in, or denied naming the holder and when to retry.

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);

const policy = (wait: string) => {
  const compiled = compile(`- required_engine_version: 12
- run_limit: One heavy suite at a time
  id: heavy
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }
${wait}`);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  return compiled.document;
};

function clone() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-wait-")),
  );
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  if (spawnSync("git", ["init", "--quiet"], { cwd: root }).status !== 0)
    throw new Error("could not initialize Git test repo");
  return root;
}

const call = (cwd: string, session: string, id: string) =>
  JSON.stringify({
    hook_event_name: "PreToolUse",
    session_id: session,
    tool_use_id: id,
    cwd,
    tool_name: "Bash",
    tool_input: { command: "./heavy.sh" },
  });

const place = (cwd: string, document: ReturnType<typeof policy>) => ({
  document,
  connected: false,
  env: { HOME: cwd },
  now: new Date(),
  host: "claude-code",
});

describe("compiling wait", () => {
  test.each([
    ["  wait: 0", "from 1 to 10"],
    ["  wait: 11", "from 1 to 10"],
    ["  wait: 1.5", "from 1 to 10"],
    ["  wait: 5\n  mode: warn", "never holds a call"],
  ])("%s is refused", (fields, said) => {
    const compiled = compile(`- required_engine_version: 12
- run_limit: Heavy
  max_active_runs: 1
  count: calls
  command: { prefix: x }
${fields}`);
    expect(compiled.ok).toBe(false);
    expect(JSON.stringify(compiled)).toContain(said);
  });

  test("it needs engine level 12 on a limit the hook counts, 13 on another", () => {
    const old = compile(`- required_engine_version: 11
- run_limit: Two sessions
  max_active_runs: 2
  per: key.issue
  wait: 5
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }`);
    expect(JSON.stringify(old)).toContain(
      "wait needs required_engine_version: 12",
    );
    const shared = compile(`- required_engine_version: 12
- run_limit: Two runs
  max_active_runs: 2
  across: environment
  wait: 5`);
    expect(JSON.stringify(shared)).toContain(
      "on a limit only a control plane counts needs required_engine_version: 13",
    );
    const runs = compile(`- required_engine_version: 12
- run_limit: Two runs here
  max_active_runs: 2
  wait: 5`);
    expect(JSON.stringify(runs)).toContain(
      "on a limit only a control plane counts needs required_engine_version: 13",
    );
  });
});

describe("a call that waits for a slot", () => {
  test("the final admission gets only the remaining wait and one second for the lock", () => {
    const cwd = clone();
    const document = policy("  wait: 2");
    const where = place(cwd, document);
    expect(runLimitGate(call(cwd, "a", "a1"), where).refusal).toBeUndefined();
    const [holder] = read(join(cwd, ".git", "nodrail", "leases.json"));
    const full: FullLease[] = [
      {
        limit: { id: "heavy", max: 1, count: "calls" },
        active: 1,
        holder: holder!,
      },
    ];
    const began = where.now.getTime();
    let time = began;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => time);
    const pause = vi
      .spyOn(Atomics, "wait")
      .mockImplementation((_, __, ___, ms) => {
        time += Number(ms);
        return "timed-out";
      });
    onTestFinished(() => {
      pause.mockRestore();
      clock.mockRestore();
    });
    const admit = vi.fn((_now: Date, lockWait?: number) => {
      time += lockWait ?? 0;
      return { full };
    });
    const answer = admitWaiting(
      { admit, peek: () => (time < began + 1750 ? full : []) },
      runLimitsOf(document),
      where.now,
    );
    expect(admit.mock.calls).toEqual([
      [where.now],
      [new Date(began + 1750), 1250],
    ]);
    expect(answer.wait).toMatchObject({ waited_ms: 3000, outcome: "denied" });
  });

  test("is denied once its wait is up, naming the holder and when to retry", () => {
    const cwd = clone();
    const document = policy("  wait: 1");
    expect(
      runLimitGate(call(cwd, "a", "a1"), place(cwd, document)).refusal,
    ).toBeUndefined();
    const began = Date.now();
    const refused = runLimitGate(call(cwd, "b", "b1"), place(cwd, document));
    const took = Date.now() - began;
    expect(took).toBeGreaterThanOrEqual(1000);
    expect(took).toBeLessThan(3000);
    expect(refused.refusal).toContain("the oldest is session ");
    expect(refused.refusal).toContain(
      "This call waited 1 s for a slot. Retry after 1 s or more: too few recent calls say when a slot frees.",
    );
  });

  test("without wait, it is denied at once", () => {
    const cwd = clone();
    const document = policy("");
    runLimitGate(call(cwd, "a", "a1"), place(cwd, document));
    const began = Date.now();
    const refused = runLimitGate(call(cwd, "b", "b1"), place(cwd, document));
    expect(Date.now() - began).toBeLessThan(1000);
    expect(refused.refusal).not.toContain("waited");
  });

  test("goes ahead as soon as another process gives the slot back, within its wait", async () => {
    const cwd = clone();
    const document = policy("  wait: 5");
    expect(
      runLimitGate(call(cwd, "a", "a1"), place(cwd, document)).refusal,
    ).toBeUndefined();
    const store = fileURLToPath(
      new URL("../src/lease-store.ts", import.meta.url),
    );
    const tsx = pathToFileURL(
      createRequire(import.meta.url).resolve("tsx"),
    ).href;
    const script = join(cwd, "release.mts");
    writeFileSync(
      script,
      `import { releaseLeases } from ${JSON.stringify(pathToFileURL(store).href)};
await new Promise((done) => setTimeout(done, 1500));
releaseLeases(${JSON.stringify(join(cwd, ".git", "nodrail"))}, { session: "a", call: "a1" });
`,
    );
    const child = spawn(process.execPath, ["--import", tsx, script], {
      stdio: "ignore",
    });
    const exited = new Promise((done) => child.on("close", done));
    // Let the child start before this thread blocks in the wait.
    await new Promise((done) => setTimeout(done, 200));
    const began = Date.now();
    const answer = runLimitGate(call(cwd, "b", "b1"), place(cwd, document));
    const took = Date.now() - began;
    await exited;
    expect(answer.refusal).toBeUndefined();
    expect(took).toBeGreaterThan(500);
    expect(took).toBeLessThan(5000);
  }, 30_000);
});

describe("waiting, with other processes", () => {
  const src = (file: string) =>
    JSON.stringify(
      pathToFileURL(fileURLToPath(new URL(`../src/${file}`, import.meta.url)))
        .href,
    );
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

  /** A script run as its own process; `ready` once it has started. */
  function child(cwd: string, name: string, body: string) {
    const script = join(cwd, `${name}.mts`);
    const ready = join(cwd, `${name}.ready`);
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
import { runLimitGate } from ${src("hook-run-limit.ts")};
import { releaseLeases } from ${src("lease-store.ts")};
import { withProcessLock } from ${src("local-lock.ts")};
import { compilePolicies } from ${src("yaml.ts")};
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
void [runLimitGate, releaseLeases, withProcessLock, compilePolicies, sleep];
writeFileSync(${JSON.stringify(ready)}, "");
${body}
`,
    );
    let out = "";
    const process_ = spawn(process.execPath, ["--import", tsx, script], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    process_.stdout.on("data", (chunk) => (out += chunk));
    const exited = new Promise<string>((done) =>
      process_.on("close", () => done(out)),
    );
    const started = (async () => {
      while (!existsSync(ready)) await new Promise((r) => setTimeout(r, 25));
    })();
    return { started, exited, kill: () => process_.kill("SIGKILL") };
  }

  const leases = (cwd: string) => {
    const file = join(cwd, ".git", "nodrail", "leases.json");
    return existsSync(file)
      ? (
          JSON.parse(readFileSync(file, "utf8")) as {
            leases: { session: string }[];
          }
        ).leases
      : [];
  };

  const waiterBody = (cwd: string, session: string, rules: string) => `
const compiled = compilePolicies([{ name: "rules.yaml", text: ${JSON.stringify(rules)} }]);
if (!compiled.ok) throw new Error("policy");
const answer = runLimitGate(${JSON.stringify(call(cwd, session, `${session}1`))}, {
  document: compiled.document, connected: false, env: { HOME: ${JSON.stringify(cwd)}, NODRAIL_ISSUE: "ENG-1" },
  now: new Date(), host: "claude-code",
});
console.log(JSON.stringify({ refusal: answer.refusal ?? null }));
`;

  const ONE = (wait: number) => `- required_engine_version: 12
- run_limit: One heavy suite at a time
  id: heavy
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }
  wait: ${wait}
`;

  const outcome = (cwd: string, session: string, id: string) =>
    JSON.stringify({
      hook_event_name: "PostToolUse",
      session_id: session,
      tool_use_id: id,
      cwd,
      tool_name: "Bash",
      tool_input: { command: "./heavy.sh" },
    });

  test("two waiters, one slot freed: exactly one is let in", async () => {
    const cwd = clone();
    const rules = ONE(6);
    const document = compile(rules);
    if (!document.ok) throw new Error("policy");
    runLimitGate(call(cwd, "a", "a1"), place(cwd, document.document));
    const waiters = ["w", "v"].map((session) =>
      child(cwd, session, waiterBody(cwd, session, rules)),
    );
    await Promise.all(waiters.map((each) => each.started));
    await new Promise((done) => setTimeout(done, 1500));
    releaseDispatchOutcome(
      JSON.parse(outcome(cwd, "a", "a1")),
      place(cwd, document.document),
    );
    const answers = (await Promise.all(waiters.map((each) => each.exited))).map(
      (out) =>
        JSON.parse(out.trim().split("\n").at(-1)!) as {
          refusal: string | null;
        },
    );
    expect(answers.filter((answer) => answer.refusal === null)).toHaveLength(1);
    expect(answers.find((answer) => answer.refusal)?.refusal).toContain(
      "waited 6 s for a slot",
    );
    expect(leases(cwd)).toHaveLength(1);
  }, 30_000);

  test("a waiter killed mid-wait holds nothing", async () => {
    const cwd = clone();
    const rules = ONE(8);
    const document = compile(rules);
    if (!document.ok) throw new Error("policy");
    runLimitGate(call(cwd, "a", "a1"), place(cwd, document.document));
    const waiter = child(cwd, "w", waiterBody(cwd, "w", rules));
    await waiter.started;
    await new Promise((done) => setTimeout(done, 1500));
    waiter.kill();
    await waiter.exited;
    releaseDispatchOutcome(
      JSON.parse(outcome(cwd, "a", "a1")),
      place(cwd, document.document),
    );
    expect(leases(cwd)).toEqual([]);
  }, 30_000);

  test("a call that waits on two stores goes in only when both have room", async () => {
    const home = clone();
    const rules = `- required_engine_version: 12
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE] }
- run_limit: One session per issue here
  id: solo
  max_active_runs: 1
  per: key.issue
  wait: 8
- run_limit: One heavy suite on this machine
  id: heavy
  max_active_runs: 1
  count: calls
  across: machine
  command: { prefix: ./heavy.sh }
  wait: 8
`;
    const document = compile(rules);
    if (!document.ok) throw new Error(JSON.stringify(document.issues));
    const here = {
      ...place(home, document.document),
      env: { HOME: home, NODRAIL_ISSUE: "ENG-1" },
    };
    expect(runLimitGate(call(home, "a", "a1"), here).refusal).toBeUndefined();
    const waiter = child(home, "w", waiterBody(home, "w", rules));
    await waiter.started;
    const began = Date.now();
    await new Promise((done) => setTimeout(done, 1500));
    // The machine's slot frees; the clone's (a's session on ENG-1) doesn't.
    releaseDispatchOutcome(JSON.parse(outcome(home, "a", "a1")), here);
    await new Promise((done) => setTimeout(done, 1500));
    runLimitGate(
      JSON.stringify({
        hook_event_name: "SessionEnd",
        session_id: "a",
        cwd: home,
      }),
      here,
    );
    const answer = JSON.parse((await waiter.exited).trim()) as {
      refusal: string | null;
    };
    const took = Date.now() - began;
    expect(answer.refusal).toBeNull();
    expect(took).toBeGreaterThan(2500);
    expect(took).toBeLessThan(8000);
  }, 30_000);

  test("a waiting call is refused while another process still holds the store lock", async () => {
    const cwd = clone();
    const document = policy("  wait: 2");
    runLimitGate(call(cwd, "a", "a1"), place(cwd, document));
    const store = join(cwd, ".git", "nodrail");
    const locked = join(cwd, "locked");
    const released = join(cwd, "released");
    // The marker records whether the lock was still held at refusal.
    const locker = child(
      cwd,
      "locker",
      `await sleep(400);
releaseLeases(${JSON.stringify(store)}, { session: "a", call: "a1" });
withProcessLock(${JSON.stringify(join(store, "leases.json.lock"))}, () => {
  writeFileSync(${JSON.stringify(locked)}, "");
  const until = Date.now() + 12_000;
  while (Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  writeFileSync(${JSON.stringify(released)}, "");
});`,
    );
    try {
      await locker.started;
      const answer = runLimitGate(call(cwd, "b", "b1"), place(cwd, document));
      expect(answer.refusal).toContain("busy");
      expect(existsSync(locked)).toBe(true);
      expect(existsSync(released)).toBe(false);
    } finally {
      locker.kill();
      await locker.exited;
    }
  }, 30_000);
});
