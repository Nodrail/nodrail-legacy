// A shell line split the way the shell splits it, enough to know which
// folder each part runs in: simple commands, their words (quotes,
// `$(…)`, backticks and `${…}` kept whole), and redirections kept apart
// from the words, so `cd</dev/null ..` is `cd ..`. Not a full shell: what
// it can't read stays in a word that the guards treat as unknowable.

/** One simple command: its words as written, and its redirections' targets. */
export type ShellCommand = { words: string[]; redirects: string[] };

/** Ends a word. */
const BLANK = /[ \t]/;
/** Ends a simple command. */
const COMMAND_END = /[\n;&|()]/;
/** Starts a redirection. */
const REDIRECT = /[<>]/;

/** `heredocs` holds the ends still to come, when their text is left out. */
type Cursor = { line: string; at: number; heredocs?: string[] };

/** Notes a here-document's end from its `<<`, when the cursor is on one. */
function noteHeredoc({ line, at, heredocs }: Cursor) {
  if (!heredocs || line[at - 1] === "<") return;
  const found = /^<<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/.exec(
    line.slice(at, at + 200),
  );
  if (found) heredocs.push((found[1] ?? found[2] ?? found[3])!);
}

/** Past the here-documents that start after a newline just read. */
function skipHeredocs(cursor: Cursor) {
  for (const end of cursor.heredocs?.splice(0) ?? []) {
    let text;
    do {
      if (cursor.at >= cursor.line.length) return;
      const next = nextLine(cursor.line, cursor.at);
      text = cursor.line.slice(cursor.at, next).replace(/^\t+/, "");
      cursor.at = Math.min(next + 1, cursor.line.length);
    } while (text !== end);
  }
}

/** Reads past a closing `quote`, skipping escaped characters. */
function readTo(cursor: Cursor, quote: string) {
  const { line } = cursor;
  while (cursor.at < line.length) {
    const char = line[cursor.at]!;
    cursor.at += 1;
    if (char === "\\" && quote !== "'") cursor.at += 1;
    else if (char === quote) return;
    else if (quote === '"' && char === "$" && line[cursor.at] === "(") {
      cursor.at += 1;
      readGroup(cursor, "(", ")");
    }
  }
}

/** Reads past the close of a `$(`, `${` or `<(` group, quotes inside kept. */
function readGroup(cursor: Cursor, open: string, close: string) {
  const { line } = cursor;
  let depth = 1;
  while (cursor.at < line.length && depth > 0) {
    const char = line[cursor.at]!;
    if (char === "<") noteHeredoc(cursor);
    cursor.at += 1;
    if (char === "\n") skipHeredocs(cursor);
    else if (char === "\\") cursor.at += 1;
    else if (char === "'" || char === '"' || char === "`") readTo(cursor, char);
    else if (char === open) depth += 1;
    else if (char === close) depth -= 1;
  }
}

/** The opening a word part starts with, and how it closes. */
function readPart(cursor: Cursor) {
  const { line, at } = cursor;
  const char = line[at]!;
  const next = line[at + 1];
  cursor.at += 1;
  if (char === "\\") cursor.at += 1;
  else if (char === "'" || char === '"' || char === "`") readTo(cursor, char);
  else if (char === "$" && next === "'") {
    cursor.at += 1;
    readTo(cursor, "'");
  } else if (char === "$" && (next === "(" || next === "{")) {
    cursor.at += 1;
    readGroup(cursor, next, next === "(" ? ")" : "}");
  }
}

/** One word as written, from the cursor to a blank, an operator or the end. */
function readWord(cursor: Cursor) {
  const start = cursor.at;
  const { line } = cursor;
  while (cursor.at < line.length) {
    const char = line[cursor.at]!;
    if (BLANK.test(char) || COMMAND_END.test(char) || REDIRECT.test(char))
      break;
    readPart(cursor);
  }
  return line.slice(start, cursor.at);
}

/** A redirection's operator at the cursor (`>`, `2>>`, `&>`, `<<<`, `<&`). */
function readRedirect(cursor: Cursor) {
  const { line } = cursor;
  noteHeredoc(cursor);
  while (/[<>&|-]/.test(line[cursor.at] ?? "")) {
    // `<(…)` and `>(…)` are a word: a command's output as a file.
    if (line[cursor.at + 1] === "(" && REDIRECT.test(line[cursor.at]!)) break;
    cursor.at += 1;
  }
  while (BLANK.test(line[cursor.at] ?? "")) cursor.at += 1;
  if (line[cursor.at] === "<" || line[cursor.at] === ">") {
    const start = cursor.at;
    cursor.at += 2;
    readGroup(cursor, "(", ")");
    return line.slice(start, cursor.at);
  }
  return readWord(cursor);
}

/**
 * The simple commands of a line, in order. The text of its here-documents is
 * read as commands too, unless `heredocs` is "skip".
 */
export function shellCommands(
  line: string,
  heredocs: "read" | "skip" = "read",
): ShellCommand[] {
  const commands: ShellCommand[] = [];
  let current: ShellCommand = { words: [], redirects: [] };
  const end = () => {
    if (current.words.length + current.redirects.length > 0)
      commands.push(current);
    current = { words: [], redirects: [] };
  };
  const cursor: Cursor = {
    line,
    at: 0,
    ...(heredocs === "skip" ? { heredocs: [] } : {}),
  };
  while (cursor.at < line.length) {
    const char = line[cursor.at]!;
    if (BLANK.test(char)) cursor.at += 1;
    else if (char === "#") cursor.at = nextLine(line, cursor.at);
    else if (char === "&" && line[cursor.at + 1] === ">")
      current.redirects.push(readRedirect(cursor));
    else if (COMMAND_END.test(char)) {
      cursor.at += 1;
      end();
      if (char === "\n") skipHeredocs(cursor);
    } else if (REDIRECT.test(char) && line[cursor.at + 1] !== "(")
      current.redirects.push(readRedirect(cursor));
    else addWord(current, cursor);
  }
  end();
  return commands;
}

/** Where the line after `at` starts. */
function nextLine(line: string, at: number) {
  const end = line.indexOf("\n", at);
  return end < 0 ? line.length : end;
}

/** A word, or the file descriptor of a redirection that follows it. */
function addWord(command: ShellCommand, cursor: Cursor) {
  const { line } = cursor;
  if (REDIRECT.test(line[cursor.at] ?? "")) {
    // `<(…)`, `>(…)`.
    const start = cursor.at;
    cursor.at += 2;
    readGroup(cursor, "(", ")");
    command.words.push(line.slice(start, cursor.at));
    return;
  }
  const word = readWord(cursor);
  if (/^\d+$/.test(word) && REDIRECT.test(line[cursor.at] ?? "")) {
    command.redirects.push(readRedirect(cursor));
    return;
  }
  if (word) command.words.push(word);
  else cursor.at += 1;
}

/** The lines a word as written runs: `$(…)`, backticks, `<(…)`, `>(…)`. */
export function substitutions(word: string): string[] {
  if (!/[`(]/.test(word)) return [];
  const found: string[] = [];
  const cursor: Cursor = { line: word, at: 0 };
  let quoted = false;
  while (cursor.at < word.length) {
    const start = cursor.at;
    const char = word[start]!;
    cursor.at += 1;
    if (char === "\\") cursor.at += 1;
    else if (char === '"') quoted = !quoted;
    else if (char === "'" && !quoted) readTo(cursor, "'");
    else if (char === "`") {
      readTo(cursor, "`");
      found.push(word.slice(start + 1, cursor.at - 1).replace(/\\(.)/g, "$1"));
    } else if (
      word[cursor.at] === "(" &&
      (char === "$" || (!quoted && REDIRECT.test(char)))
    ) {
      cursor.at += 1;
      readGroup(cursor, "(", ")");
      found.push(word.slice(start + 2, cursor.at - 1));
    }
  }
  return found;
}

/**
 * A word as the shell would pass it when nothing in it expands: quotes and
 * escapes taken out, `$'…'` read as its text.
 */
export function unquote(word: string) {
  if (!/['"\\]/.test(word)) return word;
  return word
    .replace(/\$'((?:[^'\\]|\\.)*)'/g, "$1")
    .replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)/g, (_all, one, two, three) =>
      String(
        one ?? (two as string | undefined)?.replace(/\\(.)/g, "$1") ?? three,
      ),
    );
}

/**
 * Whether the shell would expand a word into something not written in it:
 * a variable, a substitution, an unquoted wildcard, brace or `~user`.
 */
export function expands(word: string) {
  if (!/[$`*?[{~]/.test(word)) return false;
  const outside = word
    .replace(/\$'(?:[^'\\]|\\.)*'/g, "")
    .replace(/'[^']*'/g, "")
    .replace(/\\./g, "");
  if (/[$`]/.test(outside)) return true;
  const bare = outside.replace(/"(?:[^"\\]|\\.)*"/g, "");
  return /[*?[{]/.test(bare) || /^~[^/]/.test(bare);
}
