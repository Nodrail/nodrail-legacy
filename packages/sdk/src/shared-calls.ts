// Calls a control plane counts for a run limit (`count: calls`, across the
// project or the environment): the hook matches the call, says which limits
// it matches by their ids alone, and says what has ended. What the call
// runs, its arguments and a key kept on the machine never leave it.
import { nonEmptyText } from "./actions.ts";
import {
  callEnd,
  callStart,
  holdsSlot,
  subagentEnd,
  type CallStart,
  type CallUncounted,
} from "./call-limits.ts";
import {
  countedByServer,
  countsCalls,
  type RunLimit,
} from "./coordination-rules.ts";
import { turnEnd } from "./host-dispatch.ts";
import { turnEndsCalls } from "./lease-give-back.ts";
import { cannot, combined, type RunLimitAnswer } from "./limit-values.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import { sessionRef } from "./session-ref.ts";

type Event = Record<string, unknown>;

/** What the access check says of the calls its event starts or ends. */
export type SharedCallsSent = {
  /** The limits the call matches, comma-separated; empty for none. */
  calls?: string;
  /** The subagent the event is of, hashed. */
  subagent?: string;
  /** What the event ends of the calls its session holds places for. */
  ended?: "call" | "turn" | "subagent" | "session";
};

export type SharedCalls = {
  sent: SharedCallsSent;
  /** The limits the control plane is asked to count the call under. */
  asked: RunLimit[];
  /** What the hook says itself: a matching call that can't be counted. */
  answer: RunLimitAnswer;
};

/** The limits that count calls a connected project's control plane counts. */
export const sharedCallLimits = (document: PolicyDocument) =>
  runLimitsOf(document).filter(
    (limit) => countsCalls(limit) && countedByServer(limit),
  );

/**
 * What an event says to a control plane that counts calls. A call that
 * starts names the limits it matches, even none, so one that names nothing
 * is told apart from a hook that doesn't know to say. One whose end is
 * never seen is refused here and not asked for. Every outcome is told,
 * matched or not: another hook may have rewritten the call, the policy may
 * have changed while it ran, and Copilot names its tools otherwise there, so
 * its start can't be told from it. The control plane knows the calls it
 * counted.
 */
export function sharedCalls(
  event: Event,
  place: { document: PolicyDocument; host: string; now: Date },
): SharedCalls {
  const limits = sharedCallLimits(place.document);
  const nothing: SharedCalls = { sent: {}, asked: [], answer: {} };
  if (!limits.length) return nothing;
  const agent = nonEmptyText(event.agent_id);
  const subagent = agent ? { subagent: sessionRef(agent) } : {};
  if (event.hook_event_name === "PreToolUse") {
    const matched = limits.filter((limit) =>
      holdsSlot(limit, event, place.host, place.now),
    );
    const start: CallStart | CallUncounted | null = matched.length
      ? callStart(event)
      : null;
    if (start && "unsupported" in start)
      return {
        sent: { calls: "", ...subagent },
        asked: [],
        answer: combined(
          matched.map((limit) => cannot(limit, start.unsupported)),
        ),
      };
    return {
      sent: { calls: matched.map(({ id }) => id).join(","), ...subagent },
      asked: matched,
      answer: {},
    };
  }
  const ended = endedBy(event, place.host);
  if (!ended) return nothing;
  return { ...nothing, sent: { ended, ...subagent } };
}

/** What a host's event ends of the calls its session made. */
function endedBy(event: Event, host: string): SharedCallsSent["ended"] {
  if (callEnd(event)) return "call";
  if (turnEnd(event)) {
    if (event.hook_event_name === "SessionEnd") return "session";
    return turnEndsCalls(host) ? "turn" : undefined;
  }
  return subagentEnd(event) && turnEndsCalls(host) ? "subagent" : undefined;
}

/**
 * The limits a control plane was asked to count the call under and didn't
 * say it did: one that doesn't count calls answers nothing of them, and its
 * silence never stands for a place taken.
 */
export function notCounted(
  asked: readonly RunLimit[],
  counted: readonly string[] | undefined,
): RunLimitAnswer {
  return combined(
    asked
      .filter(({ id }) => !counted?.includes(id))
      .map((limit) =>
        cannot(
          limit,
          "the control plane didn't say it counted it (one that doesn't list limit.calls can't)",
        ),
      ),
  );
}
