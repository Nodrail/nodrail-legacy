import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import {
  admitLeases,
  releaseLeases,
  type LeaseLimit,
} from "../src/lease-store.ts";
import { storeClock } from "./support/store-clock.ts";

// What the lease store does on Windows while another hook has it open:
// replacing or removing it fails until that hook closes it.

const real = await vi.hoisted(async () => {
  const fs = await import("node:fs");
  return { renameSync: fs.renameSync, rmSync: fs.rmSync };
});
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    renameSync: vi.fn(fs.renameSync),
    rmSync: vi.fn(fs.rmSync),
  };
});
const { renameSync } = await import("node:fs");

const STORE = "leases.json";
const onStore = (path: unknown) => String(path).endsWith(STORE);

/** The next `times` steps that replace or remove the store fail with `code`. */
function open(times: number, code = "EPERM") {
  let failed = 0;
  const blocked = () => {
    if (failed >= times) return;
    failed += 1;
    throw Object.assign(new Error(`${code}: held open`), { code });
  };
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (onStore(to)) blocked();
    real.renameSync(from, to);
  });
  vi.mocked(rmSync).mockImplementation((path, options) => {
    if (onStore(path)) blocked();
    real.rmSync(path, options);
  });
  return () => failed;
}

function on(platform: NodeJS.Platform) {
  const before = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...before, value: platform });
  onTestFinished(() => {
    Object.defineProperty(process, "platform", before);
  });
}

beforeEach(() => void open(0));

const limit: LeaseLimit = { id: "heavy", max: 1, count: "sessions" };
const take = (root: string, session: string) =>
  admitLeases(root, {
    session,
    run: session,
    now: new Date(),
    claims: [{ limit, value: "all" }],
    counted: [limit.id],
  });

/** A store whose one slot session `a` holds. */
function held() {
  const root = mkdtempSync(join(tmpdir(), "nodrail-replace-"));
  onTestFinished(() => real.rmSync(root, { recursive: true, force: true }));
  take(root, "a");
  return { root, store: () => readFileSync(join(root, STORE), "utf8") };
}

test.each(["EPERM", "EACCES", "EBUSY"])(
  "a store another hook has open (%s) is written once it is closed",
  (code) => {
    on("win32");
    storeClock();
    const { root } = held();
    open(5, code);
    expect(releaseLeases(root, { session: "a" })).toBe(1);
    open(5, code);
    expect(take(root, "b")).toEqual({ full: [], created: true });
    expect(take(root, "c").full[0]?.holder.run).toBe("b");
  },
);

test("one that stays open refuses the call, and no slot is lost or freed", () => {
  on("win32");
  const { root, store } = held();
  const before = store();
  open(Infinity);
  const other = () =>
    admitLeases(root, {
      session: "b",
      run: "b",
      now: new Date(),
      claims: [{ limit: { ...limit, max: 2 }, value: "all" }],
      counted: [limit.id],
    });
  const clock = storeClock();
  expect(other).toThrow("held open");
  const refused = clock.now;
  expect(refused).toBeGreaterThanOrEqual(600);
  expect(refused).toBeLessThan(650);
  // A release's three tries share the time a call's one write has.
  expect(() => releaseLeases(root, { session: "a" })).toThrow("held open");
  expect(clock.now - refused).toBeGreaterThanOrEqual(600);
  expect(clock.now - refused).toBeLessThan(650);
  expect(store()).toBe(before);
  expect(readdirSync(root)).toEqual([STORE]);
  open(0);
  expect(take(root, "c").full[0]?.holder.run).toBe("a");
});

test("a store read on every tick of the clock is written between two ticks", () => {
  on("win32");
  const { root } = held();
  // Windows' clock: a pause ends on its next tick, for this hook as for the
  // readers, which then have the store open for the tick's first 3 ms.
  const tick = 16;
  const next = (now: number) => (Math.floor(now / tick) + 1) * tick;
  const clock = storeClock(next);
  let tries = 0;
  let met = 0;
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (onStore(to)) {
      // The write comes just as the readers open the store: the worst case.
      if (++tries === 1) clock.now = next(clock.now);
      if (clock.now % tick < 3) {
        met += 1;
        throw Object.assign(new Error("EPERM: held open"), { code: "EPERM" });
      }
    }
    real.renameSync(from, to);
  });
  expect(take(root, "a").created).toBe(false);
  const claims = [{ limit: { ...limit, id: "tick" }, value: "all" }];
  const call = { session: "a", run: "a", now: new Date(), claims };
  expect(admitLeases(root, { ...call, counted: [] }).created).toBe(true);
  // It met the readers, and went on between two ticks.
  expect(met).toBeGreaterThan(0);
  expect(tries).toBe(met + 1);
});

test("a release tries again after giving up the lock, so its slot isn't left taken", () => {
  on("win32");
  const { root } = held();
  open(Infinity);
  // Closed only once the first try gave up, and with it the lock: each time
  // it is taken, its marker has another name.
  const clock = storeClock();
  const holder = () => readdirSync(join(root, `${STORE}.lock`)).join();
  let first: string | undefined;
  const blocked = vi.mocked(rmSync).getMockImplementation()!;
  vi.mocked(rmSync).mockImplementation((path, options) =>
    onStore(path) && holder() === (first ??= holder())
      ? blocked(path, options)
      : real.rmSync(path, options),
  );
  expect(releaseLeases(root, { session: "a" })).toBe(1);
  expect(clock.now).toBeLessThan(250);
  open(0);
  expect(take(root, "b")).toEqual({ full: [], created: true });
});

test("a store another hook wrote between two tries is never replaced", () => {
  on("win32");
  storeClock();
  const { root, store } = held();
  const theirs = JSON.stringify({ leases: [] });
  let tries = 0;
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (!onStore(to) || (tries += 1) > 1) return real.renameSync(from, to);
    // It took over the lock meanwhile, then closed the file.
    writeFileSync(join(root, STORE), theirs);
    throw Object.assign(new Error("EPERM: held open"), { code: "EPERM" });
  });
  const other = { ...limit, id: "other" };
  expect(() =>
    admitLeases(root, {
      session: "b",
      run: "b",
      now: new Date(),
      claims: [{ limit: other, value: "all" }],
      counted: [other.id],
    }),
  ).toThrow("changed while this nodrail was stalled");
  expect(store()).toBe(theirs);
  expect(readdirSync(root)).toEqual([STORE]);
});

test("elsewhere the same failure is a real one: not tried again", () => {
  on("linux");
  const { root, store } = held();
  const before = store();
  const tried = open(3);
  expect(() => releaseLeases(root, { session: "a" })).toThrow("held open");
  expect(tried()).toBe(1);
  expect(store()).toBe(before);
});
