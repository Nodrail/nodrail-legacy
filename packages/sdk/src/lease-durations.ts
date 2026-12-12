// How long the calls under a run limit took, kept beside the leases they
// held (`durations.json`): what a refusal's retry-after is estimated from,
// and what says whether a limit's `wait` is long enough. Nothing is decided
// on it: without it, or with one someone changed, the same calls are denied
// and only the estimate differs. It names the limit, never the call.
import { join } from "node:path";
import { z } from "zod";
import { readSmall } from "./read-small.ts";
import { writeWhole } from "./write-whole.ts";

/** How many of a limit's last calls are kept, and for how long. */
const KEPT = 20;
const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
/** Most calls kept in all, the last ones, so a read stays small. */
const MAX_KEPT = 500;
/** More than MAX_KEPT calls ever take: a larger file isn't this one's. */
const MAX_BYTES = 200_000;

/** Fewer calls than this say too little to estimate from. */
const ENOUGH = 3;

const shape = z.object({
  calls: z.array(
    z.object({
      limit: z.string().min(1).max(63),
      /** How long the call held its slot: from its start to its outcome. */
      ms: z.number().nonnegative().max(KEPT_MS),
      /** When it ended. */
      at: z.iso.datetime(),
    }),
  ),
});
export type CallDuration = z.infer<typeof shape>["calls"][number];

const fileIn = (directory: string) => join(directory, "durations.json");

/** The recent calls of every limit a store counts, oldest first; none when they can't be read. */
export function callDurations(directory: string, now: Date): CallDuration[] {
  try {
    const text = readSmall(fileIn(directory), MAX_BYTES);
    if (text === null) return [];
    return shape
      .parse(JSON.parse(text))
      .calls.filter(
        ({ at }) => Math.abs(now.getTime() - Date.parse(at)) < KEPT_MS,
      );
  } catch {
    // None yet, or not a file nodrail wrote: the estimate does without it.
    return [];
  }
}

/**
 * Adds the calls that just ended. Call it holding the store's lock. Best
 * effort: one that can't be kept only leaves later estimates less to go by,
 * and never keeps a slot from being given back.
 */
export function keepDurations(
  directory: string,
  ended: readonly { limit: string; started_at: string }[],
  now: Date,
) {
  const at = now.toISOString();
  const took = ended.flatMap(({ limit, started_at }) => {
    const ms = now.getTime() - Date.parse(started_at);
    // Out of range: the clock moved meanwhile.
    return ms >= 0 && ms <= KEPT_MS ? [{ limit, ms, at }] : [];
  });
  if (!took.length) return;
  const counted = new Map<string, number>();
  const calls = [...callDurations(directory, now), ...took]
    .reverse()
    .filter(({ limit }) => {
      const seen = (counted.get(limit) ?? 0) + 1;
      counted.set(limit, seen);
      return seen <= KEPT;
    })
    .slice(0, MAX_KEPT)
    .reverse();
  try {
    writeWhole(fileIn(directory), JSON.stringify({ calls }));
  } catch {
    // Not kept: later estimates have one call less to go by.
  }
}

/** The middle of some numbers, or null of none. */
export function median(numbers: readonly number[]) {
  const sorted = [...numbers].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return sorted.length
    ? (sorted[Math.ceil(middle) - 1]! + sorted[Math.floor(middle)]!) / 2
    : null;
}

/**
 * When a slot probably frees, in seconds: the median of the recent calls
 * that ran longer than its holder has, less what it has already run. An
 * estimate, from how many calls; null when too few ran that long, as the
 * others say nothing of it.
 */
export function retryAfter(seconds: readonly number[], held: number) {
  const longer = seconds.filter((each) => each > held);
  return longer.length < ENOUGH
    ? null
    : { seconds: Math.ceil(median(longer)! - held), calls: longer.length };
}
