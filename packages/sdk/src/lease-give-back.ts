// What the host says has ended gives its run limit leases back, in every
// store they are kept in: a call's or a dispatch's outcome, a turn, a
// subagent's stop, a session's end. Never blocks: what isn't given back now
// still runs out on its own.
import { callEnd, countsCallsHere, subagentEnd } from "./call-limits.ts";
import { countedLocally, limitPer } from "./coordination-rules.ts";
import { nonEmptyText } from "./text.ts";
import { dispatchEnd, turnEnd } from "./host-dispatch.ts";
import type { KeyLimitOf } from "./lease-carry.ts";
import type { LeaseRelease } from "./lease-store.ts";
import { countsOnMachine, leaseStores, releaseAcross } from "./lease-stores.ts";
import { runLimitsOf, type PolicyDocument } from "./policies.ts";
import type { Environment } from "./run-key.ts";

/** The limits counted here per key: whose an earlier nodrail's key leases are. */
export const keyLimitsOf = (document: PolicyDocument): KeyLimitOf[] =>
  runLimitsOf(document).flatMap((limit) => {
    const key = countedLocally(limit) ? limitPer(limit)?.key : undefined;
    return key === undefined ? [] : [{ id: limit.id, key }];
  });

/** Whether this machine's store is asked: a limit here counts across it. */
export const onMachine = (document: PolicyDocument) =>
  countsOnMachine(runLimitsOf(document).filter(countedLocally));

/**
 * Whether a turn's end says its calls are over. Not on Codex: a command that
 * outlives its call's wait runs on past the turn, and past the stop of the
 * subagent that ran it, with no outcome said. There a counted call's place
 * ends with its own outcome or its time limit.
 */
export const turnEndsCalls = (host: string | undefined) => host !== "codex";

/**
 * Gives back what the host says has ended: a dispatch at its outcome, a
 * session's dispatches as its turn ends, and all it holds as it ends.
 * Never blocks: what isn't given back now still runs out on its own.
 */
export function giveBack(
  event: Record<string, unknown>,
  env: Environment,
  keyLimits?: readonly KeyLimitOf[],
  {
    calls = false,
    machine = false,
    host,
  }: { calls?: boolean; machine?: boolean | "existing"; host?: string } = {},
) {
  // Any call's outcome ends its place, when a limit here counts calls.
  const ended = dispatchEnd(event) ?? (calls ? callEnd(event) : null);
  const turn = turnEnd(event);
  const subagent = turnEndsCalls(host) ? subagentEnd(event) : null;
  if (!ended && !turn && !subagent) return null;
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const release: LeaseRelease = ended
    ? { session: ended.session, call: ended.call }
    : turn
      ? event.hook_event_name === "SessionEnd"
        ? { session: turn }
        : { session: turn, dispatches: true, keepCalls: !turnEndsCalls(host) }
      : subagent!;
  try {
    releaseAcross(leaseStores(cwd, env, machine), release, keyLimits);
    return null;
  } catch (error) {
    return `Nodrail: a run limit lease couldn't be given back (${(error as Error).message}); it stays counted until it runs out.\n`;
  }
}

/**
 * A subagent's stop gives back what its calls hold; what can't be given
 * back is said. Asked before its step is recorded, as a step can't always be.
 */
export function releaseSubagentCalls(
  event: Record<string, unknown> | null,
  env: Environment,
  host?: string,
) {
  // No policy here: any store this repository has on the machine.
  return event && subagentEnd(event)
    ? giveBack(event, env, undefined, { machine: "existing", host })
    : null;
}

/** A dispatch's outcome gives its lease back; what can't be given back is said. */
export function releaseDispatchOutcome(
  event: Record<string, unknown>,
  place: { env: Environment; document?: PolicyDocument },
) {
  // Without the policy, any call's outcome is looked for in any store.
  const calls = !place.document || countsCallsHere(place.document);
  return dispatchEnd(event) || (calls && callEnd(event))
    ? giveBack(
        event,
        place.env,
        place.document && keyLimitsOf(place.document),
        {
          calls,
          machine: place.document ? onMachine(place.document) : "existing",
        },
      )
    : null;
}
