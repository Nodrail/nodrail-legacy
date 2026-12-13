// Run limits that count calls (engine level 12): which tool calls hold a
// slot, by the limit's matcher, which the rule compiler compiled as a
// rule's; and which outcome gives the slot back. The hook counts them on
// this machine (hook-run-limit.ts, lease-store.ts), or asks the control
// plane to (shared-calls.ts).
import { describeToolCall, nonEmptyText, type ToolInput } from "./actions.ts";
import {
  countedLocally,
  countsCalls,
  limitCount,
  type CallMatch,
  type RunLimit,
} from "./coordination-rules.ts";
import type { DispatchStart, Uncounted } from "./host-dispatch.ts";
import { cannot, cannotDispatch, type RunLimitAnswer } from "./limit-values.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import {
  matches,
  askedAbout,
  shownCommands,
  type Descriptor,
  type EvaluatedRule,
} from "./evaluator.ts";

type Event = Record<string, unknown>;

/** A call a limit that counts calls can count: its tool call and session. */
export type CallStart = { call: string; session: string };

/** Why a matching call can't be counted: it would hold a slot it never gives back. */
export type CallUncounted = { unsupported: string };

const asRule = (match: CallMatch, at: number): EvaluatedRule => ({
  logicalRuleId: `calls-${at}`,
  agentId: null,
  installationId: null,
  toolKey: match.toolKey,
  operationKey: match.operationKey,
  // A call is counted as a deny rule matches it: a parameter it lacks
  // still counts it, so leaving one out never frees a slot.
  effect: "deny",
  resource: match.resource,
  conditions: match.conditions,
  expiresAt: null,
});

/**
 * The call as the rules see it, each part of a chain as its own command,
 * and each command a lone `&` sends to the background as its own call.
 */
function described(event: Event, host: string | undefined): Descriptor[] {
  const tool = nonEmptyText(event.tool_name);
  const input = event.tool_input;
  if (!tool || typeof input !== "object" || input === null) return [];
  const command = (input as ToolInput).command;
  const pieces =
    typeof command === "string" && backgrounds(command)
      ? command
          .split(/(?<![&|<>])&(?![&>])/)
          .map((piece) => piece.trim())
          .filter(Boolean)
      : [];
  return [undefined, ...pieces].flatMap((piece) =>
    descriptorsOf(
      describeToolCall(
        tool,
        (piece === undefined
          ? input
          : { ...input, command: piece }) as ToolInput,
        nonEmptyText(event.cwd),
        host,
      ),
    ),
  );
}

function descriptorsOf(action: ReturnType<typeof describeToolCall>) {
  if (!action) return [];
  const whole: Descriptor = {
    agentId: "local-agent",
    installationId: "local-install",
    toolKey: action.tool,
    operationKey: action.operation,
    resourceKind: action.resource.kind,
    resourceId: action.resource.id,
    params: action.params as Descriptor["params"],
  };
  const parts =
    action.tool === "shell" &&
    action.operation === "command.compound" &&
    Array.isArray(action.params.parts)
      ? action.params.parts.filter((part) => typeof part === "string")
      : [];
  return [
    whole,
    ...shownCommands(whole),
    ...parts.map((part) => ({
      ...whole,
      operationKey: "command.run",
      resourceId: part,
      params: { ...whole.params, command: part },
    })),
  ];
}

/** Whether a call holds a slot of this limit: any part matches its matcher. */
export function holdsSlot(
  limit: RunLimit,
  event: Event,
  host: string | undefined,
  now: Date,
) {
  const rules = (limit.calls ?? []).map(asRule);
  return described(event, host).some((descriptor) =>
    askedAbout(descriptor, rules).some((rule) =>
      matches(rule, descriptor, now),
    ),
  );
}

/**
 * The call a PreToolUse starts, as a limit that counts calls counts it, or
 * why it can't be: a call the host never reports the end of would hold
 * its slot until its lease runs out.
 */
export function callStart(event: Event): CallStart | CallUncounted {
  const input = event.tool_input;
  if (
    typeof input === "object" &&
    input !== null &&
    (input as ToolInput).run_in_background === true
  )
    return {
      unsupported:
        "a background call has no outcome the hook sees, so its slot would never be given back",
    };
  if (
    typeof input === "object" &&
    input !== null &&
    typeof (input as ToolInput).command === "string" &&
    backgrounds((input as ToolInput).command as string)
  )
    return {
      unsupported:
        "a command sent to the background with & ends before its work does, so its slot would be given back too soon",
    };
  const call = nonEmptyText(event.tool_use_id);
  const session = nonEmptyText(event.session_id);
  if (!call || !session)
    return { unsupported: "it has no stable session and tool call id" };
  return { call, session };
}

/**
 * Whether a shell command sends something to the background: a lone `&`
 * outside quotes, not part of `&&`, `|&`, `&>`, `>&` or `<&`. A guard
 * against mistakes, not a parser: a determined agent spells a command so
 * no matcher sees it (see run-limits.md).
 */
export function backgrounds(command: string) {
  const bare = command
    .replace(/\\[\s\S]/g, "  ")
    .replace(/'[^']*'|"[^"]*"/g, " ");
  return /(^|[^&|<>])&(?![&>])/.test(bare);
}

/** The call an outcome ends, on any tool: its tool call and session. */
export function callEnd(event: Event) {
  const name = event.hook_event_name;
  if (name !== "PostToolUse" && name !== "PostToolUseFailure") return null;
  const call = nonEmptyText(event.tool_use_id);
  const session = nonEmptyText(event.session_id);
  return call && session ? { call, session } : null;
}

/**
 * The subagent whose turn this event ends, and its session: its calls'
 * places end with it (SubagentStop, or a Stop that carries `agent_id`).
 */
export function subagentEnd(event: Event) {
  const name = event.hook_event_name;
  const agent = nonEmptyText(event.agent_id);
  const session = nonEmptyText(event.session_id);
  if (name !== "SubagentStop" && name !== "Stop") return null;
  return agent && session ? { agent, session } : null;
}

/** A limit whose places are held per tool call: dispatches, or calls. */
export const perCall = (limit: RunLimit) =>
  limitCount(limit) === "dispatches" || countsCalls(limit);

/** Whether this machine counts a limit that counts calls. */
export const countsCallsHere = (document: PolicyDocument) =>
  runLimitsOf(document).some(
    (limit) => countsCalls(limit) && countedLocally(limit),
  );

/**
 * The tool call a limit holds its place by: a dispatch's or a counted
 * call's; none for a session's own; or why the limit can't count it.
 */
export function heldBy(
  limit: RunLimit,
  {
    start,
    call,
  }: {
    start: DispatchStart | Uncounted | null;
    call: CallStart | CallUncounted | null;
  },
): { call?: string } | { answer: RunLimitAnswer } {
  const count = limitCount(limit);
  if (count === "dispatches") {
    if (start && "unsupported" in start)
      return { answer: cannotDispatch(limit, start) };
    return start ? { call: start.call } : {};
  }
  if (count !== "calls") return {};
  if (!call || "unsupported" in call)
    return {
      answer: cannot(limit, call?.unsupported ?? "it isn't a tool call"),
    };
  return { call: call.call };
}
