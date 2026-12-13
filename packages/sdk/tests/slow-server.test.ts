// With `unreachable: allow`, only a control plane that can't answer lets a
// call past a limit it counts: one that is slow, or busy, still answers.
import { expect, test, vi } from "vitest";
import { ACCESS_TIMEOUT_MS } from "../src/access-check.ts";
import {
  ask,
  BREAKER_MS,
  OPEN_TIMEOUT_MS,
  type Reach,
} from "../src/hook-unreachable.ts";
import { connected, limit, POLICY } from "./support/connected-hook.ts";

const ALLOWED = POLICY(limit("  unreachable: allow\n"));
const LIMITED = (count: string) =>
  POLICY(`- run_limit: Two ${count}
  id: two
  max_active_runs: 2
  count: ${count}
  across: environment
  unreachable: allow
`);

test("after one time-out, a server that answers slowly still counts every call", async () => {
  const hook = connected(ALLOWED);
  await hook.shell("c0", "ls");
  hook.state.slow = ACCESS_TIMEOUT_MS + 2_000;
  expect((await hook.shell("c1")).denied).toBe(false);
  const past = () =>
    hook.events().filter(({ type }) => type === "run.unreachable").length;
  expect(past()).toBe(1);
  // It works again, and takes longer than the open breaker gives others.
  hook.state.slow = OPEN_TIMEOUT_MS + 300;
  expect((await hook.shell("c2")).denied).toBe(false);
  expect(hook.state.held.size).toBe(1);
  const third = await hook.shell("c3");
  expect(third.stdout).toContain("run limit heavy: 1 of 1");
  expect(past()).toBe(1);
}, 20_000);

test.each(["sessions", "runs"])(
  "busy with other calls, it denies one under a limit that counts %s",
  async (count) => {
    const hook = connected(LIMITED(count));
    expect((await hook.shell("c1")).denied).toBe(false);
    Object.assign(hook.state, { busy: 1, busyPlainly: true });
    const second = await hook.shell("c2");
    expect(second.denied).toBe(true);
    expect(second.stdout).toContain("is busy with other calls");
    expect(hook.events().some(({ type }) => type === "run.unreachable")).toBe(
      false,
    );
  },
);

/** A breaker that only remembers whether it is open, and how often it opened. */
function breaker(open: boolean) {
  const opened = vi.fn();
  const reach = { open: () => open, unanswered: opened, answered: vi.fn() };
  return { reach: reach as unknown as Reach, opened };
}
const never = (signal: AbortSignal) =>
  new Promise<Response>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason as Error));
  });

test.each([
  ["cut short by the open breaker, doesn't open it again", true, {}, 0],
  ["given its full time, does", false, {}, 1],
  ["the server counts has its full time, and does", true, { counts: true }, 1],
])("a request %s", async (_what, open, more, times) => {
  const { reach, opened } = breaker(open);
  const timeoutMs = OPEN_TIMEOUT_MS + 200;
  const began = performance.now();
  await expect(
    ask(reach, never, { timeoutMs, timeoutOpens: true, ...more }),
  ).rejects.toThrow("it timed out");
  expect(opened).toHaveBeenCalledTimes(times);
  const took = performance.now() - began;
  if (times) expect(took).toBeGreaterThan(timeoutMs - 50);
  expect(BREAKER_MS).toBeGreaterThan(timeoutMs);
});
