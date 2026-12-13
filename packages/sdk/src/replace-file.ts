// Reading and replacing a file that other hooks have open at the same time.
import { readFileSync, renameSync, statSync } from "node:fs";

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
 * Runs `step`, which reads a file, or replaces or removes it whole. On
 * Windows that can fail for a moment while another program has the file open:
 * it is tried again then, for `most` ms, and the last failure is thrown. `step`
 * checks first whatever must still hold, such as its lock, as time passes
 * between.
 */
export function retryWhileOpen<T>(step: () => T, most = OPEN_MS): T {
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

/**
 * The file's text, or null when there is none, nor can be, as its folder is a
 * file (Windows says the same of both). Any other failure is thrown:
 * a file that can't be read isn't empty, and rewriting it as if it were
 * would lose what it holds.
 */
export function readIfThere(
  file: string,
  most = OPEN_MS,
  read: (file: string) => string = (path) => readFileSync(path, "utf8"),
): string | null {
  try {
    return retryWhileOpen(() => read(file), most);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

/** Which file is in place: none, or its inode, last change and size. */
export const identity = (file: string) => {
  const state = statSync(file, { throwIfNoEntry: false });
  return state ? `${state.ino}:${state.mtimeMs}:${state.size}` : "none";
};
