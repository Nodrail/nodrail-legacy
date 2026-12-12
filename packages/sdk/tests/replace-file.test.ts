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
  const tried = open(Infinity);
  const other = () =>
    admitLeases(root, {
      session: "b",
      run: "b",
      now: new Date(),
      claims: [{ limit: { ...limit, max: 2 }, value: "all" }],
      counted: [limit.id],
    });
  expect(other).toThrow("held open");
  expect(() => releaseLeases(root, { session: "a" })).toThrow("held open");
  // 40 tries each, then no more.
  expect(tried()).toBe(80);
  expect(store()).toBe(before);
  expect(readdirSync(root)).toEqual([STORE]);
  open(0);
  expect(take(root, "c").full[0]?.holder.run).toBe("a");
});

test("a store another hook wrote between two tries is never replaced", () => {
  on("win32");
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
