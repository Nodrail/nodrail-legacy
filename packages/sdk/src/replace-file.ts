// Replacing a file that other hooks read at the same time.
import { renameSync } from "node:fs";

/** On Windows, what a step on a path another process has open fails with. */
export const openElsewhere = (error: unknown, platform = process.platform) =>
  platform === "win32" &&
  ["EPERM", "EACCES", "EBUSY"].includes(
    (error as NodeJS.ErrnoException).code ?? "",
  );

/** How long a step on an open file is tried: about what 40 tries once took. */
export const OPEN_MS = 600;
/**
 * How long it is tried without a pause: longer than one tick of Windows'
 * clock (15.6 ms). A pause there ends on a tick, and so do the pauses of
 * the other hooks, which then read the file: tries made only after a pause
 * can all meet those readers, though the file is closed almost all the time.
 */
const BURST_MS = 20;

/**
 * Runs `step`, which replaces or removes a file whole. On Windows that fails
 * while another hook has the file open to read it, for a moment: it is tried
 * again then, for `most` ms, and the last failure is thrown. `step`
 * checks first whatever must still hold, such as its lock, as time passes
 * between.
 */
export function retryWhileOpen(step: () => void, most = OPEN_MS) {
  const start = performance.now();
  let burst = start;
  for (;;) {
    try {
      return step();
    } catch (error) {
      const now = performance.now();
      if (now - start >= most || !openElsewhere(error)) throw error;
      if (now - burst < BURST_MS) continue;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      burst = performance.now();
    }
  }
}

/** Moves `temporary` over `file`, so a reader never sees half of it. */
export const replaceFile = (temporary: string, file: string) =>
  retryWhileOpen(() => renameSync(temporary, file));
