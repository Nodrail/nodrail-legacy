// A shell line spelled out: escapes and quotes taken away, braces expanded
// and the folders the hook knows ($HOME, $PWD…) put in, so the guards, which
// read a line as written, also read the paths it names once the shell has
// had it. Not a shell: what a variable or a command gives stays as written.
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, isAbsolute } from "node:path";
import { expandBraces } from "./secrets.ts";

/** Folders a variable stands for in the shell the host runs. */
export type Folders = Readonly<Record<string, string>>;

/** Quoted lines inside quoted lines (`sh -c "…"`), and lines in all. */
const MAX_DEPTH = 3;
const MAX_LINES = 64;

/** What a quoted character means nothing to the shell by, kept apart. */
const KEPT = "{,}";
const keep = (text: string) =>
  text.replace(/[{,}]/g, (char) =>
    String.fromCharCode(0xe000 + KEPT.indexOf(char)),
  );
const restore = (text: string) =>
  text.replace(
    /[\ue000-\ue002]/g,
    (char) => KEPT[char.charCodeAt(0) - 0xe000]!,
  );

/** Alternatives a word may have where they stand, in quotes too. */
const choice = (values: string[]) =>
  values.length > 1 ? `\ue003${values.join("\ue004")}\ue005` : values[0]!;

/** Each word a word with braces or alternatives is. */
const eachOf = (word: string) =>
  (
    expandBraces(
      word.replace(/[\ue003-\ue005]/g, (char) =>
        char === "\ue003" ? "{" : char === "\ue004" ? "," : "}",
      ),
    ) ?? [word]
  ).map(restore);

/** A word the guards can read as it is; any other is quoted whole. */
const PLAIN = /^[\w@%+=:,./~*?[\]{}!^$-]*$/;
const written = (word: string) =>
  PLAIN.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;

/** What stands for what a line doesn't tell. */
export const UNKNOWN = "$_";

/** What the line set so far, each name with every value it may hold. */
type Values = Map<string, string[]>;

type Reader = {
  line: string;
  at: number;
  folders: Folders;
  set: Values;
  inner: string[];
};

/**
 * What a substitution gives, where its line alone tells: the folder the
 * line is in by then, the project's, or a new file nothing else has.
 */
function given(inner: string, folders: Folders) {
  const line = inner.trim();
  if (line === "pwd") return ".";
  if (/^git\s+rev-parse\s+--show-toplevel$/.test(line))
    return folders.CLAUDE_PROJECT_DIR ?? UNKNOWN;
  return /^mktemp(?:\s|$)/.test(line) ? `${tmpdir()}/mktemp` : UNKNOWN;
}

/** `$(…)` or a backtick's line, read past its end. */
function substitution(reader: Reader, open: string) {
  const { line } = reader;
  const start = reader.at;
  let depth = 1;
  while (reader.at < line.length && depth > 0) {
    const char = line[reader.at]!;
    if (char === "\\") reader.at += 1;
    else if (open === "`") depth -= char === "`" ? 1 : 0;
    else depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    reader.at += 1;
  }
  const inner = line.slice(start, reader.at - (depth === 0 ? 1 : 0));
  const value = given(inner, reader.folders);
  if (value === UNKNOWN) reader.inner.push(inner);
  return value;
}

/** A name in braces, and what `${X:-y}`, `${X%/}`… does to its value. */
const NAMED =
  /^(?:(\w+)|\{(\w+)(?:(:?[-=])([^}]*)|[:%#/^,][^}]*)?\}|\{[^}]*\})/;

/** Where a path may start: a word, or the value in `X=…`. */
const STARTS = /(?:^|=)$/;

/** What `$` starts: a value the line or the hook knows, or as written. */
function variable(reader: Reader, before: string) {
  const { line, folders, set } = reader;
  if (line[reader.at] === "(") {
    reader.at += 1;
    return substitution(reader, "(");
  }
  const match = NAMED.exec(line.slice(reader.at));
  if (!match) return "$";
  reader.at += match[0].length;
  const name = match[1] ?? match[2] ?? "";
  const values = set.get(name);
  // A line may set it on one way through and not on another: all of them.
  if (values) return choice(values);
  if (name === "PWD" && STARTS.test(before)) return ".";
  const folder = Object.hasOwn(folders, name) ? folders[name] : undefined;
  return keep(folder ?? (match[3] ? match[4]! : `$${match[1] ?? `{${name}}`}`));
}

/** `~+` is the folder the line is in, `~me` the person's home. */
function tilde(reader: Reader) {
  const home = reader.folders.HOME;
  const match = /^(\+|[\w.-]+)(?=[/\s;&|)]|$)/.exec(
    reader.line.slice(reader.at),
  );
  if (!match) return "~";
  const [name] = match;
  if (name !== "+" && (!home || name !== basename(home))) return "~";
  reader.at += name.length;
  return name === "+" ? "." : "~";
}

/** A pattern's alternatives, `@(a|b)` or zsh's `(a|b)`, as braces have them. */
function alternatives(reader: Reader, word: string) {
  const match = /^\(([^\s()]+)\)/.exec(reader.line.slice(reader.at));
  if (!match || word === "") return null;
  reader.at += match[0].length;
  const kind = /[@+*?!]$/.exec(word)?.[0] ?? "";
  const start = word.slice(0, word.length - kind.length);
  // `!(…)` is anything else, so anything.
  if (kind === "!") return `${start}*`;
  const each = match[1]!.split("|");
  if (kind === "*" || kind === "?") each.push("");
  return start + choice(each);
}

const ANSI: Record<string, string> = { n: "\n", t: "\t", r: "\r" };
const code = (text: string) => {
  const number = /^(?:x([\da-f]+)|u([\da-f]+)|([0-7]+))$/i.exec(text);
  if (!number) return ANSI[text] ?? text;
  const [, hex, unicode, octal] = number;
  return String.fromCodePoint(
    octal ? parseInt(octal, 8) : parseInt((hex ?? unicode)!, 16),
  );
};
const ansi = (text: string) =>
  text.replace(
    /\\(x[\da-f]{1,2}|u[\da-f]{1,4}|[0-7]{1,3}|[^])/gi,
    (_all, escaped: string) => code(escaped),
  );

/**
 * The text of a quoted part, its opening read already. One that never
 * closes ends with the line, whose rest is then read as a line of its own.
 */
function quoted(reader: Reader, quote: string, escapes: boolean) {
  const { line } = reader;
  let text = "";
  while (reader.at < line.length) {
    const char = line[reader.at]!;
    reader.at += 1;
    if (char === quote) return text;
    if (char === "\\" && escapes) {
      text += char + (line[reader.at] ?? "");
      reader.at += 1;
    } else if (char === "\\" && quote === '"') {
      const next = line[reader.at] ?? "";
      reader.at += 1;
      text += /[$`"\\]/.test(next) ? next : next === "\n" ? "" : char + next;
    } else if (char === "$" && quote === '"') text += variable(reader, text);
    else if (char === "`" && quote === '"') text += substitution(reader, "`");
    else text += char;
  }
  return text;
}

/** One part of a word: a quoted part, an escape, a variable or a character. */
function part(reader: Reader, before: string) {
  const { line } = reader;
  const char = line[reader.at]!;
  reader.at += 1;
  if (char === "'" || char === '"') return keep(quoted(reader, char, false));
  if (char === "`") return substitution(reader, "`");
  if (char === "$" && line[reader.at] === "'") {
    reader.at += 1;
    return keep(ansi(quoted(reader, "'", true)));
  }
  if (char === "$" && line[reader.at] === '"') return "";
  if (char === "$") return variable(reader, before);
  if (char === "~" && STARTS.test(before)) return tilde(reader);
  if (char !== "\\") return char;
  const next = line[reader.at] ?? "";
  reader.at += 1;
  return next === "\n" ? "" : keep(next);
}

/** What runs a word it is given as a line of its own. */
const SHELL = /^(?:.*\/)?(?:(?:ba|da|k|z)?sh|eval)$/;

const BREAK = /[\s;&|()<>]/;

/** The word at the reader, its quotes, escapes and variables resolved. */
function readWord(reader: Reader) {
  const { line } = reader;
  let word = "";
  while (reader.at < line.length) {
    if (BREAK.test(line[reader.at]!)) {
      const group = alternatives(reader, word);
      if (group === null) break;
      word = group;
    } else word += part(reader, word);
  }
  return word;
}

/** Most values kept of one name; a later one takes the first's place. */
const MAX_VALUES = 8;

function remember(reader: Reader, name: string, values: string[]) {
  const all = [...(reader.set.get(name) ?? []), ...values.map(keep)];
  reader.set.set(name, [...new Set(all)].slice(-MAX_VALUES));
}

/** Follows what a command sets: `X=…`, and `for X in …`. */
function setter(reader: Reader) {
  let words: string[] = [];
  return {
    end: () => {
      words = [];
    },
    word: (word: string, each: string[]) => {
      const [first, name, third] = words;
      if (first === "for" && name && third === "in")
        remember(reader, name, each);
      const assigned = /^(\w+)\+?=/.exec(word);
      if (assigned)
        remember(reader, assigned[1]!, eachOf(word.slice(assigned[0].length)));
      words.push(word);
    },
  };
}

/** One line spelled out, and the lines that run inside its quotes. */
function spell(line: string, folders: Folders, set: Values) {
  const reader: Reader = { line, at: 0, folders, set, inner: [] };
  const sets = setter(reader);
  let out = "";
  let shell = false;
  while (reader.at < line.length) {
    const char = line[reader.at]!;
    if (BREAK.test(char)) {
      if (/[\n;&|()]/.test(char)) {
        shell = false;
        sets.end();
      }
      out += char;
      reader.at += 1;
      continue;
    }
    if (char === "#") {
      const end = line.indexOf("\n", reader.at);
      reader.at = end < 0 ? line.length : end;
      continue;
    }
    const word = readWord(reader);
    const each = eachOf(word);
    sets.word(word, each);
    if (shell) reader.inner.push(...each);
    shell ||= SHELL.test(word);
    out += each.map(written).join(" ");
  }
  return { line: out, inner: reader.inner };
}

/**
 * A line as the shell would have it, then each line a shell it starts or a
 * substitution in it would run.
 */
export function spelledLines(command: string, folders: Folders): string[] {
  const lines = new Set<string>();
  const set: Values = new Map();
  const read = (line: string, depth: number) => {
    if (depth > MAX_DEPTH || lines.size >= MAX_LINES) return;
    const spelled = spell(line, folders, set);
    lines.add(spelled.line);
    for (const inner of spelled.inner) read(inner, depth + 1);
  };
  read(command, 0);
  return [...lines];
}

/**
 * The folders a variable stands for in the shell the host runs, which gets
 * the environment this hook got. Only whole paths: no other value is put in
 * a line that a refusal may quote.
 */
export const knownFolders = (
  env: Readonly<Record<string, string | undefined>>,
  root: string,
): Folders => ({
  ...Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] =>
        isAbsolute(entry[1] ?? "") && !entry[1]!.includes(delimiter),
    ),
  ),
  HOME: homedir(),
  CLAUDE_PROJECT_DIR: root,
});
