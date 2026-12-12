// What the run hook records beside a decision: steps starting, and telling
// reporting about each event once the ledger has it.
import { readRun, record } from "./ledger.ts";
import { reportedKeys } from "./hook-keys.ts";
import { sharedKeys, type KeyValues } from "./keys.ts";
import { keysOf } from "./policies.ts";
import { stepKeys } from "./step-keys.ts";
import type { LocalHookOptions, StepReport } from "./local-hook.ts";
import type { Step } from "./run-steps.ts";
import type { RunEvent } from "./runs.ts";

type Placed = { directory: string; run: string };

/**
 * Reporting is told after the ledger has the event, with the run's keys
 * declared `share: cloud`; it never blocks. The keys ride on every event,
 * so their own events, and a value ignored for the pinned one, stay here.
 */
export function reported(
  options: Pick<LocalHookOptions, "report">,
  run: string,
  entry: RunEvent,
  { step, keys }: { step?: StepReport; keys: KeyValues | null },
) {
  if (entry.type === "run.key") return;
  try {
    options.report?.(run, entry, step, keys);
  } catch {
    // Telemetry never changes a decision.
  }
}

/** A step finishing, recorded and reported with the keys it counts for. */
export function finishStep(
  entry: Extract<RunEvent, { type: "step.finished" }>,
  said: Pick<StepReport, "message" | "via">,
  options: LocalHookOptions,
  at: Placed,
) {
  record(at.directory, at.run, entry);
  const events = readRun(at.directory, at.run);
  const { document } = options;
  reported(options, at.run, entry, {
    step: {
      ...said,
      counts: sharedKeys(stepKeys(events, entry.step), keysOf(document)),
    },
    keys: reportedKeys(events, document),
  });
}

/** A step starting, if any, recorded and reported. */
export function startStep(
  step: Step | null,
  options: LocalHookOptions,
  at: Placed,
) {
  if (!step) return;
  const entry = {
    type: "step.started",
    step: step.id,
    agent: step.agent,
    at: options.now.toISOString(),
  } as const;
  record(at.directory, at.run, entry);
  reported(options, at.run, entry, {
    keys: reportedKeys(readRun(at.directory, at.run), options.document),
  });
}
