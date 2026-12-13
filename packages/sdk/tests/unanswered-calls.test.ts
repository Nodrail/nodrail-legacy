// When a call that went ahead unanswered is recorded and told: with its
// action when nothing can refuse it after that, otherwise once the host's
// whole call is answered; and the ledger first.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { allowQuietly, deny } from "../src/actions.ts";
import { budgetExecution } from "../src/hook-budget-execution.ts";
import { guardHook, hookTimeLeft } from "../src/hook-guard.ts";
import { LOCK_WAIT_MS, readRun, runFile, withRunLock } from "../src/ledger.ts";
import type { HeldCall } from "../src/unanswered-calls.ts";

const entry: HeldCall["entry"] = {
  type: "run.unreachable",
  step: null,
  agent: "main",
  at: "2026-12-12T10:00:00.000Z",
  tool: "outbox",
  operation: "publish",
  entries: ["two-runs"],
};

/** The parts of one host call, held, and the hook's last step for it. */
function setup(operations = ["one", "two"]) {
  const directory = mkdtempSync(join(tmpdir(), "nodrail-unanswered-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const { held, finish, part } = budgetExecution(null, {
    env: {},
    policyDigest: null,
  });
  const events = () => readRun(directory, "r");
  const tell = vi.fn(() => expect(events()).toHaveLength(operations.length));
  operations.forEach(part);
  for (const operation of operations)
    held.hold({ directory, run: "r", entry: { ...entry, operation }, tell });
  return { directory, events, tell, finish };
}

test("a call that goes ahead is in the ledger before anyone is told", () => {
  const { events, tell, finish } = setup();
  expect(finish(allowQuietly, false)).toBe(allowQuietly);
  expect(events()).toHaveLength(2);
  expect(tell).toHaveBeenCalledTimes(2);
});

test("a refused one is neither recorded nor told", () => {
  const { events, tell, finish } = setup();
  const refused = deny("No.");
  expect(finish(refused, false)).toBe(refused);
  expect(events()).toEqual([]);
  expect(tell).not.toHaveBeenCalled();
});

test.each([
  ["Claude Code", false],
  ["Copilot", true],
])(
  "one the ledger can't take is refused, in %s's words, and not told",
  (_host, copilot) => {
    const { directory, tell, finish } = setup();
    mkdirSync(runFile(directory, "r"), { recursive: true });
    const result = finish(allowQuietly, copilot);
    expect(result.stdout).toContain('"permissionDecision":"deny"');
    expect(result.stdout.includes("hookSpecificOutput")).toBe(!copilot);
    expect(result.stdout).toContain("So this action is blocked.");
    expect(tell).not.toHaveBeenCalled();
  },
);

/** The hook's last step while another hook holds the run, with time to spare. */
const whileBusy = ({ directory, finish }: ReturnType<typeof setup>) =>
  withRunLock(directory, "r", () => finish(allowQuietly, true));

test("a call of one part is recorded with its action, and answered without waiting for the run again", () => {
  const call = setup(["one"]);
  expect(call.events()).toHaveLength(1);
  expect(call.tell).not.toHaveBeenCalled();
  expect(whileBusy(call)).toBe(allowQuietly);
  expect(call.events()).toHaveLength(1);
  expect(call.tell).toHaveBeenCalledTimes(1);
});

test("a patch waits for the run only as long as the hook has time to answer", async () => {
  const call = setup();
  const exit = vi.fn();
  const started = performance.now();
  let left = 0;
  const work = async () => {
    expect(whileBusy(call).stdout).toContain('Run \\"r\\" is busy');
    left = hookTimeLeft();
    return 0;
  };
  await guardHook(work, () => {}, { exit, deadline: 4_000 });
  const waited = performance.now() - started;
  expect(waited).toBeGreaterThanOrEqual(900);
  // Not the whole wait a hook with more time left has.
  expect(waited).toBeLessThan(LOCK_WAIT_MS);
  // 3 seconds are kept for the answer, less what the last look took.
  expect(left).toBeGreaterThanOrEqual(2_500);
  expect(exit).not.toHaveBeenCalled();
  expect(call.events()).toEqual([]);
  expect(call.tell).not.toHaveBeenCalled();
});
