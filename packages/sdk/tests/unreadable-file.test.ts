// A file that can't be read isn't an empty one: what hooks and senders keep
// is never rewritten from nothing because Windows refused to open it for a
// moment, as it does while another program has it open.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { sendDecisionQueue } from "../src/decision-sender.ts";
import { reachFile, reachOf } from "../src/hook-unreachable.ts";
import { admitLeases, type LeaseLimit } from "../src/lease-store.ts";
import { runHook } from "../src/run-hook.ts";
import { runKey } from "../src/run-key.ts";
import { sendSpool } from "../src/telemetry.ts";
import { compilePolicies } from "../src/yaml.ts";
import { storeClock } from "./support/store-clock.ts";

const real = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  return {
    readFileSync: fs.readFileSync,
    openSync: fs.openSync,
    readdirSync: fs.readdirSync,
    renameSync: fs.renameSync,
    rmSync: fs.rmSync,
  };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: vi.fn(fs.readFileSync),
    openSync: vi.fn(fs.openSync),
    readdirSync: vi.fn(fs.readdirSync),
    renameSync: vi.fn(fs.renameSync),
    rmSync: vi.fn(fs.rmSync),
  };
});
const fs = await import("node:fs");

const CODES = ["EPERM", "EACCES", "EBUSY"];

/**
 * Reads of `file` fail with `code`: `times` of them, after `after` that
 * work. Returns how many failed.
 */
function refuse(
  file: string,
  code: string,
  { times = 1, after = 0 }: { times?: number; after?: number } = {},
) {
  let reads = 0;
  let failed = 0;
  const check = (path: unknown) => {
    if (path === file && ++reads > after && failed < times) {
      failed += 1;
      throw Object.assign(new Error(`${code}: held open`), { code });
    }
  };
  vi.mocked(fs.openSync).mockImplementation((path, flags, mode) => {
    check(path);
    return real.openSync(path, flags, mode);
  });
  vi.mocked(fs.readFileSync).mockImplementation(((
    ...args: Parameters<typeof real.readFileSync>
  ) => {
    check(args[0]);
    return real.readFileSync(...args);
  }) as typeof real.readFileSync);
  return () => failed;
}
const allow = () => {
  vi.mocked(fs.openSync).mockImplementation(real.openSync);
  vi.mocked(fs.readFileSync).mockImplementation(real.readFileSync);
};

const json = (file: string) => JSON.parse(real.readFileSync(file, "utf8"));

function folder() {
  const root = mkdtempSync(join(tmpdir(), "nodrail-unreadable-"));
  onTestFinished(() => {
    allow();
    for (const step of ["readdirSync", "renameSync", "rmSync"] as const)
      vi.mocked(fs[step]).mockImplementation(real[step] as never);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// What is tried again is timed by a clock the machine's load doesn't move.
let clock: { now: number };
beforeEach(() => {
  clock = storeClock();
  const before = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...before, value: "win32" });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", before);
  });
});

const compiled = compilePolicies([
  {
    name: "rules.yaml",
    text: `- required_engine_version: 11
- budget: Shared publishing
  id: daily
  count: { tool: outbox, operation: publish }
  limit: 5
  per: day
  timezone: UTC
  across: environment
  unreachable: allow
`,
  },
]);
if (!compiled.ok) throw new Error(JSON.stringify(compiled));
const { document } = compiled;

function reaching(now: () => number = Date.now) {
  const home = folder();
  const file = reachFile(home, "x");
  return { home, file, reach: reachOf(document, { home, url: "x" }, now)! };
}

describe("what the control plane last said", () => {
  // `told` looks at the file once before it changes it.
  const CHANGE = { after: 1 };

  test.each(CODES)(
    "a change whose read fails once with %s loses no answer and no stop",
    (code) => {
      const { file, reach } = reaching();
      reach.told("run-a", true);
      reach.told("run-b", false);
      const failed = refuse(file, code, CHANGE);
      expect(reach.told("run-c", true)).toBe(true);
      expect(failed()).toBe(1);
      allow();
      expect(Object.keys(json(file).clear).sort()).toEqual(["run-a", "run-c"]);
      expect(Object.keys(json(file).stopped)).toEqual(["run-b"]);
    },
  );

  test.each(CODES)(
    "a file that stays unreadable with %s is left as it is, and the answer isn't kept",
    (code) => {
      const { file, reach } = reaching();
      reach.told("run-a", true);
      const before = real.readFileSync(file, "utf8");
      refuse(file, code, { times: Infinity });
      expect(reach.told("run-c", true)).toBe(false);
      reach.unanswered();
      expect(real.readFileSync(file, "utf8")).toBe(before);
      // Nothing is clear, or said to be, while it can't be read.
      expect(reach.standing("run-a")).toBe("none");
      allow();
      expect(reach.standing("run-a")).toBe("clear");
    },
  );

  test("a look at a file that stays unreadable is short", () => {
    const { file, reach } = reaching();
    reach.told("run-a", true);
    refuse(file, "EBUSY", { times: Infinity });
    const started = clock.now;
    reach.open();
    expect(clock.now - started).toBeGreaterThanOrEqual(100);
    expect(clock.now - started).toBeLessThan(150);
  });

  test.each(CODES)("a look that fails once with %s is tried again", (code) => {
    const { file, reach } = reaching();
    reach.told("run-a", true);
    reach.unanswered();
    let failed = refuse(file, code);
    expect(reach.standing("run-a")).toBe("clear");
    expect(failed()).toBe(1);
    failed = refuse(file, code);
    expect(reach.open()).toBe(true);
    expect(failed()).toBe(1);
    refuse(file, code);
    reach.answered();
    allow();
    expect(reach.open()).toBe(false);
  });

  test("a failure Windows doesn't give for an open file isn't empty either", () => {
    const { file, reach } = reaching();
    reach.told("run-a", true);
    const failed = refuse(file, "EIO", CHANGE);
    expect(reach.told("run-c", true)).toBe(false);
    expect(failed()).toBe(1);
    expect(Object.keys(json(file).clear)).toEqual(["run-a"]);
  });

  test.each(["", "{", "[]", '{"clear":{"run-a":"x"}}'])(
    "a file that holds %j, which no hook writes, clears no run and is replaced",
    (text) => {
      const { file, reach } = reaching();
      reach.told("run-a", true);
      writeFileSync(file, text);
      expect(reach.standing("run-a")).toBe("none");
      expect(reach.told("run-c", true)).toBe(true);
      expect(reach.standing("run-a")).toBe("none");
      expect(reach.standing("run-c")).toBe("clear");
    },
  );

  test("a hook whose clock is some ms behind keeps the others' answers and stops", () => {
    let now = 5_000_000;
    const { home, file, reach } = reaching(() => now);
    const behind = reachOf(document, { home, url: "x" }, () => now - 15)!;
    reach.told("run-a", true);
    reach.told("run-b", false);
    expect(behind.told("run-c", true)).toBe(true);
    now += 100;
    expect(reach.standing("run-a")).toBe("clear");
    expect(Object.keys(json(file).stopped)).toEqual(["run-b"]);
  });
});

describe("the leases an earlier nodrail kept", () => {
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  const limit: LeaseLimit = { id: "solo", max: 1, count: "sessions" };
  const keyLimits = [{ id: "solo", key: "issue" }];
  const take = (root: string) =>
    admitLeases(root, {
      session: "b",
      run: "acme/app/b",
      now: new Date(),
      claims: [{ limit, value: "ENG-1" }],
      counted: ["solo"],
      keyLimits,
    });
  function carried() {
    const root = folder();
    const file = join(root, "leases", "key-0123456789abcdef.json");
    mkdirSync(join(root, "leases"));
    writeFileSync(
      file,
      JSON.stringify({
        key: "issue=ENG-1",
        holders: [
          {
            session: sha("a").slice(0, 32),
            run: "acme/app/a",
            seen: new Date().toISOString(),
          },
        ],
      }),
    );
    return { root, file };
  }

  test.each(CODES)("still hold when a read fails once with %s", (code) => {
    const { root, file } = carried();
    const failed = refuse(file, code);
    expect(take(root).full).toHaveLength(1);
    expect(failed()).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  test("refuse the call, kept, while they can't be read, and say what to delete", () => {
    const { root, file } = carried();
    refuse(file, "EBUSY", { times: Infinity });
    expect(() => take(root)).toThrow(
      `${file} can't be read (EBUSY: held open). Delete it`,
    );
    expect(existsSync(file)).toBe(true);
    allow();
    expect(take(root).full).toHaveLength(1);
  });

  test("refuse the call while their folder can't be listed", () => {
    const { root } = carried();
    const folder = join(root, "leases");
    vi.mocked(fs.readdirSync).mockImplementation(((
      ...args: Parameters<typeof real.readdirSync>
    ) => {
      if (args[0] === folder)
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return real.readdirSync(...args);
    }) as never);
    expect(() => take(root)).toThrow(`${folder} can't be read`);
    // Nothing in it has changed for longer than a lease lasts.
    const old = new Date(Date.now() - 61 * 60_000);
    utimesSync(folder, old, old);
    expect(take(root).full).toEqual([]);
  });

  test.each(["key-0123456789abcdef.json", "dispatch-leases.json"])(
    "in %s that last changed over an hour ago hold nothing, so can't refuse a call",
    (name) => {
      const { root, file } = carried();
      const old = join(
        name.startsWith("key") ? join(root, "leases") : root,
        name,
      );
      if (old !== file) {
        rmSync(file);
        writeFileSync(old, "{}");
      }
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000);
      refuse(old, "EACCES", { times: Infinity });
      utimesSync(old, at(59), at(59));
      expect(() => take(root)).toThrow("Delete it");
      utimesSync(old, at(61), at(61));
      expect(take(root).full).toEqual([]);
    },
  );

  test("are in the store before their files are deleted", () => {
    const { root, file } = carried();
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (to === join(root, "leases.json"))
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      real.renameSync(from, to);
    });
    expect(() => take(root)).toThrow("ENOSPC");
    expect(existsSync(file)).toBe(true);
    vi.mocked(fs.renameSync).mockImplementation(real.renameSync);
    expect(take(root).full).toHaveLength(1);
  });

  test("a call refused because their file can't be deleted takes no place", () => {
    const { root, file } = carried();
    vi.mocked(fs.rmSync).mockImplementation((path, options) => {
      if (path === file)
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      real.rmSync(path, options);
    });
    const other: LeaseLimit = { id: "other", max: 1, count: "sessions" };
    const admit = (session: string) =>
      admitLeases(root, {
        session,
        run: session,
        now: new Date(),
        claims: [{ limit: other, value: "all" }],
        counted: ["other"],
        keyLimits,
      });
    for (const session of ["b", "c"])
      expect(() => admit(session)).toThrow(
        `${file} can't be deleted (EBUSY). Delete it`,
      );
    const kept = json(join(root, "leases.json")).leases;
    expect(kept.map((lease: { limit: string }) => lease.limit)).toEqual([
      "solo",
    ]);
    vi.mocked(fs.rmSync).mockImplementation(real.rmSync);
    expect(admit("d").full).toEqual([]);
    expect(json(join(root, "leases.json")).leases).toHaveLength(2);
    expect(existsSync(join(root, "leases"))).toBe(false);
  });
});

describe("what a sender keeps", () => {
  const status = { state: "degraded", at: "", sent: 3, rejected: 2 };

  test.each(CODES)(
    "the decisions' ids and counts outlast a read that fails once with %s",
    async (code) => {
      const root = folder();
      for (const name of ["ids.json", "status.json"]) {
        writeFileSync(join(root, "ids.json"), '{"call-1":"action-1"}');
        writeFileSync(join(root, "status.json"), JSON.stringify(status));
        const failed = refuse(join(root, name), code);
        // No connection there: it sends nothing, and records why.
        await sendDecisionQueue(root, join(root, "none.json"), {});
        expect(failed()).toBe(1);
        expect(json(join(root, "ids.json"))).toEqual({ "call-1": "action-1" });
        expect(json(join(root, "status.json"))).toMatchObject({
          sent: 3,
          rejected: 2,
        });
      }
    },
  );

  test("a file that stays unreadable is left as it is", async () => {
    for (const name of ["ids.json", "status.json"]) {
      const root = folder();
      writeFileSync(join(root, "ids.json"), '{"call-1":"action-1"}');
      writeFileSync(join(root, "status.json"), JSON.stringify(status));
      const before = real.readFileSync(join(root, name), "utf8");
      refuse(join(root, name), "EBUSY", { times: Infinity });
      await sendDecisionQueue(root, join(root, "none.json"), {});
      expect(real.readFileSync(join(root, name), "utf8")).toBe(before);
    }
  });

  test.each(CODES)(
    "when a report was last refused outlasts a later read that fails once with %s",
    async (code) => {
      const root = folder();
      const file = join(root, "status.json");
      const rejectedAt = "2026-12-01T00:00:00.000Z";
      writeFileSync(file, JSON.stringify({ ...status, rejectedAt }));
      // The first read says what to add to; the second is made to write it.
      const failed = refuse(file, code, { after: 1 });
      await sendDecisionQueue(root, join(root, "none.json"), {});
      expect(failed()).toBe(1);
      expect(json(file)).toMatchObject({ rejected: 2, rejectedAt });
    },
  );

  function telemetry() {
    const root = folder();
    const config = join(root, "telemetry.json");
    writeFileSync(
      config,
      JSON.stringify({
        project: "app",
        traces: {
          endpoint: "https://traces.example",
          protocol: "otlp-http/json",
        },
      }),
    );
    const file = join(root, "status.json");
    writeFileSync(file, JSON.stringify(status));
    return { root, config, file };
  }

  test.each(CODES)(
    "telemetry's counts outlast a read that fails once with %s",
    async (code) => {
      const { root, config, file } = telemetry();
      const failed = refuse(file, code);
      await sendSpool(root, config, {});
      expect(failed()).toBe(1);
      expect(json(file)).toMatchObject({ sent: 3, rejected: 2 });
    },
  );

  test("telemetry's counts stay as they are while they can't be read", async () => {
    const { root, config, file } = telemetry();
    const before = real.readFileSync(file, "utf8");
    refuse(file, "EBUSY", { times: Infinity });
    await sendSpool(root, config, {});
    expect(real.readFileSync(file, "utf8")).toBe(before);
  });
});

describe("the run pinned to a session", () => {
  const hook = (cwd: string, env: Record<string, string>, name: string) =>
    runHook(
      JSON.stringify({
        hook_event_name: name,
        session_id: "s",
        tool_use_id: "t",
        agent_type: "dev",
        agent_id: "a1",
        cwd,
        tool_name: "Bash",
        tool_input: { command: "ls" },
        tool_response: {},
      }),
      { document: run.document, now: new Date(), unmatched: "allow" },
      env,
    );
  const compiledRun = compilePolicies([
    {
      name: "rules.yaml",
      text: `- rule: Commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
`,
    },
  ]);
  if (!compiledRun.ok) throw new Error(JSON.stringify(compiledRun));
  const run = compiledRun;

  /** A session pinned on feat/a, now on feat/b. */
  function pinned() {
    const root = folder();
    const ledger = folder();
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q", "-b", "feat/a");
    const env = { NODRAIL_LEDGER: ledger };
    const key = (pin: boolean) => runKey(root, "s", env, { pin });
    const first = key(true);
    expect(first).toMatch(/feat\/a$/);
    git("symbolic-ref", "HEAD", "refs/heads/feat/b");
    const [name] = real.readdirSync(join(ledger, "sessions"));
    return { root, env, key, first, file: join(ledger, "sessions", `${name}`) };
  }

  test.skipIf(process.platform === "win32")(
    "new session pins are private to the owner",
    () => {
      const { file } = pinned();
      expect(statSync(file).mode & 0o077).toBe(0);
      expect(statSync(dirname(file)).mode & 0o077).toBe(0);
    },
  );

  test.each([true, false])(
    "outlasts a read Windows refuses for a moment (pin: %s)",
    (pin) => {
      const { key, first, file } = pinned();
      const failed = refuse(file, "EBUSY", { times: 2 });
      expect(key(pin)).toBe(first);
      expect(failed()).toBe(2);
    },
  );

  test.each([true, false])(
    "is never guessed while it can't be read (pin: %s)",
    (pin) => {
      const { key, file } = pinned();
      refuse(file, "EBUSY", { times: Infinity });
      expect(() => key(pin)).toThrow("EBUSY");
      // Nor for a failure that isn't Windows'.
      refuse(file, "EIO", { times: Infinity });
      expect(() => key(pin)).toThrow("EIO");
    },
  );

  test("a call is refused while it can't be read, and no other event fails", () => {
    const { root, env, file } = pinned();
    refuse(file, "EACCES", { times: Infinity });
    const call = hook(root, env, "PreToolUse");
    expect(call.stdout).toContain('"deny"');
    expect(call.stdout).toContain("EACCES");
    for (const name of [
      "PostToolUse",
      "PostToolUseFailure",
      "SubagentStart",
      "SubagentStop",
    ])
      expect(hook(root, env, name)).toMatchObject({
        exitCode: 0,
        stdout: "",
        stderr: expect.stringContaining("EACCES") as string,
      });
  });
});
