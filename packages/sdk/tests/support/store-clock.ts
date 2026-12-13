// A clock for code that tries a step again while a file is open
// (src/replace-file.ts). Only that code moves it, so how often a step is
// tried doesn't depend on how busy the machine is.
import { onTestFinished, vi } from "vitest";

/**
 * Until the test ends, the clock moves 1 ms each time it is looked at, and by
 * what is paused: `pause` says until when. `now` is its time, which a test
 * can set.
 */
export function storeClock(pause = (now: number, ms: number) => now + ms): {
  now: number;
} {
  const clock = { now: 0 };
  const looked = vi
    .spyOn(performance, "now")
    .mockImplementation(() => ++clock.now);
  const paused = vi
    .spyOn(Atomics, "wait")
    .mockImplementation((_array, _index, _value, ms) => {
      clock.now = pause(clock.now, Number(ms));
      return "timed-out";
    });
  onTestFinished(() => {
    looked.mockRestore();
    paused.mockRestore();
  });
  return clock;
}
