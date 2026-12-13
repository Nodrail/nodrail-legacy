// What a shell command may write, as its words say: where a copy goes, what a
// redirection names, and every word of a program that isn't known to only
// read. Best effort, like every read of a shell line.
import { basename } from "node:path";
import { makesLink } from "./commands.ts";
import { shellCommands } from "./shell-lexer.ts";
import { pathColon } from "./shell-path.ts";
import { onlyReads } from "./shell-readers.ts";

/** What a copy may be told to write besides where it goes. */
const COPIES = new Map([
  ["cp", /^(?:-\w*[lt]|--(?:link|t))/],
  ["ditto", /^$/],
  ["install", /^(?:-\w*t|--t)/],
  [
    "rsync",
    /^(?:-\w*[eT]|--(?:link|log-f|write-b|only-w|backup-d|partial-d|rsh|temp))/,
  ],
]);

const programOf = (words: string[]) => basename(words[0] ?? "");
const pathSeparator = new RegExp(
  `${/[\s'"`(),;<>|&=]+/.source}|${pathColon}`,
  "i",
);

/** Whether a command only copies, its last word where to. */
function copiesTo(words: string[], program: string | null) {
  const more = COPIES.get(program ?? "");
  return (
    more !== undefined &&
    !makesLink(words) &&
    !words.slice(1).some((word) => more.test(word))
  );
}

/** The words a command may write: where a copy goes, else all of them. */
export function writable(words: string[], program: string | null) {
  const args = words.slice(1);
  if (onlyReads(program, args)) return [];
  if (copiesTo(words, program)) return args.slice(-1);
  // A script's text (`node -e "…"`) is read for the paths in it.
  return args.flatMap((word) => [word, ...word.split(pathSeparator)]);
}

/** Where a line's redirections go. */
export const redirected = (line: string) =>
  shellCommands(line).flatMap(({ redirects }) =>
    redirects.map((target) => target.replace(/['"]/g, "")),
  );

/** Programs whose every plain word is a file they write, move or remove. */
const FILE_WRITERS = new Set(
  "ln mv rm rmdir tee touch truncate unlink".split(" "),
);

/** The words that are surely files a command writes. */
export function writtenFiles(words: string[]) {
  const program = programOf(words);
  if (copiesTo(words, program)) return words.slice(1).slice(-1);
  if (program === "dd")
    return words.flatMap((word) =>
      word.startsWith("of=") ? [word.slice(3)] : [],
    );
  if (program === "tar" || program === "unzip") {
    const at = words.findIndex((word) => /^-(?:C|d)$/.test(word));
    return at < 0 ? [] : words.slice(at + 1, at + 2);
  }
  return FILE_WRITERS.has(program)
    ? words.slice(1).filter((word) => !word.startsWith("-"))
    : [];
}
