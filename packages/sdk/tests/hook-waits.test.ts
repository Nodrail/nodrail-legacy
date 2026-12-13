// The waits of one host call share the hook's deadline. A patch's files are
// judged one after the other, and a wait that blocks holds the timer too.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, expect, test, vi } from "vitest";
import { guardHook, hookRefused, hookWait } from "../src/hook-guard.ts";
import { LocalLockBusy, withProcessLock } from "../src/local-lock.ts";
import { git } from "../src/run-key.ts";

const base = mkdtempSync(join(tmpdir(), "hook-waits-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** Runs `work` in a hook with `left` ms to wait; how long it took. */
async function inHook(left: number, work: () => void) {
  const started = performance.now();
  await guardHook(
    async () => {
      work();
      return 0;
    },
    () => {},
    { exit: () => {}, deadline: 3_000 + left },
  );
  return performance.now() - started;
}

test("a wait is as long as asked for, outside a hook and with time left", async () => {
  expect(hookWait(5_000)).toBe(5_000);
  await inHook(6_000, () => expect(hookWait(5_000)).toBe(5_000));
  expect(hookWait(5_000)).toBe(5_000);
});

test("locks other processes hold are waited for within one shared time", async () => {
  const folder = join(base, "run.lock");
  const took = await inHook(400, () => {
    withProcessLock(folder, () => {
      for (let file = 0; file < 6; file++)
        expect(() =>
          withProcessLock(folder, () => {}, undefined, { wait: 5_000 }),
        ).toThrow(LocalLockBusy);
    });
  });
  expect(took).toBeGreaterThan(350);
  expect(took).toBeLessThan(2_500);
});

test.skipIf(process.platform === "win32")(
  "a git that never answers takes no more than the time left",
  async () => {
    const stuck = join(base, "git");
    writeFileSync(stuck, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(stuck, 0o755);
    vi.stubEnv("PATH", `${base}${delimiter}${process.env.PATH}`);
    const took = await inHook(400, () => {
      for (let file = 0; file < 6; file++)
        expect(() => git(base, ["status"])).toThrow("didn't answer in time");
    });
    vi.unstubAllEnvs();
    expect(took).toBeLessThan(2_500);
  },
);

test("once a part is refused, nothing more is waited for", async () => {
  const folder = join(base, "refused.lock");
  const took = await inHook(6_000, () => {
    hookRefused();
    withProcessLock(folder, () => {
      expect(() =>
        withProcessLock(folder, () => {}, undefined, { wait: 5_000 }),
      ).toThrow(LocalLockBusy);
    });
  });
  expect(took).toBeLessThan(2_500);
});
