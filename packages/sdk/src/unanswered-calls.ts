// The calls that go ahead unanswered (`unreachable: allow`), told to the
// control plane once the host's whole call is answered: only then is it known
// that they went ahead. Copilot sends a patch as one call that is judged file
// by file, and a shared budget's lease can run out at the end. A call with
// neither is recorded with its action, and any other once it is answered.
import { hookTimeLeft } from "./hook-guard.ts";
import { LOCK_WAIT_MS, record, withRunLock } from "./ledger.ts";
import type { RunEvent } from "./runs.ts";

type Unreachable = Extract<RunEvent, { type: "run.unreachable" }>;

/** One such call: where it is recorded, and who is told once it is. */
export type HeldCall = {
  directory: string;
  run: string;
  entry: Unreachable;
  tell: (entry: RunEvent) => void;
};

/** Left of the hook's time once it has waited, to record and answer. */
const ANSWER_MS = 2_000;

/** `final`: whether nothing after a part's own decision can refuse the call. */
export function unansweredCalls(final: () => boolean) {
  const held: HeldCall[] = [];
  const unrecorded: HeldCall[] = [];
  const write = ({ directory, run, entry }: HeldCall) =>
    record(directory, run, entry);
  return {
    /** Call it last, holding the run's lock: what it throws refuses the call. */
    hold(call: HeldCall) {
      if (final()) write(call);
      else unrecorded.push(call);
      held.push(call);
    },
    /**
     * Records the calls that aren't yet, then tells them all, if the whole
     * call still `stands` once no other hook works on the run; whether it
     * does. Throws when the ledger can't be written: nothing is told then.
     */
    settle(stands: () => boolean) {
      const [first] = unrecorded;
      // The parts of one host call are all of its session's run.
      const recorded = first
        ? withRunLock(
            first.directory,
            first.run,
            () => {
              if (!stands()) return false;
              unrecorded.forEach(write);
              return true;
            },
            Math.min(LOCK_WAIT_MS, Math.max(0, hookTimeLeft() - ANSWER_MS)),
          )
        : stands();
      if (recorded) for (const { entry, tell } of held) tell(entry);
      return recorded;
    },
  };
}

export type UnansweredCalls = ReturnType<typeof unansweredCalls>;

/** `held` for a call with more to record first: holds nothing until `release`. */
export function postponed(held: UnansweredCalls | undefined) {
  const calls: HeldCall[] = [];
  const hold = (call: HeldCall) => void calls.push(call);
  return {
    held: held && { ...held, hold },
    release: () => calls.forEach((call) => held?.hold(call)),
  };
}
