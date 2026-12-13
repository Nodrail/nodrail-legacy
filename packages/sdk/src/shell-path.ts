// Where a path a shell line names leads. On Windows the agent's shell is
// Git Bash: `C:/x` and a quoted `'C:\x'` are drive paths, `/c/x` is drive C,
// and any other path from `/` (`/tmp`, `/usr`) is in Git's own mounts, which
// the hook can't know. Elsewhere it is the path as the platform reads it.
import native, { win32 } from "node:path";

/** A platform's paths: `node:path` itself, or `win32` or `posix` from it. */
export type PlatformPath = typeof native;

/** A path delimiter that does not turn an HTTP URL into a UNC path. */
export const pathColon = /(?<!\bhttps?):|:(?!\/\/)/.source;

/** Git Bash's spelling of a drive: `/c/Users` is `C:\Users`. */
const DRIVE = /^\/([a-z])(?=$|\/)/i;

/** A path from the root of no drive: `/tmp`, `\x`, but not `//server/share`. */
const ROOTED = /^[\\/](?![\\/])/;

/**
 * The full path a shell word names, read from `from`, or null on Windows
 * for a path from `/` whose drive and folder Git Bash's mounts decide.
 */
export function shellPath(
  word: string,
  from: string,
  flavor: PlatformPath = native,
): string | null {
  if (flavor !== win32) return flavor.resolve(from, word);
  const drive = DRIVE.exec(word);
  if (drive)
    return win32.resolve(
      `${drive[1]!.toUpperCase()}:\\`,
      `.${word.slice(drive[0].length)}`,
    );
  return ROOTED.test(word) ? null : win32.resolve(from, word);
}

/** Whether a word names the same place whatever folder it is read from. */
export const fromRoot = (word: string, flavor: PlatformPath = native) =>
  flavor.isAbsolute(word) || (flavor === win32 && DRIVE.test(word));
