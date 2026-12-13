// How a piece of work grows with its input, measured so that a slow or busy
// machine doesn't change the answer: two sizes in the same run, each at its
// quickest of several tries. One run against a fixed time would say more
// about the machine than about the code.
import { expect } from "vitest";

/** How much larger the large input is than the small one. */
const FACTOR = 4;
/**
 * The most the quickest large run may take, as a multiple of the quickest
 * small one, for work that should be linear: halfway, on a log scale,
 * between linear (4) and quadratic (16).
 */
const LIMIT = 8;
/** A sample runs its input until it takes about this long, in ms. */
const SAMPLE_MS = 2;
const MAX_REPEATS = 500;
/** Pauses that hit one try in three leave one of these untouched. */
const TRIES = 40;
/** Five tries are always made; more only while they take no longer than this. */
const ENOUGH_MS = 5_000;

type Work<T> = {
  /**
   * The size to judge: what the code is given at most, or well past where
   * slow code would show. It is compared with a quarter of it.
   */
  size: number;
  /**
   * An input of `size`, made outside the clock. `turn` is another number
   * each time, for code that remembers the last input it was given.
   */
  input: (size: number, turn: number) => T;
  run: (input: T) => unknown;
  /** The most the large input may take, as a multiple of the small one. */
  limit?: number;
};

/**
 * Text as one piece. V8 joins what `repeat` or a template made only when it is
 * first read, which would be timed as the work's own, and takes it far longer
 * for a large one than its size says.
 */
const whole = <T>(input: T) =>
  typeof input === "string" ? (Buffer.from(input).toString() as T) : input;

/** How many times longer the large input takes than the small one. */
export function growth<T>({ size, input, run, limit = LIMIT }: Work<T>) {
  let turn = 0;
  const timed = (of: number, repeats: number) => {
    const inputs = Array.from({ length: repeats }, () =>
      whole(input(of, ++turn)),
    );
    const started = performance.now();
    for (const each of inputs) run(each);
    return performance.now() - started;
  };
  const small = Math.max(1, Math.floor(size / FACTOR));
  // The small input is run FACTOR times as often, so linear work takes both
  // samples equally long: a longer one would be interrupted more often.
  let repeats = 1;
  while (repeats < MAX_REPEATS && timed(small, repeats * FACTOR) < SAMPLE_MS)
    repeats *= 2;
  let quickest = { small: Infinity, large: Infinity };
  const ratio = () => (FACTOR * quickest.large) / quickest.small;
  const began = performance.now();
  for (let tries = 1; tries <= TRIES; tries += 1) {
    quickest = {
      small: Math.min(quickest.small, timed(small, repeats * FACTOR)),
      large: Math.min(quickest.large, timed(size, repeats)),
    };
    // Enough to tell: more tries only bring both closer to their quickest.
    const enough = performance.now() - began > ENOUGH_MS;
    if (tries >= 5 && (enough || ratio() < limit)) break;
  }
  // Too quick to measure, however often: 500 runs of the large input take
  // less than a sample. Slow code at that size would take far longer.
  if (repeats >= MAX_REPEATS && quickest.large < SAMPLE_MS) return 1;
  return ratio();
}

/**
 * Expects the work to take time in proportion to its input at most, or to
 * stay under the `limit` it gives.
 */
export const expectGrowth = <T>(work: Work<T>) =>
  expect(growth(work), "times longer for 4 times the input").toBeLessThan(
    work.limit ?? LIMIT,
  );
