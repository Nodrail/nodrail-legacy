// The Claude Code hook with a run ledger, used when the rules have gates,
// budgets or contracts. Rules without them never touch the ledger: see
// hookCommand.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  deny,
  nonEmptyText,
  type HookResult,
  type ToolInput,
} from "./actions.ts";
import { earlierDelivery, settle } from "./budget-ledger.ts";
import { HANDBACK_TOOL } from "./hook-runs.ts";
import { codexTurn, handedTurn } from "./codex-turns.ts";
import { finishStep, reported, startStep } from "./run-report.ts";
import { readRun, record, runFile, withRunLock } from "./ledger.ts";
import { runPlacement, type Environment, type Placement } from "./run-key.ts";
import {
  judgeToolCall,
  parseEvent,
  type LocalHookOptions,
} from "./local-hook.ts";
import { hasContracts } from "./policies.ts";
import { isOutcome, isRunHookAction } from "./hook-host-event.ts";
import { tokensOf } from "./outcome-readings.ts";
import { resolveHookCaller } from "./hook-caller.ts";
import {
  callKey,
  recordCall,
  resultEntry,
  type OutcomeOptions,
} from "./run-calls.ts";
import { stopInForce, stopRefusal } from "./run-stop.ts";
import { stopDenial } from "./host-denial.ts";
import { limitedJob } from "./job-hook.ts";
import { postponed } from "./unanswered-calls.ts";
import { type RunEvent } from "./runs.ts";
import { asEnforced, watchedPast, wentAhead } from "./run-watched.ts";
import {
  releaseDispatchOutcome,
  rollbackDeniedDispatch,
} from "./hook-run-limit.ts";
import {
  keyProblems,
  keysBeforeCall,
  keysOfDispatch,
  reportedKeys,
} from "./hook-keys.ts";
import {
  finishedBefore,
  finishedEvent,
  subjectReader,
  type Step,
} from "./run-steps.ts";

const quiet: HookResult = { exitCode: 0, stdout: "", stderr: "" };

type Where = Placement;
type Event = Record<string, unknown>;

export const stepOf = (event: Event, options?: LocalHookOptions): Step | null =>
  resolveHookCaller(event, options?.agent ?? "unnamed", options?.caller).step ??
  null;

/**
 * The stop event's final message. Without contracts, as it always was read.
 * With them, a stop with no `last_assistant_message` delivered none (the
 * step handed back instead, or the host sent nothing): never an empty one.
 */
function stopMessage(event: Event, options: LocalHookOptions) {
  const said = event.last_assistant_message;
  if (!hasContracts(options.document)) return nonEmptyText(said) ?? "";
  return typeof said === "string" ? said : null;
}

/** The entry a stop records, or null when the step already finished. */
function stopEntry(
  event: Event,
  step: Step,
  place: Where & { run: string },
  options: LocalHookOptions,
) {
  // With contracts a step completes once, however many paths deliver it.
  // Without them, a stop that carries no message after the step handed
  // back (Claude Code `auto` mode) adds nothing: the hand-back finished it.
  const once =
    hasContracts(options.document) ||
    !Object.hasOwn(event, "last_assistant_message");
  if (once && finishedBefore(readRun(place.directory, place.run), step))
    return null;
  return finishedEvent({
    document: options.document,
    step,
    message: stopMessage(event, options),
    via: "stop",
    at: options.now.toISOString(),
    cwd: place.cwd,
    revision: options.revision?.(step.agent) ?? null,
  });
}

/**
 * A step starting or finishing. Recording never blocks the agent: a step that
 * failed to record has no verdict, and a gate that needs it stays closed.
 */
function recordStep(
  event: Event,
  place: Where,
  options: LocalHookOptions,
): HookResult {
  const first = stepOf(event, options);
  const { run } = place;
  if (!run || !first) return quiet;
  try {
    withRunLock(place.directory, run, () => {
      let step = first;
      const turn = codexTurn(event, first, readRun(place.directory, run));
      if (turn) {
        if (turn.start) startStep(turn.step, options, { ...place, run });
        if (!turn.finish) return;
        step = turn.step;
      }
      const here = { ...place, run };
      if (event.hook_event_name === "SubagentStart")
        return startStep(step, options, here);
      const entry = stopEntry(event, step, here, options);
      const message = stopMessage(event, options);
      if (entry) finishStep(entry, { message, via: "stop" }, options, here);
    });
    return quiet;
  } catch (error) {
    return { ...quiet, stderr: `Nodrail: ${String(error)}\n` };
  }
}

type Decided = { result: HookResult; wentAhead: boolean };

/** Where a call's shell command runs, and the command: what a key is read for. */
function commandPlace(stdin: string, { cwd, env }: Pick<Where, "cwd" | "env">) {
  const input = parseEvent(stdin)?.tool_input as ToolInput | null | undefined;
  const command = nonEmptyText(input?.command) ?? null;
  // Codex runs a command in the folder its call names.
  const folder = command ? nonEmptyText(input?.workdir) : undefined;
  return { command, env, cwd: folder ? resolve(cwd, folder) : cwd };
}

/** A call judged with a run's history, recording nothing. */
export function judgeInRun(
  stdin: string,
  options: LocalHookOptions,
  run: NonNullable<LocalHookOptions["run"]>,
  place: Pick<Where, "cwd" | "env">,
) {
  return judgeToolCall(stdin, {
    ...options,
    run,
    subject: subjectReader(options.document, place.cwd),
    keyProblem: keyProblems(
      commandPlace(stdin, place),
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
function unrecorded(why: string, { watch }: LocalHookOptions): HookResult {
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
function decideAndRecord(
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
  const here = { run, step, events: pinned.events };
  const judged = judgeInRun(stdin, options, here, place);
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

/** A hand-back's receipt is refused before delivery; the subagent then resends. */
const resend = (reason: string) =>
  deny(
    `Nodrail: your receipt can't be accepted: ${reason}. Hand back again with the same report, ending with a receipt that follows your contract.`,
  );

/**
 * A subagent handing back its report (Claude Code `auto` permission mode):
 * its stop event then carries no message, so the hand-back finishes the
 * step, once the rules let it through, and the stop records nothing more.
 * With contracts the receipt is read before delivery, and an invalid or
 * missing one is refused, so the subagent resends; without them it is read
 * as a stop's would be.
 */
function handback(
  stdin: string,
  event: Event,
  options: LocalHookOptions,
  place: Where & { run: string },
) {
  const step = stepOf(event, options)!;
  const input = event.tool_input as { message?: unknown } | null;
  const message = typeof input?.message === "string" ? input.message : null;
  return withRunLock(place.directory, place.run, () => {
    const done = finishedBefore(readRun(place.directory, place.run), step);
    const entry = done
      ? null
      : finishedEvent({
          document: options.document,
          step,
          message,
          via: "handback",
          at: options.now.toISOString(),
          cwd: place.cwd,
          revision: options.revision?.(step.agent) ?? null,
        });
    if (entry?.receipt && entry.receipt.state !== "valid")
      return resend(entry.receipt.reason ?? "it doesn't follow the contract");
    const { held, release } = postponed(options.held);
    const decided = decideAndRecord(stdin, event, { ...options, held }, place);
    if (entry && decided.wentAhead) {
      finishStep(entry, { message, via: "handback" }, options, place);
    }
    // Its step is recorded too: nothing here refuses it any more.
    release();
    return decided.result;
  });
}

/**
 * A call's outcome (PostToolUse, PostToolUseFailure): its reservations are
 * consumed when it ran, and unknown when it failed with no mediated record
 * saying the provider never had it, which a connector settles itself. A
 * subagent's tokens are measured when a budget counts them; none is
 * unknown, never zero. Never blocks: the call already happened.
 */
function settleCall(event: Event, options: OutcomeOptions, place: Where) {
  const { run } = place;
  const key = callKey(event, options);
  if (!run || !key || !existsSync(runFile(place.directory, run))) return quiet;
  const failed = event.hook_event_name === "PostToolUseFailure";
  try {
    withRunLock(place.directory, run, () => {
      const events = readRun(place.directory, run);
      const at = options.now.toISOString();
      const entries: RunEvent[] = [];
      const settled = settle(events, key, failed ? "unknown" : "consumed", at);
      if (settled) entries.push(settled);
      const admission = events[earlierDelivery(events, key)];
      // Codex has no PostToolUseFailure, so its PostToolUse doesn't say the
      // call succeeded: no result is recorded, which neither counts toward
      // a breaker nor closes it.
      const result =
        options.host === "codex"
          ? null
          : resultEntry(events, admission, { key, at, failed });
      if (result) entries.push(result);
      if (
        admission?.type === "action" &&
        admission.measure_tokens &&
        !events.some((e) => e.type === "budget.measured" && e.key === key)
      )
        entries.push({
          type: "budget.measured",
          step: admission.step,
          agent: admission.agent,
          at,
          key,
          tool: options.host === "codex" ? "codex" : "claude-code",
          operation: "agent",
          path: "tokens",
          amount: failed ? null : tokensOf(event),
        });
      // The repository's policy, when it could be read, says which keys
      // are shared; without it, none go.
      const keys = reportedKeys(events, options.document);
      for (const entry of entries) {
        record(place.directory, run, entry);
        reported(options, run, entry, { keys });
      }
    });
    return quiet;
  } catch (error) {
    return { ...quiet, stderr: `Nodrail: ${String(error)}\n` };
  }
}

const isHandback = (event: Event, options: LocalHookOptions) =>
  options.document.version !== 1 &&
  event.tool_name === HANDBACK_TOOL &&
  stepOf(event) !== null;

/**
 * A Codex parent handing a child more work starts its next turn. The call
 * was already recorded as allowed, so it stays allowed: a turn that failed
 * to record only warns, and its finish is then read as a turn whose start
 * wasn't seen.
 */
function handOn(
  event: Event,
  options: LocalHookOptions,
  place: Where & { run: string },
  result: HookResult,
): HookResult {
  try {
    startStep(
      handedTurn(event, readRun(place.directory, place.run)),
      options,
      place,
    );
    return result;
  } catch (error) {
    const warning = `Nodrail: the turn this call hands over wasn't recorded: ${String(error)}\n`;
    return { ...result, stderr: `${result.stderr}${warning}` };
  }
}

function decideInRun(
  stdin: string,
  event: Event,
  options: LocalHookOptions,
  place: Where,
) {
  const { directory, run } = place;
  if (!run)
    return judgeToolCall(stdin, {
      ...options,
      run: null,
      subject: subjectReader(options.document, place.cwd),
    }).result;
  try {
    const here = { ...place, run };
    return isHandback(event, options)
      ? handback(stdin, event, options, here)
      : withRunLock(directory, run, () => {
          const decided = decideAndRecord(stdin, event, options, here);
          if (decided.wentAhead && options.host === "codex")
            return handOn(event, options, here, decided.result);
          return decided.result;
        });
  } catch (error) {
    // The history couldn't be read, or another hook held the run too long.
    return unrecorded(`Nodrail: ${String(error)}`, options);
  }
}

/** Settle from the admission ledger even if the policy is now unavailable. */
export function runOutcome(
  stdin: string,
  options: OutcomeOptions,
  env: Environment,
): HookResult {
  const event = parseEvent(stdin) as Event | null;
  if (!event) return quiet;
  // Before the run is placed: a run that can't be named still gives its slot back.
  const unreleased = releaseDispatchOutcome(event, { env });
  let result: HookResult;
  try {
    result = settleCall(event, options, runPlacement(event, env));
  } catch (error) {
    result = { ...quiet, stderr: `Nodrail: ${(error as Error).message}\n` };
  }
  return unreleased
    ? { ...result, stderr: `${result.stderr}${unreleased}` }
    : result;
}

/**
 * PreToolUse decides; SubagentStart and SubagentStop record steps, and with
 * contracts a SubagentHandback call finishes its step. The run is
 * NODRAIL_RUN, else the key pinned to the Claude Code session: see runKey.
 * `placed` is where the call's run was already found to be.
 */
export function runHook(
  stdin: string,
  options: LocalHookOptions,
  env: Environment = process.env,
  placed?: Placement,
): HookResult {
  const event = parseEvent(stdin) as Event | null;
  const name = event?.hook_event_name;
  if (event && isOutcome(stdin)) return runOutcome(stdin, options, env);
  const step = name === "SubagentStart" || name === "SubagentStop";
  if (!event || !isRunHookAction(name, step))
    return judgeToolCall(stdin, options).result;
  let place: Where;
  try {
    place = runPlacement(event, env, {
      pin: !options.accessRefusal,
      placed,
    });
  } catch (error) {
    rollbackDeniedDispatch(
      { cwd: nonEmptyText(event.cwd) ?? process.cwd(), env },
      options.dispatchClaims,
    );
    const reason = `Nodrail: ${(error as Error).message}`;
    return step
      ? { ...quiet, stderr: `${reason} The step isn't recorded.\n` }
      : unrecorded(reason, options);
  }
  if (step)
    return options.accessRefusal ? quiet : recordStep(event, place, options);
  limitedJob(options);
  const result = options.accessRefusal
    ? judgeToolCall(stdin, { ...options, pausedRun: place.run }).result
    : decideInRun(stdin, event, options, place);
  rollbackDeniedDispatch(place, options.dispatchClaims, result);
  return result;
}
