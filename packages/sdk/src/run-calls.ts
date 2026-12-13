// What a tool call records in its run's ledger: its action, with the
// described call's digest; what it sets aside in numeric budgets; the stop a loop
// guard makes; and its result once the host says how it went.
import { randomUUID } from "node:crypto";
import { nonEmptyText } from "./actions.ts";
import { reservationsFor } from "./budget-ledger.ts";
import { record } from "./ledger.ts";
import { isChange } from "./changes.ts";
import { callDigest, inputDigest } from "./call-digest.ts";
import {
  callerOf,
  type judgeToolCall,
  type LocalHookOptions,
} from "./local-hook.ts";
import { limitsOf } from "./policies.ts";
import { guardFinding } from "./loop-guard.ts";
import { stopReason } from "./run-stop.ts";
import type { Step } from "./run-steps.ts";
import type { RunEvent } from "./runs.ts";
import type { WatchedDenial, WatchedReason } from "./run-watched.ts";
import { denialRule } from "./host-denial.ts";
import { watchedCall } from "./watched-call.ts";

type Event = Record<string, unknown>;
type Decision = NonNullable<ReturnType<typeof judgeToolCall>["decision"]>;

export type OutcomeOptions = Pick<
  LocalHookOptions,
  "host" | "keyHost" | "now" | "report"
> &
  Partial<Pick<LocalHookOptions, "document">>;

const SUBAGENT_TOOLS = new Set(["Agent", "Task"]);

const KEY = /^[a-z][a-z0-9-]{0,31}:[\x21-\x7e]{1,200}$/;

/** The call's key, `host:tool_use_id`, or null when the host gave no id. */
export function callKey(
  event: Event,
  options: Pick<OutcomeOptions, "host" | "keyHost">,
) {
  const id = nonEmptyText(event.tool_use_id);
  const key = `${options.keyHost ?? options.host ?? "claude-code"}:${id}`;
  return id && KEY.test(key) ? key : null;
}

/**
 * What a call that goes ahead sets aside in each numeric budget that covers
 * it. Without a key from the host it can never be settled: it stays counted.
 */
export function reserve(
  event: Event,
  options: LocalHookOptions,
  call: {
    key: string | null;
    decision: Decision;
    action: { tool: string; operation: string };
    step: string | null;
    agent: string;
  },
) {
  const limits = call.decision.limits ?? [];
  if (!limits.length) return [];
  const host = options.keyHost ?? options.host ?? "claude-code";
  return reservationsFor(limits, limitsOf(options.document), {
    key: call.key ?? `${host}:unkeyed-${randomUUID()}`,
    tool: call.action.tool,
    operation: call.action.operation,
    step: call.step,
    agent: call.agent,
    at: options.now.toISOString(),
    input_sha256: inputDigest(event.tool_input),
  });
}

export function actionEntry(
  event: Event,
  options: LocalHookOptions,
  call: {
    key: string | null;
    step: Step | null;
    action: NonNullable<ReturnType<typeof judgeToolCall>["action"]>;
    decision: Decision;
    ahead: boolean;
    /** The policy would have denied it, and it went ahead because the hook only watches. */
    watched?: boolean;
    /** The run limit, contract or path lock it went past, if that came first. */
    past?: WatchedDenial | null;
  },
): Extract<RunEvent, { type: "action" }> {
  const { key, step, action, decision, ahead, watched } = call;
  const measureTokens =
    SUBAGENT_TOOLS.has(nonEmptyText(event.tool_name) ?? "") &&
    limitsOf(options.document).some((limit) => limit.measure.kind === "tokens");
  // The call as described, which loop guards compare: not the host's input,
  // whose free-text fields (a Bash call's description) vary call to call.
  const input = callDigest(action);
  return {
    type: "action",
    step: step?.id ?? null,
    agent: callerOf(event, options).agent,
    at: options.now.toISOString(),
    tool: action.tool,
    operation: action.operation,
    // What happened: a watched call went ahead, whatever the policy said.
    outcome: watched ? "allow" : decision.outcome,
    ...(!watched &&
    decision.outcome === "deny" &&
    decision.reason === "gate" &&
    decision.matchedRuleId
      ? { gate: decision.matchedRuleId }
      : {}),
    change: isChange(action) && ahead,
    ...(measureTokens ? { measure_tokens: true } : {}),
    ...(key ? { key } : {}),
    ...(input ? { input_sha256: input } : {}),
  };
}

const WATCHED_REASON: Record<Decision["reason"], WatchedReason> = {
  explicit_rule: "rule",
  gate: "gate",
  budget: "budget",
  guard: "guard",
  no_matching_rule: "unmatched",
};

/**
 * What enforcement would have done with a watched call that went ahead: the
 * rule, gate, budget, guard, limit or lock that would have denied it, under
 * the id the person declared, why, and which call it was.
 */
export function watchedEntry(
  action: Extract<RunEvent, { type: "action" }>,
  decision: Decision,
  {
    past,
    call,
    declared,
  }: {
    past?: WatchedDenial | null;
    call?: string | null;
    declared?: LocalHookOptions["declared"];
  } = {},
): Extract<RunEvent, { type: "run.watched" }> {
  const id = decision.matchedRuleId;
  return {
    type: "run.watched",
    step: action.step,
    agent: action.agent,
    at: action.at,
    ...(action.key ? { key: action.key } : {}),
    tool: action.tool,
    operation: action.operation,
    ...(past
      ? {
          outcome: "deny",
          rule: (past.denial && denialRule(past.denial)) ?? null,
          reason: past.reason,
        }
      : {
          outcome: decision.outcome === "none" ? "none" : "deny",
          rule: id && (declared?.get(id) ?? id),
          reason: WATCHED_REASON[decision.reason],
        }),
    ...(call ? { call } : {}),
  };
}

/** A call that went ahead unanswered, past these entries. */
export function unreachableEntry(
  action: Extract<RunEvent, { type: "action" }>,
  entries: readonly string[],
): Extract<RunEvent, { type: "run.unreachable" }> {
  return {
    type: "run.unreachable",
    step: action.step,
    agent: action.agent,
    at: action.at,
    ...(action.key ? { key: action.key } : {}),
    tool: action.tool,
    operation: action.operation,
    entries: [...new Set(entries)],
  };
}

/**
 * A loop guard with `then: stop_run` that denied this call stops the run
 * too, in the same lock, unless the hook only watches. Its reason is what
 * the guard found, never the call's input.
 */
export function guardStop(
  decision: Decision,
  options: LocalHookOptions,
): Extract<RunEvent, { type: "run.stopped" }> | null {
  if (options.watch || decision.reason !== "guard") return null;
  const guard = decision.guards?.find(
    ({ id }) => id === decision.matchedRuleId,
  );
  if (!guard?.stopsRun) return null;
  return {
    type: "run.stopped",
    at: options.now.toISOString(),
    by: "guard",
    guard: guard.id,
    // What the guard found, without the denial's advice: the run is stopped.
    reason: stopReason(guardFinding(guard)),
  };
}

/**
 * A call's result, joined to its action by key, for loop guards' breakers:
 * PostToolUse says it succeeded, PostToolUseFailure that it failed. Only a
 * call recorded as an action has one, and only once: the first word stands.
 */
export function resultEntry(
  events: readonly RunEvent[],
  admission: RunEvent | undefined,
  outcome: { key: string; at: string; failed: boolean },
): Extract<RunEvent, { type: "action.result" }> | null {
  const { key, at, failed } = outcome;
  if (admission?.type !== "action") return null;
  if (events.some((e) => e.type === "action.result" && e.key === key))
    return null;
  return {
    type: "action.result",
    step: admission.step,
    agent: admission.agent,
    at,
    key,
    ...(admission.input_sha256 ? { input_sha256: admission.input_sha256 } : {}),
    execution: failed ? "failed" : "succeeded",
  };
}

/**
 * What a call that was decided records: its action, the stop a loop guard
 * makes, and what it sets aside in numeric budgets, each told to `tell`
 * once recorded. Reserved in the same lock as the decision: no other call
 * can take the slot in between. Throws when the ledger can't be written.
 */
export function recordCall(
  event: Event,
  options: LocalHookOptions,
  { directory, run, cwd }: { directory: string; run: string; cwd: string },
  {
    call,
    tell,
  }: {
    call: Parameters<typeof actionEntry>[2];
    tell: (entry: RunEvent) => void;
  },
) {
  const entry = actionEntry(event, options, call);
  // Before its action, so a reader that meets the action knows already.
  // What watching let by is never told: it is this machine's audit, not the
  // run's history.
  if (call.watched)
    record(
      directory,
      run,
      watchedEntry(entry, call.decision, {
        past: call.past,
        call: watchedCall(call.action, cwd),
        declared: options.declared,
      }),
    );
  record(directory, run, entry);
  tell(entry);
  const stop = guardStop(call.decision, options);
  if (stop) {
    record(directory, run, stop);
    tell(stop);
    options.guardStopped?.({
      run,
      guard: stop.guard!,
      reason: stop.reason,
      directory,
    });
  }
  if (!call.ahead) return;
  for (const reservation of reserve(event, options, {
    ...call,
    step: entry.step,
    agent: entry.agent,
  })) {
    record(directory, run, reservation);
    tell(reservation);
  }
  if (options.unanswered) {
    // Last, as nothing here may refuse the call once this says it went ahead.
    if (!options.held) throw new Error("No one records an unanswered call.");
    options.held.hold({
      directory,
      run,
      entry: unreachableEntry(entry, options.unanswered),
      tell,
    });
  }
}
