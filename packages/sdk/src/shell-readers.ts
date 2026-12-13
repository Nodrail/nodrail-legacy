// Programs that only read the files they are given, as a command line uses
// them: not one given an option that writes or runs something, nor a script,
// a function or an alias that takes one's name.
import { existsSync } from "node:fs";
import { basename, delimiter, join, resolve } from "node:path";
import { canonicalPath, isWithin } from "./paths.ts";
import type { Environment } from "./run-key.ts";

/** What each program may not be given: options that write a file or run code. */
const READERS = new Map<string, RegExp | null>([
  ..."[ basename cat cmp diff dirname du echo egrep fgrep grep head jq ls md5 printf readlink realpath sha256sum shasum stat tail test wc which"
    .split(" ")
    .map((name): [string, null] => [name, null]),
  ["file", /^(?:-\w*C|--compile)/],
  ["gh", /^(?:-\w*[ODo]|--(?:output|dir))/],
  ["git", /^(?:-O|-c$|--(?:ou|op|ext-d|exec-p|config-e))/],
  ["less", /^(?:-\w*[oOkK]|--(?:log|LOG|lesskey)|\+)/],
  ["more", /^\+/],
  ["rg", /^--(?:pre|hostname-bin)/],
  ["tree", /^(?:-\w*o|--o)/],
]);

const GIT =
  /^(?:add|blame|branch|commit|diff|grep|log|ls-files|show|status|tag)$/;
const GH = /^(?:api|gist|issue|label|pr|release|repo|run|search)$/;

/** What can give a program's name to something else, earlier in a line. */
const RENAMES =
  /(?:^|[\n;&|({}])\s*(?:alias|function|hash|enable|eval|source|\.)(?=\s)|(?:^|[\s;&|({}])PATH\+?=|[\w[-]\s*\(\s*\)/;

const renames = (line: string) =>
  RENAMES.test(line.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/gs, "''"));

const INSTALLED = /^\/(?:[^/]+\/)*s?bin\/[^/]+$/;

/** Where a line runs: the folder of one part, and those of the project. */
export type Seat = { folder: string; inside: string[]; env: Environment };

/**
 * Whether a word names the program itself: by name, found outside the
 * project, or where a system installs programs.
 */
function isItself(word: string, { folder, inside, env }: Seat) {
  const ours = (file: string) =>
    inside.some((each) => isWithin(canonicalPath(file), each));
  if (word.includes("/")) return INSTALLED.test(word) && !ours(word);
  for (const each of (env.PATH ?? "").split(delimiter)) {
    const file = join(resolve(folder, each), word);
    if (existsSync(file)) return !ours(file);
  }
  return true;
}

/**
 * Reads the program each command of a line runs, when its name can be
 * trusted; else null. The line and each name are checked once.
 */
export function trustedPrograms(line: string, seat: Seat) {
  const renamed = renames(line);
  const known = new Map<string, string | null>();
  return (words: string[]) => {
    const word = words[0] ?? "";
    if (renamed) return null;
    let program = known.get(word);
    if (program === undefined) {
      program = isItself(word, seat) ? basename(word) : null;
      known.set(word, program);
    }
    return program;
  };
}

/** Whether a program can't write a file it is given with these arguments. */
export function onlyReads(program: string | null, args: string[]) {
  const writes = program === null ? undefined : READERS.get(program);
  if (writes === undefined || args.some((word) => writes?.test(word)))
    return false;
  const verb = args.find((word) => !word.startsWith("-")) ?? "";
  if (program === "git") return GIT.test(verb);
  return program !== "gh" || GH.test(verb);
}
