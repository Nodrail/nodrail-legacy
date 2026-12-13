// Stopping a run: a kill switch for one piece of work. While the latest of
// the run's `run.stopped` and `run.resumed` is a stop, every call in it is
// denied, whatever the rules say, until a person resumes it. Locally the
// ledger holds the stop (`nodrail stop`, or a loop guard with
// `then: stop_run`); on a control-plane connection the control plane does.
import { existsSync } from "node:fs";
import {
  ledgerDirectory,
  readWholeRun,
  record,
  runFile,
  withRunLock,
  type Environment,
} from "./ledger.ts";
import { stopDenial } from "./host-denial.ts";
import { parseEvent, type LocalHookOptions } from "./local-hook.ts";
import {
  asSent,
  callFolder,
  callRun,
  gitPlace,
  mayBeInTwoRuns,
  runPlacement,
  type Placement,
} from "./run-key.ts";
import type { RunEvent } from "./runs.ts";

export type RunStopped = Extract<RunEvent, { type: "run.stopped" }>;
export type RunResumed = Extract<RunEvent, { type: "run.resumed" }>;

/** A stop's reason, as runs keep it: one line, at most 500 characters. */
export const MAX_STOP_REASON = 500;

/** The stop in force, or null: the latest of the run's stops and resumes. */
export function latestStop(events: readonly RunEvent[]): RunStopped | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "run.stopped") return event;
    if (event?.type === "run.resumed") return null;
  }
  return null;
}

/**
 * On a control-plane connection, a loop guard's stop the control plane
 * hasn't confirmed yet: the ledger holds it until it is handed over (a
 * `run.resumed` by `control_plane`), so the run stays stopped here even
 * when telling the control plane failed. A person's stop is never one: the
 * CLI only stops local runs.
 */
export function pendingGuardStop(events: readonly RunEvent[]) {
  const stop = latestStop(events);
  return stop?.by === "guard" && stop.guard ? stop : null;
}

/**
 * The reason without its trailing dots and spaces, so the sentence ends once.
 * A plain scan: a regex here would backtrack on long runs of spaces.
 */
function withoutTrailingStops(text: string) {
  let end = text.length;
  while (end > 0 && /[.\s]/.test(text[end - 1]!)) end--;
  return text.slice(0, end).trim();
}

/** What a stopped run's calls are told, so the agent stops and says why. */
export function stopRefusal(
  run: string,
  stop: { by: "person" | "guard"; reason: string },
) {
  const reason = withoutTrailingStops(stop.reason);
  return `Nodrail: run ${run} was stopped (${stop.by}): ${reason}. A person can resume it in the console or with nodrail resume.`;
}

/** A reason as one line that fits a stop: spaces collapsed, cut at 500. */
export function stopReason(text: string) {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_STOP_REASON);
}

/**
 * The stop in force for the call's run, read without the run lock, for rules
 * that keep no ledger: a hook that never touches the ledger still honours
 * `nodrail stop`. With `pin`, the session's run is pinned as any run's is, where
 * git has worktrees it could move to: otherwise a stop of the run it started
 * in would miss it there. Nothing else is written.
 */
export function ledgerStop(
  event: { cwd?: unknown; session_id?: unknown },
  env: Environment,
  { pin = false } = {},
) {
  const cwd = callFolder(event);
  const directory = ledgerDirectory(cwd, env);
  const pins = pin && gitPlace(cwd) !== null;
  if (!pins && !existsSync(directory)) return null;
  const run = callRun(event, env, { pin: pins, directory });
  if (!run || !existsSync(runFile(directory, run))) return null;
  // A run too long to decide on still says whether it is stopped.
  const stop = latestStop(readWholeRun(directory, run));
  return stop ? { run, stop } : null;
}

type FoundStop = { run: string; stop: RunStopped };

/** What a stop refuses the call with, before the rules. */
const stopped = ({ run, stop }: FoundStop) => ({
  accessRefusal: stopRefusal(run, stop),
  accessDenial: stopDenial(stop),
  pausedRun: run,
});

/** The refusal for a call in the stopped run `find` gives, or null. */
function refusedBy(find: () => FoundStop | null) {
  try {
    const found = find();
    return found && stopped(found);
  } catch (error) {
    // The ledger couldn't be read: the stop it may hold can't be ignored.
    return {
      accessRefusal: `Nodrail: ${(error as Error).message} So this action is blocked.`,
    };
  }
}

/**
 * A local stop, for rules that keep no run ledger, so never read it: in the
 * run the call is counted in or the one it runs in, either holds.
 */
export function unledgeredStop(stdin: string, env: Environment) {
  const event = parseEvent(stdin);
  return (
    event &&
    refusedBy(
      () =>
        ledgerStop(event, env, { pin: true }) ??
        // Also where the two are one folder: a session whose first call ran
        // elsewhere has a run of each (see `callPlaces`).
        ledgerStop(asSent(event), env),
    )
  );
}

/**
 * The stop in force for a run in its ledger. Connected, the control plane
 * holds the stop and the access check said, except a guard's stop it hasn't
 * confirmed: told again, and still in force here.
 */
export function stopInForce(
  events: readonly RunEvent[],
  options: Pick<LocalHookOptions, "controlPlaneStops" | "guardStopped">,
  { directory, run }: { directory: string; run: string },
) {
  if (!options.controlPlaneStops) return latestStop(events);
  const pending = pendingGuardStop(events);
  if (pending?.guard)
    options.guardStopped?.({
      run,
      guard: pending.guard,
      reason: pending.reason,
      directory,
    });
  return pending;
}

/**
 * The stop of a watched call's run, read before its decision in the run's
 * lock, which holds nothing back; and where the run is, so that decision
 * doesn't ask git again. A run too long to decide on still says it.
 */
export function watchedStop(
  stdin: string,
  env: Environment,
  options: Parameters<typeof stopInForce>[1],
) {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  let placed: Placement | undefined;
  const stopAt = (place: Placement) => {
    const { directory, run } = place;
    if (!run) return null;
    const events = readWholeRun(directory, run);
    const stop = stopInForce(events, options, { directory, run });
    return stop && { run, stop };
  };
  const refusal =
    event &&
    refusedBy(() => {
      placed = runPlacement(event, env, { pin: false });
      // Where the call runs, when that is elsewhere: its stop holds too.
      return (
        stopAt(placed) ??
        (mayBeInTwoRuns(event, env)
          ? stopAt(runPlacement(asSent(event), env, { pin: false }))
          : null)
      );
    });
  return { refusal, placed };
}

/** Whether the ledger changed, and the stop in force afterwards (null: running). */
export type StopChange = { changed: boolean; stop: RunStopped | null };

/**
 * Stops a run in its ledger, under its lock. A run already stopped stays
 * stopped as it was: the first reason stands.
 */
export function stopInLedger(
  directory: string,
  run: string,
  stop: { reason: string; at: Date },
): StopChange {
  const reason = stopReason(stop.reason);
  if (!reason) throw new Error("A stop needs a reason.");
  return withRunLock(directory, run, () => {
    const now = latestStop(readWholeRun(directory, run));
    if (now) return { changed: false, stop: now };
    const event: RunStopped = {
      type: "run.stopped",
      at: stop.at.toISOString(),
      by: "person",
      reason,
    };
    record(directory, run, event);
    return { changed: true, stop: event };
  });
}

/** Resumes a stopped run in its ledger, under its lock; a running one is left as it is. */
export function resumeInLedger(
  directory: string,
  run: string,
  at: Date,
): StopChange {
  return withRunLock(directory, run, () => {
    if (!latestStop(readWholeRun(directory, run)))
      return { changed: false, stop: null };
    const event: RunResumed = {
      type: "run.resumed",
      at: at.toISOString(),
      by: "person",
    };
    record(directory, run, event);
    return { changed: true, stop: null };
  });
}

export type GuardStop = { run: string; guard: string; reason: string };

/** A guard's stop to tell the control plane, and the ledger that holds it until then. */
export type PendingStop = GuardStop & { directory: string };

/** How long telling the control plane of a guard's stop may take. */
const TELL_TIMEOUT_MS = 3_000;

/**
 * Whether a refusal may go away by itself: a timeout, a rate limit or a
 * server error. Any other 4xx (a control plane without the route yet, a
 * token without the scope, a body it rejects) stays until a person acts.
 */
function passing(status: number) {
  return status >= 500 || status === 408 || status === 429;
}

/**
 * Tells the control plane that a loop guard stopped a connected run, so
 * every call in it is refused there until a person resumes it. Null once it
 * holds the stop; otherwise a warning, and the ledger keeps the stop
 * pending, so the run stays stopped here and the next call tells it again.
 * When the control plane refuses it for good, its console never sees the
 * stop, so the warning says the person resumes it here, with
 * `nodrail resume`.
 */
export async function tellStop(
  config: { url: string; token: string; fetch?: typeof fetch },
  stop: GuardStop,
): Promise<string | null> {
  try {
    const response = await (config.fetch ?? fetch)(
      `${config.url}/api/v1/runtime/runs/stop`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(stop),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(TELL_TIMEOUT_MS),
      },
    );
    if (response.ok) return null;
    if (!passing(response.status))
      return `Nodrail: guard ${stop.guard} stopped run ${stop.run} here, but the control plane refused it (${response.status}), so its console can't resume it. The run stays stopped here until a person runs \`nodrail resume ${stop.run}\` in this folder; each call tells the control plane again meanwhile.\n`;
    return `Nodrail: guard ${stop.guard} stopped run ${stop.run} here, but the control plane answered ${response.status}; the run stays stopped here, and the next call tells it again.\n`;
  } catch (error) {
    return `Nodrail: guard ${stop.guard} stopped run ${stop.run} here, but the control plane couldn't be told (${(error as Error).message}); the run stays stopped here, and the next call tells it again.\n`;
  }
}

/**
 * The control plane holds a guard's stop now: the ledger's copy is handed
 * over, so a person's resume in the console is the only one that counts,
 * and the folder used without the control plane isn't blocked by a stop
 * resumed there. Under the run's lock; a stop already handed over, or
 * replaced, is left as it is.
 */
export function handOverStop(directory: string, run: string, at: Date) {
  return withRunLock(directory, run, () => {
    if (!pendingGuardStop(readWholeRun(directory, run))) return false;
    const event: RunResumed = {
      type: "run.resumed",
      at: at.toISOString(),
      by: "control_plane",
    };
    record(directory, run, event);
    return true;
  });
}

/**
 * Connected, the control plane holds a run's stop: the hook reads only the
 * ledger's pending guard stops, and a guard's stop is collected while the
 * call is decided, then told to the control plane once the decision is
 * made, and handed over once it holds it. Local, nothing.
 */
export function connectedStops(
  remote:
    { url: string; token: string; fetch?: typeof fetch } | null | undefined,
  settings: { decide: string } | null,
  now: () => Date = () => new Date(),
) {
  const config = settings?.decide === "cloud" ? remote : null;
  const stops: PendingStop[] = [];
  return {
    options: config
      ? {
          controlPlaneStops: true,
          guardStopped: (stop: PendingStop) => {
            stops.push(stop);
          },
        }
      : {},
    async tell(warn: (text: string) => void) {
      for (const { directory, ...stop } of config ? stops : []) {
        const warning = await tellStop(config!, stop);
        if (warning) {
          warn(warning);
          continue;
        }
        try {
          handOverStop(directory, stop.run, now());
        } catch (error) {
          // Still pending here: the next call tells it again, and is denied.
          warn(`Nodrail: ${(error as Error).message}\n`);
        }
      }
    },
  };
}
