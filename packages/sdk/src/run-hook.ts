// The Claude Code hook with a run ledger, used when the rules have gates,
// budgets or contracts. Rules without them never touch the ledger: see
// hookCommand.
import { existsSync } from "node:fs";
import { deny, nonEmptyText, type HookResult } from "./actions.ts";
import { earlierDelivery, settle } from "./budget-ledger.ts";
import { HANDBACK_TOOL } from "./hook-runs.ts";
import { codexTurn, handedTurn } from "./codex-turns.ts";
import { finishStep, reported, startStep } from "./run-report.ts";
import { readRun, record, runFile, withRunLock } from "./ledger.ts";
import { callPlaces, type Environment, type Placement } from "./run-key.ts";
import {
  decideAndRecord,
  judgeInRun,
  refusedInProject,
  stepOf,
  unrecorded,
} from "./judge-in-run.ts";
import {
  judgeToolCall,
  parseEvent,
  type LocalHookOptions,
} from "./local-hook.ts";
import { hasContracts } from "./policies.ts";
import { isOutcome, isRunHookAction } from "./hook-host-event.ts";
import { tokensOf } from "./outcome-readings.ts";
import { callKey, resultEntry, type OutcomeOptions } from "./run-calls.ts";
import { limitedJob } from "./job-hook.ts";
import { postponed } from "./unanswered-calls.ts";
import { type RunEvent } from "./runs.ts";
import {
  releaseDispatchOutcome,
  rollbackDeniedDispatch,
} from "./hook-run-limit.ts";
import { reportedKeys } from "./hook-keys.ts";
import {
  finishedBefore,
  finishedEvent,
  subjectReader,
  type Step,
} from "./run-steps.ts";

const quiet: HookResult = { exitCode: 0, stdout: "", stderr: "" };

type Where = Placement;
type Event = Record<string, unknown>;

export { judgeInRun, stepOf };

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
    const { work, project } = callPlaces(event, env);
    result = settleCall(event, options, work);
    if (project) {
      const there = settleCall(event, { ...options, report: null }, project);
      result = { ...result, stderr: result.stderr + there.stderr };
    }
  } catch (error) {
    result = { ...quiet, stderr: `Nodrail: ${(error as Error).message}\n` };
  }
  return unreleased
    ? { ...result, stderr: `${result.stderr}${unreleased}` }
    : result;
}

/** A call's places, or why they can't be told: nothing it claimed is kept. */
function placedCall(
  event: Event,
  env: Environment,
  options: LocalHookOptions,
  placed: Placement | undefined,
) {
  try {
    return callPlaces(event, env, {
      pin: !options.accessRefusal,
      placed,
    });
  } catch (error) {
    rollbackDeniedDispatch(event, env, options.dispatchClaims);
    return `Nodrail: ${(error as Error).message}`;
  }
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
  const places = placedCall(event, env, options, placed);
  if (typeof places === "string")
    return step
      ? { ...quiet, stderr: `${places} The step isn't recorded.\n` }
      : unrecorded(places, options);
  if (step)
    return options.accessRefusal
      ? quiet
      : recordStep(event, places.work, options);
  limitedJob(options);
  const result = decideInPlaces(stdin, event, options, places);
  rollbackDeniedDispatch(event, env, options.dispatchClaims, result);
  return result;
}

/** A call refused already, or judged in its project and where it runs. */
function decideInPlaces(
  stdin: string,
  event: Event,
  options: LocalHookOptions,
  places: ReturnType<typeof callPlaces>,
) {
  const { work, project } = places;
  if (options.accessRefusal) {
    const pausedRun = options.pausedRun ?? (project ?? work).run;
    return judgeToolCall(stdin, { ...options, pausedRun }).result;
  }
  return (
    refusedInProject(stdin, event, options, places) ??
    decideInRun(stdin, event, options, work)
  );
}
