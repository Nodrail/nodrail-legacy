// What audit mode (`connect.enforce: watch`) records beside a call the
// policy would have denied, which went ahead because the hook only watches;
// and beside a call that went ahead while the control plane couldn't
// answer, past entries marked `unreachable: allow`.
import { z } from "zod";
import { refused } from "./hook-answer.ts";
import type { HostDenial } from "./host-denial.ts";
import type { Judged, LocalHookOptions } from "./local-hook.ts";
import { runName } from "./policies.ts";
import { writtenWait } from "./run-waited.ts";

/**
 * Why a watched call would have been denied: a rule said so, a gate needed
 * something, a budget was used up, a loop guard held, no rule matched, its
 * brief or input didn't follow its contract, a run limit was full (or
 * couldn't count it), or a path lock was held (or couldn't be asked for).
 */
export const watchedReasons = [
  "rule",
  "gate",
  "budget",
  "guard",
  "unmatched",
  "contract",
  "limit",
  "path_lock",
] as const;
export type WatchedReason = (typeof watchedReasons)[number];

/** A denial the rules didn't make, which watching lets by and records. */
export type WatchedDenial = {
  reason: Extract<WatchedReason, "contract" | "limit" | "path_lock">;
  /** What enforcement would have told the agent. */
  refusal: string;
  denial?: HostDenial;
};

/** Whether the call goes ahead: allowed, or covered by no rule where those are allowed. */
export const wentAhead = (
  outcome: string | undefined,
  unmatched: LocalHookOptions["unmatched"],
) => outcome === "allow" || (outcome === "none" && unmatched === "allow");

/**
 * What a watched call goes ahead past before the rules say, or after they
 * allow it, when that is what enforcement would have answered: a run limit
 * is asked first, then its contract, and a path lock only once the rules
 * allow the call.
 */
export function watchedPast(
  { action, decision, offContract }: Judged,
  options: LocalHookOptions,
): WatchedDenial | null {
  if (!options.watch || !action) return null;
  const past = options.watchedDenial;
  if (past?.reason === "limit") return past;
  if (offContract) return { reason: "contract", refusal: offContract };
  return past && wentAhead(decision?.outcome, options.unmatched) ? past : null;
}

/**
 * A judged call as enforcement would have refused it, past a limit, a
 * contract or a lock: what is reported, and what gives back the slots the
 * call took. One off its contract isn't described, as its input wasn't read.
 */
export function asEnforced(judged: Judged, options: LocalHookOptions): Judged {
  const past = watchedPast(judged, options);
  if (!past) return judged;
  const action = past.reason === "contract" ? null : judged.action;
  return refused(past.refusal, action, past.denial);
}

/** Most characters a watched call's name keeps. */
export const MAX_WATCHED_CALL = 300;

/** Most characters a reason a later nodrail added may have. */
const MAX_REASON = 64;

const called = {
  step: z.string().min(1).max(200).nullable(),
  agent: runName,
  at: z.iso.datetime({ offset: true }),
  /** `host:<the host's id for the call>`, as the action's. */
  key: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,31}:[\x21-\x7e]{1,200}$/)
    .optional(),
  tool: z.string().min(1).max(64),
  operation: z.string().min(1).max(128),
};

/**
 * The call's action is recorded as what happened (allowed, with its change
 * and reservations); this says what enforcement would have done: which
 * rule, gate, budget, guard, contract, limit or lock, and why. A `run.*`
 * type, so an older reader reads past it, and a record only: no decision
 * reads it. So it is read whatever a later nodrail added to it, an unknown
 * reason or field, and written strictly (`writtenRecord`).
 */
export const runWatchedEvent = z.object({
  type: z.literal("run.watched"),
  ...called,
  /** What enforcement would have said: `deny`, or `none` (no rule matched). */
  outcome: z.enum(["deny", "none"]),
  /**
   * The id, as declared, of the rule, gate, budget, guard, run limit or path
   * lock that would have denied it.
   */
  rule: z.string().min(1).max(128).nullable(),
  /** One of `watchedReasons`, or one a later nodrail added. */
  reason: z.string().min(1).max(MAX_REASON),
  /**
   * Which call it was, as far as a rule would match it (watched-call.ts).
   * Stays on this machine. Missing in older records, and when the tool and
   * operation say it all.
   */
  call: z.string().min(1).max(MAX_WATCHED_CALL).optional(),
});

/**
 * A call that went ahead while the control plane couldn't answer, after its
 * action, once the host's whole call was answered: the entries marked `unreachable: allow` it went past, none
 * when only its run's stop and pause went unconfirmed (within the grace).
 * A `run.*` type, so an older reader reads past it, and a record only, read
 * as `run.watched` is.
 */
export const runUnreachableEvent = z.object({
  type: z.literal("run.unreachable"),
  ...called,
  entries: z.array(z.string().min(1).max(128)).max(200),
});

const written = z.discriminatedUnion("type", [
  runWatchedEvent.extend({ reason: z.enum(watchedReasons) }).strict(),
  runUnreachableEvent.strict(),
  writtenWait,
]);
const RECORDS = new Set<string>(
  written.options.map((option) => option.shape.type.value),
);

/** One of these records as this version writes it: anything else throws. */
export const writtenRecord = (event: { type: string }) =>
  RECORDS.has(event.type) ? written.parse(event) : null;
