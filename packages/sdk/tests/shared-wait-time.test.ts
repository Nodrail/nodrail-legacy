// A wait for a shared limit's slot and the hook's other work share the
// hook's own time (HOOK_DEADLINE_MS), which is under every host's: past it
// the hook would be ended without an answer, its place still taken.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  guardHook,
  HOOK_DEADLINE_MS,
  hookTimeLeft,
} from "../src/hook-guard.ts";
import { withinHook } from "../src/hook-requests.ts";
import { unansweredBy } from "../src/hook-unreachable.ts";
import { withRunLock } from "../src/ledger.ts";
import { KEPT_AFTER_WAIT_MS } from "../src/shared-wait.ts";
import { connected, limit, POLICY } from "./support/connected-hook.ts";

const waiting = (seconds: number) => POLICY(limit(`  wait: ${seconds}\n`));

/** The hook's work under its guard: what it answered, how long it took, and whether the guard ended it. */
async function guarded<T>(work: () => Promise<T>, deadline?: number) {
  const exit = vi.fn();
  const began = performance.now();
  let answer: T | undefined;
  await guardHook(
    async () => {
      answer = await work();
      return 0;
    },
    () => {},
    { exit, deadline },
  );
  return { answer: answer!, took: performance.now() - began, exit };
}

test("a wait ends while the hook still has time for the rest, however long its limit says", async () => {
  const hook = connected(waiting(9));
  await hook.shell("c1");
  const { answer, took, exit } = await guarded(
    () => hook.shell("c2"),
    KEPT_AFTER_WAIT_MS + 2_000,
  );
  expect(answer.denied).toBe(true);
  // It says how long it did wait, not how long it might have.
  expect(answer.stdout).toMatch(/This call waited [12] s for a slot/);
  expect(took).toBeLessThan(3_500);
  expect(exit).not.toHaveBeenCalled();
  expect(hook.waits()).toMatchObject([{ wait: 9, outcome: "denied" }]);
});

test("a hook with no time left over doesn't wait", async () => {
  const hook = connected(waiting(9));
  await hook.shell("c1");
  const { answer, took } = await guarded(
    () => hook.shell("c2"),
    KEPT_AFTER_WAIT_MS - 500,
  );
  expect(answer.denied).toBe(true);
  expect(took).toBeLessThan(1_500);
  expect(hook.waits()).toEqual([]);
});

test("against a server that takes 2.9 s for every answer, the longest wait ends before the hook does", async () => {
  const hook = connected(waiting(10));
  await hook.shell("c1");
  hook.state.slow = 2_900;
  const { answer, took, exit } = await guarded(() => hook.shell("c2"));
  expect(answer.denied).toBe(true);
  expect(answer.stdout).toContain("run limit heavy: 1 of 1");
  expect(exit).not.toHaveBeenCalled();
  expect(took).toBeLessThan(HOOK_DEADLINE_MS - 1_000);
}, 25_000);

test("between two looks it holds nothing: no place, lease, lock or file", async () => {
  const hook = connected(waiting(2));
  await hook.shell("c1");
  const files = () =>
    existsSync(hook.ledger)
      ? readdirSync(hook.ledger, { recursive: true }).map(String).sort()
      : [];
  const before = files();
  const second = hook.shell("c2");
  await new Promise((resolve) => setTimeout(resolve, 800));
  expect(files()).toEqual(before);
  expect(hook.state.held.size).toBe(1);
  expect((await second).denied).toBe(true);
});

test("a request with no time left is given up, and isn't taken for an unreachable server", async () => {
  const never = vi.fn(
    (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal!.reason),
        );
      }),
  );
  const { answer, took } = await guarded(
    () =>
      withinHook(never as typeof fetch)("https://control.example.test", {
        signal: AbortSignal.timeout(9_000),
      }).catch((error: unknown) => error),
    2_000,
  );
  expect(took).toBeLessThan(1_200);
  expect(unansweredBy(answer)).toBeNull();
  // Outside a hook nothing is shortened.
  expect(hookTimeLeft()).toBe(Infinity);
});

test("a hook gives its policy fetch up so, and goes on with the policy it has", async () => {
  const hook = connected(POLICY(limit()));
  await hook.shell("c0", "ls");
  // Everything before the access check hangs.
  hook.state.slow = 60_000;
  hook.state.onAsk = () => (hook.state.slow = 0);
  const { answer, took, exit } = await guarded(() => hook.shell("c1"), 3_000);
  expect(answer.denied).toBe(false);
  expect(hook.state.held.size).toBe(1);
  expect(took).toBeLessThan(2_500);
  expect(exit).not.toHaveBeenCalled();
});

test("a run's lock is waited for no longer than the hook has", async () => {
  const ledger = mkdtempSync(join(tmpdir(), "nodrail-lock-"));
  onTestFinished(() => rmSync(ledger, { recursive: true, force: true }));
  const { took } = await guarded(async () => {
    withRunLock(ledger, "busy", () => {
      expect(() => withRunLock(ledger, "busy", () => {})).toThrow(/busy/i);
    });
  }, 600);
  expect(took).toBeLessThan(1_500);
});
