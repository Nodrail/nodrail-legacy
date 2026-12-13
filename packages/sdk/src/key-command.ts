// What a gate that reads a key from the branch asks of the command it
// covers. The branch is read before the command runs, in the folder it runs
// in (key-folders.ts), so the command has to run there and on that branch:
// one that changes the branch first, goes to a folder that isn't known, or
// sends git elsewhere, is refused and told to run them apart. A word that names another value is refused too, as a guard
// against accidents: a script, a variable or an alias can still say anything.
import { commandWords } from "./commands.ts";
import { foldersOf, sameFolder, type Folders } from "./key-folders.ts";
import {
  extractKey,
  sourceKind,
  type ExtractedKey,
  type KeyDeclaration,
} from "./keys.ts";
import type { Environment } from "./run-key.ts";
import { shellCommands, unquote } from "./shell-lexer.ts";

/** The parts of a chain, and those the gate covers: null is the whole call. */
export type CoveredParts = { parts: readonly string[]; covered: number[] };

const programOf = (word: string | undefined) =>
  (word ?? "")
    .split(/[\\/]/)
    .pop()!
    .replace(/\.exe$/i, "");
const SHELLS = /^(?:ba|z|da|k|fi)?sh$/;

/** A here-document's body is text, unless a shell reads it. */
function withoutHeredocs(line: string) {
  const kept: string[] = [];
  let end: string | null = null;
  for (const text of line.split("\n")) {
    if (end !== null) {
      if (text.trim() === end) end = null;
      continue;
    }
    kept.push(text);
    const opened = /<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1/.exec(text);
    const shell = text
      .split(/[\s;&|()]+/)
      .some((w) => SHELLS.test(programOf(w)));
    if (opened && !shell) end = opened[2]!;
  }
  return kept.join("\n");
}

/** Every command of a line in order, those a shell or `$(…)` on it runs included. */
function lineCommands(line: string, depth = 0): string[][] {
  return shellCommands(withoutHeredocs(line)).flatMap(({ words }) => {
    const plain = words.map(unquote);
    if (depth >= 3) return [plain];
    const shell = plain.some((w) => SHELLS.test(programOf(w)) || w === "eval");
    const inner = words.flatMap((word, index) => {
      if (shell && /\s/.test(plain[index]!))
        return lineCommands(plain[index]!, depth + 1);
      const run = /\$\(([\s\S]*)\)|`([^`]*)`/.exec(word);
      return run ? lineCommands(run[1] ?? run[2]!, depth + 1) : [];
    });
    return [...inner, plain];
  });
}

/** Git's options before its subcommand that take the next word. */
const GIT_VALUED = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--config-env",
]);
/** `git rebase`'s options that take the next word. */
const REBASE_VALUED =
  /^(?:--onto|-s|--strategy|-X|--strategy-option|-x|--exec|--empty|--whitespace)$/;
const ELSEWHERE =
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|CONFIG\w*)=/;

/** The git command among these words: its own options, subcommand and the rest. */
function gitCommand(words: readonly string[]) {
  const at = words.findIndex((word) => programOf(word) === "git");
  if (at < 0) return null;
  let sub = at + 1;
  while (words[sub]?.startsWith("-"))
    sub += GIT_VALUED.has(words[sub]!) ? 2 : 1;
  return {
    before: words.slice(0, at),
    options: words.slice(at + 1, sub),
    sub: words[sub] ?? "",
    args: words.slice(sub + 1),
  };
}

const positionals = (args: readonly string[], valued: RegExp) =>
  args.filter(
    (word, at) => !word.startsWith("-") && !valued.test(args[at - 1] ?? ""),
  );

/** Whether `git <sub> <args>` can leave another branch checked out. */
function gitMoves(sub: string, args: readonly string[]) {
  switch (sub) {
    case "switch":
    case "sw":
    case "co":
      return true;
    case "checkout": {
      // `git checkout [<commit>] -- <path>` restores files.
      const paths = args.indexOf("--");
      if (paths >= 0 && paths < args.length - 1) return false;
      const named = args.filter((word) => word !== "--");
      return (
        named.length > 0 && !named.some((word) => /^\.{1,2}(?:\/|$)/.test(word))
      );
    }
    case "branch":
      return args.some((word) => /^(?:-[mM]|--move)$/.test(word));
    case "symbolic-ref":
      return positionals(args, /^-m$/).length > 1;
    case "rebase":
      return positionals(args, REBASE_VALUED).length > 1;
    case "stash":
      return args[0] === "branch";
    case "bisect":
      return true;
    default:
      return false;
  }
}

/** Forge commands that check a branch out. */
const FORGE =
  /^(?:gh (?:pr checkout|co)|glab mr checkout|gh issue develop .*(?:-c|--checkout))\b/;

/** Whether the command can leave another branch checked out for those after it. */
function changesBranch(words: readonly string[]) {
  const git = gitCommand(words);
  if (git && gitMoves(git.sub, git.args)) return true;
  const forge = words.findIndex((w) => /^(?:gh|glab)$/.test(programOf(w)));
  return forge >= 0 && FORGE.test(words.slice(forge).join(" "));
}

/** The word that sends this command's git to another repository or folder, or null. */
function pointsElsewhere(words: readonly string[], folders: string[]) {
  const git = gitCommand(words);
  if (!git) return null;
  const moved = git.before.find((word) => /^(?:-C|-D|--chdir)/.test(word));
  if (moved) return moved;
  for (const [at, word] of git.options.entries()) {
    const to = git.options[at + 1];
    if (word === "-C" && !folders.every((here) => sameFolder(to, here)))
      return word;
    if (/^--(?:git-dir|work-tree)(?:=|$)/.test(word)) return word;
  }
  return null;
}

/** The value a word gives through the key's `branch:` expressions, when it isn't the run's. */
function otherValue(
  word: string,
  { declaration, pinned }: Pick<Read, "declaration" | "pinned">,
  current: string | null,
) {
  if (/\s/.test(word)) return null;
  // `HEAD:feat/ENG-2`, `--head=feat/ENG-2`, `+refs/heads/ENG-2`.
  const named = word
    .split(/[:=]/)
    .map((piece) => piece.replace(/^\+?(?:refs\/heads\/)?/, ""));
  // The branch checked out may be named, whatever source gives the value.
  const others = named.filter((branch) => branch !== current);
  for (const branch of others.length < named.length
    ? others
    : [word.replace(/^\+?(?:refs\/heads\/)?/, ""), ...named]) {
    const found = extractKey(
      declaration,
      { branch: () => branch },
      { only: ["branch"] },
    );
    if (found && found.value !== pinned.value) return found.value;
  }
  return null;
}

type Read = { name: string; declaration: KeyDeclaration; pinned: ExtractedKey };
type Call = { command: string; covered: CoveredParts | null };

/** The call's commands in order, and which of them the gate covers. */
function commandsOf({ command, covered }: Call) {
  const commands = covered
    ? covered.parts.map((part) => commandWords(part) ?? part.split(" "))
    : lineCommands(command);
  const gated = covered?.covered ?? commands.map((_words, index) => index);
  return { commands, gated };
}

/** A call's commands as a gate on a key reads them, and where they can run. */
export type CommandRead = Folders & {
  commands: string[][];
  gated: number[];
  last: number;
  looped: boolean;
};

/** The command's parts, which of them count, and the folders they can run in. */
export function readCommand(
  call: Call,
  { cwd, env }: { cwd: string; env: Environment },
): CommandRead {
  const { commands, gated } = commandsOf(call);
  const last = Math.max(-1, ...gated);
  // What ends a loop's body comes before the next round's start.
  const looped = commands.some(([first]) =>
    /^(?:for|while|until)$/.test(first ?? ""),
  );
  const before = looped ? commands : commands.slice(0, Math.max(last, 0));
  const { command } = call;
  return {
    ...foldersOf({ command, before, looped }, cwd, env),
    commands,
    gated,
    last,
    looped,
  };
}

/** Why the covered part wouldn't run where the key is read, or null. */
function runsElsewhere(read: CommandRead, name: string) {
  const { commands, gated, last, looped, folders, unknown } = read;
  const apart = "in a call of its own, and this command in another";
  for (const [index, words] of commands.entries()) {
    const branch = (index < last || looped) && changesBranch(words);
    if (branch || words === unknown)
      return `this command changes ${branch ? "branch" : "folder"} before the part the gate covers, and the run's ${name} is read before it runs: run \`${words.join(" ").slice(0, 80)}\` ${apart}`;
    if (index > last) continue;
    const points =
      words.find((word) => ELSEWHERE.test(word)) ??
      (gated.includes(index) ? pointsElsewhere(words, folders) : null);
    if (points)
      return `this command points git at another folder or repository (${points.slice(0, 80)}), and the run's ${name} is read in this one: go to that folder ${apart}`;
  }
  return null;
}

/** Why a word of the covered part names another value than the run's, or null. */
function namesOther(
  { commands, gated, last }: CommandRead,
  { name, declaration, pinned }: Read,
  current: string | null,
) {
  // A variable a covered command is given may hold a word of an earlier one.
  const spread = gated.some((index) =>
    commands[index]!.some((word) => word.includes("$")),
  );
  const read = commands.filter(
    (_words, index) => gated.includes(index) || (spread && index < last),
  );
  for (const word of read.flat()) {
    const other = otherValue(word, { declaration, pinned }, current);
    if (other)
      return `this run's ${name} is ${pinned.value}, and this command names ${other} (${word.slice(0, 80)}): run it without that name, or in a session on ${other}'s branch`;
  }
  return null;
}

/** Whether a gate on the key reads the command: only when a `branch:` source gives it. */
export const readsCommand = ({ from }: KeyDeclaration) =>
  from.some((source) => sourceKind(source) === "branch");

/**
 * Why a gate that reads this key from the branch can't judge the command, or
 * null. `current` is the branch checked out where it runs, if there is one.
 */
export const commandProblem = (
  key: Read,
  read: CommandRead,
  current: string | null,
): string | null =>
  runsElsewhere(read, key.name) ?? namesOther(read, key, current);
