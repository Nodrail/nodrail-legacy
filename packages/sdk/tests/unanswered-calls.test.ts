// When a call that went ahead unanswered is recorded and told: once the
// host's whole call is answered, and the ledger first.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { allowQuietly, deny } from "../src/actions.ts";
import { budgetExecution } from "../src/hook-budget-execution.ts";
import { readRun, runFile } from "../src/ledger.ts";
import { unansweredCalls, type HeldCall } from "../src/unanswered-calls.ts";

const entry: HeldCall["entry"] = {
  type: "run.unreachable",
  step: null,
  agent: "main",
  at: "2026-12-12T10:00:00.000Z",
  tool: "outbox",
  operation: "publish",
  entries: ["two-runs"],
};

/** Two parts of one host call, held, and the hook's last step for it. */
function setup() {
  const directory = mkdtempSync(join(tmpdir(), "nodrail-unanswered-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const held = unansweredCalls();
  const events = () => readRun(directory, "r");
  const tell = vi.fn(() => expect(events()).toHaveLength(2));
  for (const operation of ["one", "two"])
    held.hold({ directory, run: "r", entry: { ...entry, operation }, tell });
  const { finish } = budgetExecution(null, { env: {}, policyDigest: null });
  return { directory, held, events, tell, finish };
}

test("a call that goes ahead is in the ledger before anyone is told", () => {
  const { held, events, tell, finish } = setup();
  expect(finish(allowQuietly, false, held)).toBe(allowQuietly);
  expect(events()).toHaveLength(2);
  expect(tell).toHaveBeenCalledTimes(2);
});

test("a refused one is neither recorded nor told", () => {
  const { held, events, tell, finish } = setup();
  const refused = deny("No.");
  expect(finish(refused, false, held)).toBe(refused);
  expect(events()).toEqual([]);
  expect(tell).not.toHaveBeenCalled();
});

test.each([
  ["Claude Code", false],
  ["Copilot", true],
])(
  "one the ledger can't take is refused, in %s's words, and not told",
  (_host, copilot) => {
    const { directory, held, tell, finish } = setup();
    mkdirSync(runFile(directory, "r"), { recursive: true });
    const result = finish(allowQuietly, copilot, held);
    expect(result.stdout).toContain('"permissionDecision":"deny"');
    expect(result.stdout.includes("hookSpecificOutput")).toBe(!copilot);
    expect(result.stdout).toContain("So this action is blocked.");
    expect(tell).not.toHaveBeenCalled();
  },
);
