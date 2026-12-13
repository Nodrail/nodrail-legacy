// Reads a shell line for the words it writes, from each folder the line could
// be in when they run: shared by the guards no rule lifts.
import { basename } from "node:path";
import { plainCommand, programWords } from "./commands.ts";
import { canonicalPath, pathReader, type PathReader } from "./paths.ts";
import {
  expandWildcard,
  GLOB,
  wildcardParts,
  wordPath,
} from "./rules-guard.ts";
import type { Environment } from "./run-key.ts";
import { shellDirectories } from "./shell-directories.ts";
import { shellCommands } from "./shell-lexer.ts";
import { trustedPrograms } from "./shell-readers.ts";
import { spelledLines, type Folders } from "./shell-spelling.ts";

/** The paths a word names from a folder: a wildcard's, on disk now. */
function pathsOf(word: string, cwd: string, real: PathReader) {
  if (!GLOB.test(word)) return [wordPath(word, cwd, real)];
  const parts = wildcardParts(word, cwd);
  return parts
    ? (expandWildcard(parts.folder, parts.rest, real.look) ?? []).map(real)
    : [];
}

/** A command as a line runs it, and its program when its name can be trusted. */
type Run = { words: string[]; program: string | null };

/** The line read from each folder: what it redirects to, and its commands. */
function readFrom(
  line: string,
  cwd: string,
  { env, real }: { env: Environment; real: PathReader },
) {
  const inside = [cwd, env.CLAUDE_PROJECT_DIR]
    .filter((each) => each !== undefined)
    .map(canonicalPath);
  const read = shellCommands(line);
  const redirects = read.flatMap((each) =>
    each.redirects.map((target) => target.replace(/['"]/g, "")),
  );
  // With and without what a redirection takes: `cp a b 2>/dev/null` writes b.
  const commands = [
    ...programWords(line),
    ...read.flatMap(({ words }) => programWords(words.join(" "))),
  ];
  return shellDirectories(line, cwd).folders.map((folder) => {
    // Most words of a long line are text, and many are there again.
    const named = new Map<string, string[]>();
    const programOf = trustedPrograms(line, { folder, inside, env });
    return {
      folder,
      redirects,
      runs: commands.map((words): Run => ({
        words,
        program: programOf(words),
      })),
      /** Whether a word names a path the test takes. */
      names(word: string, takes: (path: string) => boolean) {
        if (word === "") return false;
        let paths = named.get(word);
        if (!paths) named.set(word, (paths = pathsOf(word, folder, real)));
        return paths.some(takes);
      },
    };
  });
}

/** A line in one spelling, read once for every guard that asks. */
export type Line = { line: string; read: () => ReturnType<typeof readFrom> };

/**
 * A command as written and as the shell could also take it. Looking up more
 * than a call may throws (TooManyPaths).
 */
export function linesOf(
  command: string,
  cwd: string,
  { env, folders }: { env: Environment; folders: Folders },
): Line[] {
  const real = pathReader();
  return [...new Set([command, ...spelledLines(command, folders)])].map(
    (line) => {
      let places: ReturnType<typeof readFrom> | undefined;
      return {
        line,
        read: () => (places ??= readFrom(line, cwd, { env, real })),
      };
    },
  );
}

/** The name a command is run by, wrappers such as `env` taken off. */
export const ranAs = (words: string[]) =>
  basename(plainCommand(words)[0] ?? "");
