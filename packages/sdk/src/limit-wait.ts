// A run limit's bounded wait (`wait`, engine level 12): a call that finds a
// limit full may be held for its declared seconds while another call holds
// the slot, never for a person. The hook asks before the run lock, so a
// waiting call stalls no other event of its run; each try is a fresh
// admission under the lease store's lock, which is never held while waiting.
import { hookTurnWait } from "./hook-guard.ts";
import {
  limitPer,
  runLimitReason,
  type RunLimit,
} from "./coordination-rules.ts";
import { retryAfter, type CallDuration } from "./lease-durations.ts";
import { leaseExpiry, type FullLease } from "./lease-store.ts";
import { said } from "./limit-values.ts";
import type { LimitWait } from "./run-waited.ts";

/** A run named by a session id is never shown, as the control plane doesn't. */
const shown = (run: string) => (run.startsWith("session:") ? null : run);

/** How often a waiting call asks again. */
export const POLL_MS = 250;

/** Sleeps this thread: the hook decides a call synchronously. */
const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const denying = (full: readonly FullLease[]) =>
  full.filter(({ limit }) => limit.mode !== "warn");

/**
 * The seconds a refused call may wait: the least `wait` of the limits that
 * refuse it, none when one of them doesn't wait.
 */
export function waitFor(
  full: readonly FullLease[],
  limits: readonly RunLimit[],
) {
  const refusing = denying(full);
  if (!refusing.length) return 0;
  return Math.min(
    ...refusing.map(
      ({ limit }) => limits.find((each) => each.id === limit.id)?.wait ?? 0,
    ),
  );
}

/**
 * What the last admission may still wait for the store's lock past the
 * wait itself. The whole gate fits in at most MAX_WAIT_SECONDS plus this and
 * the half second recording the wait may take (record-wait.ts), well inside
 * the tightest host's hook limit with the run lock's wait
 * (coordination-rules.ts).
 */
export const WAIT_MARGIN_MS = 1000;

type Asking<T> = {
  /** A full admission, under each store's lock, waiting at most `lockWait` for it. */
  admit: (now: Date, lockWait?: number) => T;
  /** The limits full for the call as the stores stand, read without a lock. */
  peek: (now: Date) => FullLease[];
};

/**
 * Admits the call and, while a limit that waits is full, looks again
 * without a lock until every store looks free, then asks for a full
 * admission, until a slot is had or the wait is up. One budget from the
 * first admission: the last one waits for the lock only for what is left,
 * plus WAIT_MARGIN_MS. The admission that let it in, or the refusal as the
 * last look saw it, with when that was and the wait, if it waited.
 */
export function admitWaiting<T extends { full: FullLease[] }>(
  { admit, peek }: Asking<T>,
  limits: readonly RunLimit[],
  start: Date,
): { result: T; wait: LimitWait | null; at: Date } {
  const began = Date.now();
  const clock = () => new Date(start.getTime() + (Date.now() - began));
  let result = admit(start);
  const seconds = waitFor(result.full, limits);
  if (!seconds) return { result, wait: null, at: start };
  const held = new Set<string>();
  const ended = (outcome: LimitWait["outcome"]): LimitWait => ({
    limits: [...held],
    waited_ms: Date.now() - began,
    wait: seconds,
    outcome,
  });
  const deadline = began + hookTurnWait(seconds * 1000);
  let at = clock();
  let seen = result.full;
  while (Date.now() < deadline) {
    for (const { limit } of denying(seen)) held.add(limit.id);
    pause(Math.min(POLL_MS, deadline - Date.now()));
    at = clock();
    seen = looked(peek, at) ?? seen;
    if (denying(seen).length) continue;
    const lockWait = Math.max(0, deadline + WAIT_MARGIN_MS - Date.now());
    result = admit(at, lockWait);
    seen = result.full;
    if (!denying(seen).length) return { result, wait: ended("admitted"), at };
  }
  const refusing = denying(seen).map(({ limit }) => limit.id);
  return {
    result: { ...result, full: seen },
    wait: { ...ended("denied"), limits: refusing },
    at,
  };
}

/** A look without the lock; none when a store can't be read, so the admission says why. */
function looked(peek: Asking<unknown>["peek"], at: Date) {
  try {
    return peek(at);
  } catch {
    return [];
  }
}

/**
 * A limit its holders fill, said with the oldest of them, how long the call
 * waited, and when to retry, estimated from its recent calls (`took`).
 */
export function fullAnswer(
  { limit, active, holder }: FullLease,
  value: string,
  now: Date,
  {
    waited = null,
    took = [],
    ...of
  }: RunLimit & { waited?: number | null; took?: readonly CallDuration[] },
) {
  const seconds = (ms: number) => Math.max(0, ms / 1000);
  const per = limitPer(of);
  const expires = seconds(leaseExpiry(holder) - now.getTime());
  const retry = retryAfter(
    took.filter((call) => call.limit === limit.id).map(({ ms }) => ms / 1000),
    seconds(now.getTime() - Date.parse(holder.started_at)),
  );
  // A call's lease is never renewed, so its slot frees then at the latest.
  const lapses =
    retry !== null && holder.kind === "call" && expires < retry.seconds;
  return said(
    of,
    runLimitReason({
      ...of,
      max: limit.max,
      active,
      ...(per ? { value } : {}),
      ...(waited === null ? {} : { waited_seconds: waited }),
      ...(retry
        ? {
            retry_after: lapses
              ? { ...retry, seconds: Math.ceil(expires), lease: true }
              : retry,
          }
        : {}),
      holder: {
        run: shown(holder.run),
        session: holder.session.slice(0, 12),
        idle_seconds: seconds(now.getTime() - Date.parse(holder.seen_at)),
        expires_in_seconds: expires,
      },
    }),
    active,
  );
}
