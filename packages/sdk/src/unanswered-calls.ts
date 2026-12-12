// The calls that go ahead unanswered (`unreachable: allow`), held until the
// host's whole call is answered: Copilot sends a patch as one call that is
// judged file by file, and a shared budget's lease can run out at the end.
// Only then is it known that they went ahead, and they are recorded, and
// told to the control plane, as that.
import { record, withRunLock } from "./ledger.ts";
import type { RunEvent } from "./runs.ts";

type Unreachable = Extract<RunEvent, { type: "run.unreachable" }>;

/** One such call: where it is recorded, and who is told once it is. */
export type HeldCall = {
  directory: string;
  run: string;
  entry: Unreachable;
  tell: (entry: RunEvent) => void;
};

/**
 * How long the run's lock is waited for, the second time in this call: a
 * hook holds it for a moment, and the whole call has to stay within the
 * host's limit (coordination-rules.ts).
 */
const LOCK_MS = 1_000;

export function unansweredCalls() {
  const held: HeldCall[] = [];
  return {
    hold: (call: HeldCall) => void held.push(call),
    /**
     * Records the calls held, then tells them, if the whole call still
     * `stands` once no other hook works on the run; whether it does.
     * Throws when the ledger can't be written: nothing is told then.
     */
    settle(stands: () => boolean) {
      const [first] = held;
      if (!first) return stands();
      // The parts of one host call are all of its session's run.
      const recorded = withRunLock(
        first.directory,
        first.run,
        () => {
          if (!stands()) return false;
          for (const { directory, run, entry } of held)
            record(directory, run, entry);
          return true;
        },
        LOCK_MS,
      );
      if (recorded) for (const { entry, tell } of held) tell(entry);
      return recorded;
    },
  };
}

export type UnansweredCalls = ReturnType<typeof unansweredCalls>;
