// Where the part of a command a gate covers can run, when a literal
// `cd <folder>` comes before it: the key is read there. Only a folder of the
// same repository, written out, is followed. One that a variable, `~`, `-`,
// a wildcard or CDPATH decides isn't known before the command runs.
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { nameAt } from "./shell-moves.ts";
import { gitPlace, type Environment } from "./run-key.ts";

/**
 * The `cd`s that open a line, each done before the next command starts and
 * nowhere but here: what follows runs in that folder, so long as it exists.
 */
const OPENING =
  /^\s*cd[ \t]+(?:--[ \t]+)?(?:"[^"$`\\]*"|'[^']*'|[^\s"'$`\\;&|<>(){}*?[\]~!#]+)[ \t]*(?:&&|;|\n)/;

function openingMoves(line: string) {
  let rest = line;
  let count = 0;
  for (
    let found = OPENING.exec(rest);
    found;
    found = OPENING.exec(rest), count++
  )
    rest = rest.slice(found[0].length);
  return count;
}

/** A folder, as written, that is this one. */
export const sameFolder = (folder: string | undefined, here: string) =>
  folder !== undefined &&
  (isAbsolute(folder) || folder.startsWith(".")) &&
  resolve(here, folder) === resolve(here);

/** The name of a command that changes folder, or null. */
function moverOf(words: readonly string[]) {
  const name = words[nameAt([...words])] ?? "";
  return /^(?:cd|pushd|popd)$/.test(name) ? name : null;
}

/** The folder a move's words name, as written, or null. */
function writtenFolder(words: readonly string[], name: string) {
  const args = words.slice(words.indexOf(name) + 1);
  if (args[0] === "--") args.shift();
  const [folder] = args;
  return args.length === 1 &&
    folder &&
    !/^-|[$`\\*?[\]{}~!<>|&;()]/.test(folder)
    ? folder
    : null;
}

/** The repository a folder is in, by the git folder its worktrees share, or null. */
function repositoryOf(folder: string) {
  try {
    // Git prints it from where the folder really is.
    const place = gitPlace(folder);
    return place && realpathSync(resolve(realpathSync(folder), place.common));
  } catch {
    return null;
  }
}

/** Where `cd <to>` goes from a folder, if it is in the same repository; else null. */
function reached(from: string, to: string) {
  const folder = resolve(from, to);
  try {
    // With a link on the way, `..` can mean two folders.
    if (realpathSync(folder) !== realpathSync(resolve(realpathSync(from), to)))
      return null;
  } catch {
    return null;
  }
  const repository = repositoryOf(from);
  return repository && repositoryOf(folder) === repository ? folder : null;
}

export type Folders = {
  /** Every folder the covered part can run in: the key is read in each. */
  folders: string[];
  /** A command before it that goes somewhere unknown. */
  unknown: string[] | null;
};

/**
 * The folders the last covered command of a line can run in. A `cd` that
 * opens the line decides it; one anywhere else may not hold by then
 * (`cd x || …`, a pipe, a subshell), so the folders before it stay too.
 */
export function foldersOf(
  line: { command: string; before: readonly string[][]; looped: boolean },
  cwd: string,
  env: Environment,
): Folders {
  const { command, before, looped } = line;
  const opening = openingMoves(command);
  const searched = !!env.CDPATH || /\bCDPATH\b/.test(command);
  let folders = [cwd];
  for (const [index, words] of before.entries()) {
    const name = moverOf(words);
    if (!name) continue;
    const to = writtenFolder(words, name);
    if (to && name !== "popd" && folders.every((here) => sameFolder(to, here)))
      continue;
    const found = searched && to && !/^(?:\.\.?(?:\/|$)|\/)/.test(to);
    const next =
      to && name === "cd" && !looped && !found
        ? folders.map((from) => reached(from, to))
        : [null];
    if (!next.every((folder) => folder !== null))
      return { folders, unknown: words };
    folders = [...new Set(index < opening ? next : [...folders, ...next])];
  }
  return { folders, unknown: null };
}
