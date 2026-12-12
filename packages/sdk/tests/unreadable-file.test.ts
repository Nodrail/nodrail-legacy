// A file that can't be read isn't an empty one: what hooks and senders keep
// is never rewritten from nothing because Windows refused to open it for a
// moment, as it does while another program has it open.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { sendDecisionQueue } from "../src/decision-sender.ts";
import { reachFile, reachOf } from "../src/hook-unreachable.ts";
import { admitLeases, type LeaseLimit } from "../src/lease-store.ts";
import { sendSpool } from "../src/telemetry.ts";
import { compilePolicies } from "../src/yaml.ts";

const real = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  return { readFileSync: fs.readFileSync, rmSync: fs.rmSync };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: vi.fn(fs.readFileSync),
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
  vi.mocked(fs.readFileSync).mockImplementation(((
    ...args: Parameters<typeof real.readFileSync>
  ) => {
    if (args[0] === file && ++reads > after && failed < times) {
      failed += 1;
      throw Object.assign(new Error(`${code}: held open`), { code });
    }
    return real.readFileSync(...args);
  }) as typeof real.readFileSync);
  return () => failed;
}
const allow = () =>
  vi.mocked(fs.readFileSync).mockImplementation(real.readFileSync);

const json = (file: string) => JSON.parse(real.readFileSync(file, "utf8"));

function folder() {
  const root = mkdtempSync(join(tmpdir(), "nodrail-unreadable-"));
  onTestFinished(() => {
    allow();
    vi.mocked(fs.rmSync).mockImplementation(real.rmSync);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

beforeEach(() => {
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
      expect(reach.recentlyClear("run-a")).toBe(false);
      allow();
      expect(reach.recentlyClear("run-a")).toBe(true);
    },
  );

  test.each(CODES)(
    "a stop that can't be added removes the file, tried again while that fails with %s",
    (code) => {
      const { file, reach } = reaching();
      reach.told("run-a", true);
      refuse(file, code, { times: Infinity });
      let held = 1;
      vi.mocked(fs.rmSync).mockImplementation((path, options) => {
        if (path === file && held-- > 0)
          throw Object.assign(new Error(code), { code });
        real.rmSync(path, options);
      });
      expect(reach.told("run-a", false)).toBe(false);
      allow();
      expect(existsSync(file)).toBe(false);
      expect(reach.recentlyClear("run-a")).toBe(false);
    },
  );

  test.each(CODES)("a look that fails once with %s is tried again", (code) => {
    const { file, reach } = reaching();
    reach.told("run-a", true);
    reach.unanswered();
    let failed = refuse(file, code);
    expect(reach.recentlyClear("run-a")).toBe(true);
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
      expect(reach.recentlyClear("run-a")).toBe(false);
      expect(reach.told("run-c", true)).toBe(true);
      expect(reach.recentlyClear("run-a")).toBe(false);
      expect(reach.recentlyClear("run-c")).toBe(true);
    },
  );

  test("a change made from a file a stop has removed since isn't written", () => {
    const { file, reach } = reaching();
    reach.told("run-a", true);
    // Another hook couldn't keep run-a's stop: it removes the file just
    // after this one read it.
    let reads = 0;
    vi.mocked(fs.readFileSync).mockImplementation(((
      ...args: Parameters<typeof real.readFileSync>
    ) => {
      const text = real.readFileSync(...args);
      if (args[0] === file && ++reads === 2) real.rmSync(file);
      return text;
    }) as typeof real.readFileSync);
    expect(reach.told("run-c", true)).toBe(false);
    allow();
    expect(reach.recentlyClear("run-a")).toBe(false);
  });

  test("a hook whose clock is some ms behind keeps the others' answers and stops", () => {
    let now = 5_000_000;
    const { home, file, reach } = reaching(() => now);
    const behind = reachOf(document, { home, url: "x" }, () => now - 15)!;
    reach.told("run-a", true);
    reach.told("run-b", false);
    expect(behind.told("run-c", true)).toBe(true);
    now += 100;
    expect(reach.recentlyClear("run-a")).toBe(true);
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

  test("refuse the call and are kept while they can't be read", () => {
    const { root, file } = carried();
    refuse(file, "EBUSY", { times: Infinity });
    expect(() => take(root)).toThrow("EBUSY");
    expect(existsSync(file)).toBe(true);
    allow();
    expect(take(root).full).toHaveLength(1);
  });

  test("are counted once when their file can't be deleted", () => {
    const { root, file } = carried();
    vi.mocked(fs.rmSync).mockImplementation((path, options) => {
      if (path === file)
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      real.rmSync(path, options);
    });
    expect(() => take(root)).toThrow("EBUSY");
    expect(() => take(root)).toThrow("EBUSY");
    vi.mocked(fs.rmSync).mockImplementation(real.rmSync);
    expect(take(root).full).toHaveLength(1);
    expect(json(join(root, "leases.json")).leases).toHaveLength(1);
    expect(readdirSync(root)).toEqual(["leases.json"]);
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
    "telemetry's counts outlast a read that fails once with %s",
    async (code) => {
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
      writeFileSync(join(root, "status.json"), JSON.stringify(status));
      const failed = refuse(join(root, "status.json"), code);
      await sendSpool(root, config, {});
      expect(failed()).toBe(1);
      expect(json(join(root, "status.json"))).toMatchObject({
        sent: 3,
        rejected: 2,
      });
    },
  );
});
