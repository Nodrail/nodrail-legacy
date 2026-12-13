// A stop the control plane said is never lost: besides the file hooks share,
// each has a file of its own, which needs no lock and replaces nothing.
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
  reachFile,
  reachOf,
  reachRef,
  STOP_GRACE_MS,
} from "../src/hook-unreachable.ts";
import { MAX_MARKERS } from "../src/stop-markers.ts";
import { compilePolicies } from "../src/yaml.ts";
import { storeClock } from "./support/store-clock.ts";

const STEPS = [
  "readFileSync",
  "readdirSync",
  "renameSync",
  "rmSync",
  "writeFileSync",
] as const;
const real = await vi.hoisted(async () => ({ ...(await import("node:fs")) }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: vi.fn(fs.readFileSync),
    readdirSync: vi.fn(fs.readdirSync),
    renameSync: vi.fn(fs.renameSync),
    rmSync: vi.fn(fs.rmSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});
const fs = await import("node:fs");

const reset = () => {
  for (const step of STEPS)
    vi.mocked(fs[step]).mockImplementation(real[step] as never);
};
/** `step` fails on the paths `on` names. */
function refuse(step: (typeof STEPS)[number], on: (path: string) => boolean) {
  const go = real[step] as (...args: unknown[]) => unknown;
  vi.mocked(fs[step]).mockImplementation(((...args: unknown[]) => {
    if (on(String(args[step === "renameSync" ? 1 : 0])))
      throw Object.assign(new Error("EBUSY: held open"), { code: "EBUSY" });
    return go(...args);
  }) as never);
}

beforeEach(() => {
  // What is tried again is timed by a clock the machine's load doesn't move.
  storeClock();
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

const RUN = reachRef("acme/app/a", "main");
const OTHER = reachRef("acme/app/b", "main");

function reaching(start = 50_000_000) {
  const home = mkdtempSync(join(tmpdir(), "nodrail-stops-"));
  onTestFinished(() => {
    reset();
    rmSync(home, { recursive: true, force: true });
  });
  const clock = { now: start };
  const file = reachFile(home, "x");
  const markers = () =>
    readdirSync(dirname(file)).filter((name) => name.includes(".stop-"));
  const at = (behind = 0) =>
    reachOf(document, { home, url: "x" }, () => clock.now - behind)!;
  return { file, clock, markers, reach: at(), at };
}

describe("a stop holds", () => {
  test("when the shared file can't be read, replaced or removed", () => {
    const { file, clock, reach } = reaching();
    reach.told(RUN, true);
    reach.told(OTHER, true);
    clock.now += 2_000;
    for (const step of ["readFileSync", "renameSync", "rmSync"] as const)
      refuse(step, (path) => path === file);
    expect(reach.told(RUN, false)).toBe(true);
    reset();
    // The file still says it was clear, and the other run's answer stands.
    expect(JSON.parse(real.readFileSync(file, "utf8")).clear).toHaveProperty(
      RUN,
    );
    expect(reach.recentlyClear(RUN)).toBe(false);
    expect(reach.recentlyClear(OTHER)).toBe(true);
  });

  test("when a hook that read the file before it writes it after", () => {
    const { file, clock, reach, at } = reaching();
    reach.told(RUN, true);
    clock.now += 2_000;
    let stopping = false;
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (to === file && !stopping) {
        stopping = true;
        // The lock is held by the hook writing, so this one can't change it.
        at().told(RUN, false);
      }
      real.renameSync(from, to);
    });
    reach.told(OTHER, true);
    expect(stopping).toBe(true);
    expect(reach.recentlyClear(RUN)).toBe(false);
  });

  test("against a clear whose request was sent before it and answered after", () => {
    const { clock, reach } = reaching();
    const sent = clock.now;
    clock.now += 2_000;
    reach.told(RUN, false);
    clock.now += 2_000;
    reach.told(RUN, true, sent);
    expect(reach.recentlyClear(RUN)).toBe(false);
    // One sent since says the run was resumed.
    reach.told(RUN, true);
    expect(reach.recentlyClear(RUN)).toBe(true);
  });

  test("against a clear in the same millisecond, or by a clock some ms ahead", () => {
    for (const behind of [0, 15]) {
      const { reach, at } = reaching();
      at(behind).told(RUN, false);
      reach.told(RUN, true);
      expect(reach.recentlyClear(RUN)).toBe(false);
    }
  });

  test("when the markers can't be listed", () => {
    const { file, reach } = reaching();
    reach.told(RUN, true);
    refuse("readdirSync", (path) => path === dirname(file));
    expect(reach.recentlyClear(RUN)).toBe(false);
    expect(reach.stoppedAt(RUN)).toBe(Infinity);
  });

  test("when its marker can't be written: no call goes ahead unanswered where none can be", () => {
    const { file, clock, reach } = reaching();
    reach.told(RUN, true);
    clock.now += 2_000;
    for (const step of ["renameSync", "rmSync"] as const)
      refuse(step, (path) => path === file);
    refuse("writeFileSync", (path) => path.includes(".stop-"));
    expect(reach.told(RUN, false)).toBe(false);
    expect(reach.recentlyClear(RUN)).toBe(false);
  });

  test("when its marker fails once: the shared file says it, or is removed", () => {
    for (const kept of [true, false]) {
      const { file, clock, reach } = reaching();
      reach.told(RUN, true);
      clock.now += 2_000;
      refuse("writeFileSync", (path) => path.includes(".stop-"));
      if (!kept) refuse("renameSync", (path) => path === file);
      expect(reach.told(RUN, false)).toBe(kept);
      reset();
      expect(existsSync(file)).toBe(kept);
      expect(reach.recentlyClear(RUN)).toBe(false);
    }
  });
});

describe("the markers", () => {
  test("say when a run was last stopped, with the clocks' allowance", () => {
    const { clock, reach } = reaching();
    expect(reach.stoppedAt(RUN)).toBeUndefined();
    reach.told(RUN, false);
    expect(reach.stoppedAt(RUN)).toBe(clock.now + 1_000);
    expect(reach.stoppedAt(OTHER)).toBeUndefined();
  });

  test("a run that keeps being refused has one", () => {
    const { clock, reach, markers } = reaching();
    for (let n = 0; n < 5; n += 1) {
      reach.told(RUN, false);
      clock.now += 10;
    }
    expect(markers()).toHaveLength(1);
    expect(markers()[0]).toContain(`.stop-${RUN}-${clock.now - 10}-`);
  });

  test("are cleaned up by a later stop once no clear can be as old", () => {
    const { clock, reach, markers } = reaching();
    reach.told(RUN, false);
    clock.now += STOP_GRACE_MS + 5_000;
    reach.told(OTHER, false);
    expect(markers()).toHaveLength(2);
    clock.now += 61 * 60_000;
    reach.told(OTHER, false);
    expect(markers()).toHaveLength(1);
  });

  test("past the most there can be, one stands for every run", () => {
    const { clock, reach, markers, file } = reaching();
    reach.told(RUN, true);
    const base = file.replace(/\.json$/, "");
    for (let n = 0; n < MAX_MARKERS; n += 1)
      writeFileSync(
        `${base}.stop-${reachRef(`r${n}`, "main")}-${clock.now}-0`,
        "",
      );
    clock.now += 2_000;
    reach.told(OTHER, false);
    expect(markers()).toHaveLength(1);
    // Every clear from before is off, and one sent since counts again.
    expect(reach.recentlyClear(RUN)).toBe(false);
    clock.now += 2_000;
    reach.told(RUN, true);
    expect(reach.recentlyClear(RUN)).toBe(true);
    expect(reach.recentlyClear(OTHER)).toBe(false);
  });

  /** `count` markers of runs that aren't RUN or OTHER, each a ms later. */
  const fill = (file: string, count: number, from: number) => {
    for (let n = 0; n < count; n += 1)
      writeFileSync(
        `${file.replace(/\.json$/, "")}.stop-${reachRef(`r${n}`, "main")}-${from + n}-0`,
        "",
      );
  };

  test("the one for every run has the newest time", () => {
    const { clock, reach, file, markers } = reaching();
    const from = clock.now;
    reach.unanswered();
    fill(file, MAX_MARKERS, (clock.now += 3_000));
    clock.now += 1_500;
    // Sent past the oldest marker's time and allowance, before the newest's.
    reach.told(RUN, true, from + 4_050);
    reach.told(OTHER, false);
    expect(markers()).toHaveLength(1);
    expect(reach.recentlyClear(RUN)).toBe(false);
    expect(reach.stoppedAt(RUN)).toBe(clock.now + 1_000);
  });

  test("none is deleted until the one for every run is written", () => {
    const { clock, reach, file, markers } = reaching();
    reach.told(RUN, false);
    fill(file, MAX_MARKERS, clock.now);
    refuse("writeFileSync", (path) => path.includes(".stop-every-"));
    reach.told(OTHER, false);
    reset();
    expect(markers()).toHaveLength(MAX_MARKERS + 2);
    expect(reach.stoppedAt(RUN)).toBe(clock.now + 1_000);
  });

  test("a run's newer one outlasts a stop by a hook whose clock is behind", () => {
    const { clock, reach, at } = reaching();
    reach.told(RUN, false);
    at(500).told(RUN, false);
    expect(reach.stoppedAt(RUN)).toBe(clock.now + 1_000);
  });

  test.each([
    ["stop", false],
    ["clear answer", true],
  ])(
    "one stamped far ahead is stamped anew by the next %s, and still holds",
    (_label, clear) => {
      const { clock, reach, at, markers } = reaching();
      at(-600_000).told(RUN, false);
      reach.told(OTHER, clear);
      expect(reach.stoppedAt(RUN)).toBe(clock.now + 1_000);
      expect(markers()).toHaveLength(clear ? 1 : 2);
      reach.told(RUN, true);
      expect(reach.recentlyClear(RUN)).toBe(false);
      // Resumed, it goes ahead again: not once the clock gets there.
      clock.now += 2_000;
      reach.told(RUN, true);
      expect(reach.recentlyClear(RUN)).toBe(true);
    },
  );

  test("one stamped far ahead doesn't hold every run through the single one", () => {
    const { clock, reach, at, file } = reaching();
    at(-600_000).told(RUN, false);
    fill(file, MAX_MARKERS, clock.now);
    refuse("renameSync", (path) => path === file);
    reach.told(OTHER, false);
    reset();
    // The shared file couldn't be changed, so RUN's is left as it is.
    expect(reach.stoppedAt(RUN)).toBe(clock.now + 601_000);
    expect(reach.stoppedAt(reachRef("r0", "main"))).toBeLessThanOrEqual(
      clock.now + MAX_MARKERS + 1_000,
    );
  });

  test("a stop stamped ahead to beat a clear still in the file keeps its time", () => {
    const { clock, reach, at, file } = reaching();
    at(-60_000).told(RUN, true);
    refuse("renameSync", (path) => path === file);
    reach.told(RUN, false);
    reach.told(OTHER, false);
    reset();
    clock.now += 60_001;
    expect(reach.recentlyClear(RUN)).toBe(false);
  });

  test("a probe that can't be deleted still says one can be written", () => {
    const { reach, clock, markers } = reaching();
    reach.told(RUN, true);
    refuse("rmSync", (path) => path.includes(".stop-probe-"));
    expect(reach.recentlyClear(RUN)).toBe(true);
    expect(reach.recentlyClear(RUN)).toBe(true);
    reset();
    expect(markers()).toHaveLength(2);
    // Cleared up later, as any other marker.
    clock.now += 61 * 60_000;
    reach.told(RUN, true);
    expect(markers()).toEqual([]);
  });

  test("a probe for writing one leaves nothing", () => {
    const { reach, markers } = reaching();
    reach.told(RUN, true);
    expect(reach.recentlyClear(RUN)).toBe(true);
    expect(markers()).toEqual([]);
  });
});

describe("a clear stamped far ahead", () => {
  test.each([1_001, 60_000])(
    "by %i ms is dropped when it is read, so never counts later",
    (ahead) => {
      const { clock, reach, at } = reaching();
      at(-ahead).told(RUN, true);
      expect(reach.recentlyClear(RUN)).toBe(false);
      clock.now += ahead + 1;
      expect(reach.recentlyClear(RUN)).toBe(false);
    },
  );

  test("doesn't outlast a stop said once the clock was corrected", () => {
    const { file, clock, reach, at } = reaching();
    at(-60_000).told(RUN, true);
    refuse("renameSync", (path) => path === file);
    reach.told(RUN, false);
    reset();
    // Nothing read the file until the clear's own time came.
    clock.now += 60_001;
    expect(reach.recentlyClear(RUN)).toBe(false);
  });
});
