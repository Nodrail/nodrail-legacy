// Records a call's wait for a run limit's slot in its run's ledger, as
// `run.waited` (run-waited.ts).
import { resolveHookCaller } from "./hook-caller.ts";
import { readWholeRun, record, withRunLock } from "./ledger.ts";
import { callKey } from "./run-calls.ts";
import type { LimitWait } from "./run-waited.ts";
import { MAIN_AGENT } from "./runs.ts";
import type { RunLimitAnswer } from "./limit-values.ts";

/**
 * How long the record may wait for the run's lock: little, as the wait and
 * the decision's own lock wait already count against the host's hook limit.
 */
const RECORD_WAIT_MS = 500;

/**
 * Most waits a run keeps. They don't count toward its most events, so
 * without this nothing would bound its file. Past it the hook says nothing,
 * call after call: `runs audit` and `leases list` say the run is full.
 */
export const MAX_WAITS = 1000;

/**
 * Records a call's wait, if it waited; what kept it from being recorded, or
 * null. A prompt or a stop that waited is no call.
 */
export function recordWait(
  event: Record<string, unknown>,
  wait: LimitWait | null,
  place: { ledger: string; run: string; host?: string; at: Date },
): string | null {
  if (!wait || event.hook_event_name !== "PreToolUse") return null;
  const { ledger, run, host, at } = place;
  const step = resolveHookCaller(event, "unnamed").step ?? null;
  const key = callKey(event, { keyHost: host });
  try {
    withRunLock(
      ledger,
      run,
      () => {
        const waits = readWholeRun(ledger, run).filter(
          ({ type }) => type === "run.waited",
        );
        if (waits.length >= MAX_WAITS) return;
        record(ledger, run, {
          type: "run.waited",
          step: step?.id ?? null,
          agent: step?.agent ?? MAIN_AGENT,
          at: at.toISOString(),
          ...(key ? { key } : {}),
          ...wait,
        });
      },
      RECORD_WAIT_MS,
    );
    return null;
  } catch (error) {
    return `Nodrail: this wait wasn't recorded (${(error as Error).message}), so nodrail runs audit won't count it.`;
  }
}

/** An answer, and beside it what wasn't recorded: the decision is the same. */
export function noting(
  answer: RunLimitAnswer,
  note: string | null,
): RunLimitAnswer {
  if (!note) return answer;
  const said = answer.refusal ? "refusal" : "warning";
  return { ...answer, [said]: [answer[said], note].filter(Boolean).join("\n") };
}
