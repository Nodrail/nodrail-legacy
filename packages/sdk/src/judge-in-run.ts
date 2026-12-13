// One call judged with a run's history and recorded in it, and the second run
// a call that left its project is judged in: see `callPlaces`.
import { resolve } from "node:path";
import {
  deny,
  nonEmptyText,
  type HookResult,
  type ToolInput,
} from "./actions.ts";
import { earlierDelivery } from "./budget-ledger.ts";
import { resolveHookCaller } from "./hook-caller.ts";
import {
  keyProblems,
  keysBeforeCall,
  keysOfDispatch,
  reportedKeys,
} from "./hook-keys.ts";
import { deniesCall } from "./hook-touches.ts";
import { stopDenial } from "./host-denial.ts";
import { readRun, withRunLock } from "./ledger.ts";
import {
  judgeToolCall,
  parseEvent,
  type LocalHookOptions,
} from "./local-hook.ts";
import { callKey, recordCall } from "./run-calls.ts";
import type { callPlaces, Placement } from "./run-key.ts";
import { reported } from "./run-report.ts";
import { asEnforced, watchedPast, wentAhead } from "./run-watched.ts";
import { subjectReader, type Step } from "./run-steps.ts";
import { stopInForce, stopRefusal } from "./run-stop.ts";

type Where = Placement;
type Event = Record<string, unknown>;

export const stepOf = (event: Event, options?: LocalHookOptions): Step | null =>
  resolveHookCaller(event, options?.agent ?? "unnamed", options?.caller).step ??
  null;

type Decided = { result: HookResult; wentAhead: boolean };

/** A call judged with a run's history, recording nothing. */
export function judgeInRun(
  stdin: string,
  options: LocalHookOptions,
  run: NonNullable<LocalHookOptions["run"]>,
  place: Pick<Where, "cwd" | "env">,
) {
  const event = parseEvent(stdin);
  const input = event?.tool_input as ToolInput | undefined;
  const command = nonEmptyText(input?.command);
  const folder = command ? nonEmptyText(input?.workdir) : undefined;
  const cwd = folder
    ? resolve(nonEmptyText(event?.cwd) ?? place.cwd, folder)
    : place.cwd;
  return judgeToolCall(stdin, {
    ...options,
    run,
    subject: subjectReader(options.document, cwd),
    keyProblem: keyProblems(
      { ...place, cwd, command },
      run.events,
      options.document,
    ),
    budgets: options.budgets ?? "local",
  });
}

/**
 * A call whose run couldn't be read, named or recorded: blocked, as it can't
 * be counted. Watched, it goes ahead, and is told to be missing from the
 * run's history, as `nodrail runs audit` won't list it.
 */
export function unrecorded(
  why: string,
  { watch }: LocalHookOptions,
): HookResult {
  const result = deny(`${why} So this action is blocked.`);
  return watch
    ? {
        ...result,
        stderr: `${why} This call goes ahead in audit mode, unrecorded.\n`,
      }
    : result;
}

const blocked = (error: unknown, options: LocalHookOptions): Decided => ({
  result: unrecorded(`Nodrail: ${String(error)}`, options),
  wentAhead: false,
});

/**
 * A tool call, decided with the run's history, then recorded in it, while no
 * other hook works on the run: two calls at once can't both pass a budget's
 * last slot, nor be decided without seeing each other. The run's keys are
 * pinned first, so the decision carries them.
 */
export function decideAndRecord(
  stdin: string,
  event: Event,
  options: LocalHookOptions,
  place: Where & { run: string },
): Decided {
  const { directory, run } = place;
  const step = stepOf(event, options);
  const key = callKey(event, options);
  const history = readRun(directory, run);
  const stopped = stopInForce(history, options, { directory, run });
  if (stopped)
    return {
      result: judgeToolCall(stdin, {
        ...options,
        accessRefusal: stopRefusal(run, stopped),
        accessDenial: stopDenial(stopped),
        pausedRun: run,
      }).result,
      wentAhead: false,
    };
  // A host that delivers the same call again gets the decision it got the
  // first time, judged on the history then, and nothing is counted twice.
  const earlier = key ? earlierDelivery(history, key) : -1;
  if (earlier >= 0) {
    const then = { run, step, events: history.slice(0, earlier) };
    return {
      result: judgeInRun(stdin, options, then, place).result,
      wentAhead: false,
    };
  }
  let pinned;
  try {
    pinned = keysBeforeCall(place, history, options);
  } catch (error) {
    return blocked(error, options);
  }
  const judged = judgeInRun(
    stdin,
    options,
    { run, step, events: pinned.events },
    place,
  );
  const { action, decision } = judged;
  // Past a limit, a contract or a lock, as enforcement would have answered:
  // a watched call goes ahead all the same, and holds no slot.
  const { result } = asEnforced(judged, options);
  if (!action || !decision) return { result, wentAhead: false };
  const past = watchedPast(judged, options);
  const allowed = !past && wentAhead(decision.outcome, options.unmatched);
  // Watched, a call the policy denies goes ahead anyway: recorded as what
  // happened, so later gates and budgets read the real history.
  const watched = !!options.watch && !allowed;
  const ahead = allowed || watched;
  let notes = pinned.notes;
  try {
    // The brief of a dispatch that goes ahead can give keys their values.
    const briefed = ahead
      ? keysOfDispatch(place, pinned.events, judged.brief, options)
      : pinned;
    if (briefed !== pinned) notes += briefed.notes;
    const keys = reportedKeys(briefed.events, options.document);
    recordCall(event, options, place, {
      call: { key, step, action, decision, ahead, watched, past },
      tell: (entry) => reported(options, run, entry, { keys }),
    });
  } catch (error) {
    // Unrecorded, the call would not count against a budget.
    return blocked(error, options);
  }
  const warnings = decision.warnings.map((text) => `Nodrail: ${text}\n`);
  return {
    result: { ...result, stderr: result.stderr + warnings.join("") + notes },
    wentAhead: ahead,
  };
}

/**
 * What a call is judged by in its project when it runs elsewhere: stops,
 * budgets, limits and loop guards. Its gates are about the work where it
 * runs, and are judged there.
 */
export function countedOnly(options: LocalHookOptions): LocalHookOptions {
  const { document } = options;
  return {
    ...options,
    evidence: null,
    document: document.version === 1 ? document : { ...document, gates: [] },
  };
}

const goesAhead = (result: HookResult) =>
  result.exitCode === 0 && !deniesCall(result);

/** Whether the history where the call runs lets it go ahead, recording nothing. */
function allowedThere(
  stdin: string,
  event: Event,
  options: LocalHookOptions,
  place: Where,
) {
  if (!place.run) return true;
  const events = readRun(place.directory, place.run);
  const key = callKey(event, options);
  const earlier = key ? earlierDelivery(events, key) : -1;
  if (stopInForce(events, options, { ...place, run: place.run })) return false;
  const { result } = judgeInRun(
    stdin,
    { ...options, observe: null },
    {
      run: place.run,
      step: stepOf(event, options),
      events: earlier < 0 ? events : events.slice(0, earlier),
    },
    place,
  );
  return goesAhead(result);
}

/**
 * A call that runs away from its project counts there too, and is refused
 * when the project's stops, budgets or loop guards refuse it: its folder
 * can't put it out of their reach. Returns that refusal, or null. A call
 * refused where it runs isn't counted here, and one that goes ahead is told
 * once, from there. A hook that only watches refuses nothing, so it counts
 * the call where it runs.
 */
export function refusedInProject(
  stdin: string,
  event: Event,
  options: LocalHookOptions,
  { work, project }: ReturnType<typeof callPlaces>,
): HookResult | null {
  if (!project?.run || options.watch) return null;
  const { run } = project;
  const said: (() => void)[] = [];
  try {
    if (!allowedThere(stdin, event, options, work)) return null;
    const counted = countedOnly({
      ...options,
      observe:
        options.observe && ((item) => said.push(() => options.observe?.(item))),
      report:
        options.report &&
        ((...told) => said.push(() => options.report?.(...told))),
    });
    const { result } = withRunLock(project.directory, run, () =>
      decideAndRecord(stdin, event, counted, { ...project, run }),
    );
    if (goesAhead(result)) return null;
    for (const tell of said) tell();
    return result;
  } catch (error) {
    return blocked(error, options).result;
  }
}
