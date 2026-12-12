// `wait` on a run limit the control plane counts (engine level 13): a call
// it refuses for a full limit asks again until it is let in or the limit's
// seconds are up. Each time is a whole access check, a transaction of its
// own that takes a place or takes nothing, so between two of them the call
// holds nothing, here or there, and a hook killed then leaves nothing. There
// is no queue: whichever call asks first once a slot is free has it.
import { setTimeout as sleep } from "node:timers/promises";
import type { RunLimit } from "./coordination-rules.ts";
import { hookTimeLeft } from "./hook-guard.ts";
import { WAIT_MARGIN_MS } from "./limit-wait.ts";
import type { LimitWait } from "./run-waited.ts";

/**
 * The pause between two tries: at least this, plus up to POLL_SPREAD_MS at
 * random, so calls refused together don't come back together. A wait of
 * 10 s, the longest, is at most 10 more tries.
 */
export const POLL_AT_LEAST_MS = 1_000;
const POLL_SPREAD_MS = 1_000;
/** How far before its end a wait's last try may come, at random too. */
const LAST_SPREAD_MS = 500;

/**
 * What a wait leaves of the hook's time (HOOK_DEADLINE_MS): its last
 * answer (WAIT_MARGIN_MS), recording it, the requests of a call let in and
 * giving its place back. A hook whose earlier requests were slow waits
 * less than its limit says.
 */
export const KEPT_AFTER_WAIT_MS = 4_500;

/** One access check, as far as waiting goes. */
export type Tried = {
  /** The full limit the control plane refused the call for. */
  full?: string;
  /** No decision: another admission was in the way, or the wait's end cut it short. */
  undecided?: "busy" | "cut";
  /** The control plane didn't answer. */
  unanswered?: true;
  /** It let the call in. */
  admitted?: true;
};

const secondsOf = ({ full }: Tried, limits: readonly RunLimit[]) =>
  limits.find(({ id }) => id === full)?.wait ?? 0;

/** How long until the next try, and whether it is the last. */
function pauseFor(left: number) {
  if (left > POLL_AT_LEAST_MS + POLL_SPREAD_MS)
    return {
      ms: POLL_AT_LEAST_MS + Math.random() * POLL_SPREAD_MS,
      last: false,
    };
  return {
    ms: left - Math.random() * Math.min(LAST_SPREAD_MS, left / 2),
    last: true,
  };
}

function outcomeOf({ admitted, unanswered }: Tried): LimitWait["outcome"] {
  if (admitted) return "admitted";
  return unanswered ? "unanswered" : "denied";
}

/**
 * Asks, and while a limit that waits is full, asks again: within the least
 * `wait` of the limits that refused it, from its first try on, and within
 * the hook's own time. `ask` is told how long its answer may take. The last
 * answer that decided the call, its wait, if it waited, and whether a later
 * look was cut short: the control plane may have let that one in.
 */
export async function askWaiting<T extends Tried>(
  ask: (timeoutMs?: number) => Promise<T>,
  limits: readonly RunLimit[],
): Promise<{ tried: T; wait: LimitWait | null; cut: boolean }> {
  const began = performance.now();
  const ends = began + hookTimeLeft() - KEPT_AFTER_WAIT_MS;
  let tried = await ask();
  let wait = secondsOf(tried, limits);
  const held = new Set<string>();
  const until = () => Math.min(began + wait * 1000, ends);
  const ended = (): LimitWait => ({
    limits: tried.full ? [tried.full] : [...held],
    waited_ms: Math.round(performance.now() - began),
    wait,
    outcome: outcomeOf(tried),
  });
  let last = !wait;
  let cut = false;
  while (!last && until() > performance.now()) {
    held.add(tried.full!);
    const pause = pauseFor(until() - performance.now());
    ({ last } = pause);
    await sleep(pause.ms);
    // Whole milliseconds: a request's time limit takes no fraction.
    const within = until() + WAIT_MARGIN_MS - performance.now();
    const next = await ask(Math.max(1, Math.floor(within)));
    cut ||= next.undecided === "cut";
    if (next.undecided) continue;
    tried = next;
    const seconds = secondsOf(tried, limits);
    if (!seconds) return { tried, wait: ended(), cut };
    wait = Math.min(wait, seconds);
  }
  return { tried, wait: held.size ? ended() : null, cut };
}
