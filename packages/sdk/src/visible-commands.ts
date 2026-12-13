// What a command judged whole still shows of how each of its parts starts.
import { assignment, render, reserved, startOf } from "./commands.ts";
import type { JsonValue } from "./protocol.ts";
import { innerCommands } from "./inner-commands.ts";
import { bounded, HIDDEN, redact, redactCommand } from "./redact.ts";
import { expands, shellCommands, unquote } from "./shell-lexer.ts";
import { tooLong } from "./unread-line.ts";

/** The most of one command its rules are shown. */
const MAX_VISIBLE = 4096;
/** The most of a whole line, as JSON, and of its commands. */
const MAX_LINE = 8192;
const MAX_COMMANDS = 200;

/** One command of a line as a rule that denies reads it. */
export type Visible = { command: string; cut?: true };

/**
 * Stands for the commands past what is shown: any command may be there, so
 * every rule that denies commands holds (evaluator.ts).
 */
export const UNREAD = { command: "", unread: true } as const;

type Words = { words: string[]; cut: boolean };

/** What a quoted variable or substitution stands for: one word, unknown. */
const UNKNOWN = "$_";

/** Quotes and escapes say how a word is written, not what it says. */
const plain = (text: string) => text.replace(/["'\\]/g, "");

/** Whether what a word expands to can be several words: outside quotes. */
const expandsBare = (word: string) =>
  /[$`{]/.test(
    word
      .replace(/\\./gs, "")
      .replace(/'[^']*'/g, "")
      .replace(/"(?:[^"\\]|\\.)*"/gs, ""),
  );

/**
 * A command's words as the shell passes them, up to one that could expand to
 * any words. Wildcards stay as written, as in a command judged by its start.
 */
function wordsOf(written: string[]): Words {
  const words: string[] = [];
  let started = false;
  for (const word of written) {
    if (!started && (assignment.test(word) || reserved.test(word))) continue;
    if (expands(word.replace(/[*?[~]/g, ""))) {
      if (!started || expandsBare(word)) return { words, cut: true };
      words.push(UNKNOWN);
      continue;
    }
    words.push(unquote(word));
    started = true;
  }
  return { words, cut: false };
}

/** Each command, and the ones it runs inside it. */
const withInner = (commands: string[][]) =>
  commands.flatMap((words) =>
    [words, ...innerCommands(words)].map((each) => wordsOf(each)),
  );

/** Arguments run directly: only a shell among them reads one as a line. */
const innerOf = (args: string[]) => innerCommands(args.map(quoted));
const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

/** A line's commands and their text, its here-documents' left out. */
function commandsOf(line: string) {
  const commands = shellCommands(line.replace(/\\\n/g, ""), "skip");
  return {
    commands: withInner(commands.map(({ words }) => words)),
    text: commands.map(({ words }) => words.join(" ")).join("\n"),
  };
}

/**
 * The commands of a line judged whole, for what only makes the answer
 * stricter (evaluator.ts). A word that `shown`, the line as people see it,
 * doesn't show is hidden. Null when no start can be told.
 */
export function visibleCommands(
  original: string | string[],
  shown: string,
): (Visible | typeof UNREAD)[] | null {
  if (typeof original === "string" && tooLong(original)) return [UNREAD];
  const { commands, text } =
    typeof original === "string"
      ? commandsOf(original)
      : {
          commands: [
            { words: original, cut: false },
            ...innerOf(original).map((each) => wordsOf(each)),
          ],
          text: "",
        };
  const said = plain(shown);
  const alone = plain(redactCommand(bounded(text)));
  const long = typeof original === "string" && bounded(original) !== original;
  const completeDisplay = long && redactCommand(original) === original;
  // Recover complete words after the display boundary only when redaction
  // found nothing to hide in the original line.
  const shows = (word: string) =>
    said.includes(word) || (completeDisplay && alone.includes(word));
  const guess = (word: string) => long || alone.includes(word);
  return collectVisible(commands, shows, guess);
}

function collectVisible(
  commands: Words[],
  shows: (word: string) => boolean,
  guess: (word: string) => boolean,
) {
  const visible: (Visible | typeof UNREAD)[] = [];
  let left = MAX_LINE;
  for (const { words, cut } of commands) {
    const start = startOf(words);
    if (!start) {
      if (cut) {
        visible.push(UNREAD);
        break;
      }
      continue;
    }
    const each = visibleStart(start, shows, guess);
    if ("unread" in each) {
      visible.push(UNREAD);
      break;
    }
    if (cut) each.cut = true;
    left -= JSON.stringify(each).length;
    const hidden = each.command.startsWith(HIDDEN) || each.command === "";
    if (left < 0 || hidden || visible.length >= MAX_COMMANDS) {
      visible.push(UNREAD);
      break;
    }
    visible.push(each);
  }
  return visible.length ? visible : null;
}

/**
 * A command's words as they may be shown. One hidden for what the line says
 * around it, or not read, could be any word: then none is, and the line
 * counts as not read (UNREAD), so every rule that denies commands holds.
 */
function visibleStart(
  words: string[],
  shows: (word: string) => boolean,
  guess: (word: string) => boolean,
): Visible | typeof UNREAD {
  const seen = (word: string) => word === UNKNOWN || shows(plain(word));
  const kept: string[] = [];
  let left = MAX_VISIBLE;
  for (const word of words) {
    if (bounded(word) !== word) return UNREAD;
    const redacted = redact(word);
    const safe = seen(word) ? word : seen(redacted) ? redacted : HIDDEN;
    if (safe === HIDDEN && guess(plain(word))) return UNREAD;
    if ((left -= safe.length + 1) < 0) return UNREAD;
    kept.push(safe);
  }
  // Again as one command: a word seen elsewhere may be a secret here.
  const command = redactCommand(render(kept));
  return { command };
}

/** A call's parameters, as JSON, past which the control plane refuses it. */
const MAX_PARAMS_BYTES = 32 * 1024;

const fits = (params: Record<string, JsonValue>) =>
  new TextEncoder().encode(JSON.stringify(params)).length <= MAX_PARAMS_BYTES;

/**
 * The parameters with what the command shows, never past what the control
 * plane takes when they fit without it: the commands give way first, to one
 * entry every rule that denies commands holds on, then the text people read.
 */
export function withVisible(
  params: Record<string, JsonValue> & { command: string },
  visible_commands: NonNullable<ReturnType<typeof visibleCommands>>,
): Record<string, JsonValue> {
  const all = { ...params, visible_commands };
  if (fits(all) || !fits(params)) return all;
  const unread = { ...params, visible_commands: [UNREAD] };
  return fits(unread)
    ? unread
    : { ...unread, command: `${params.command.slice(0, -100)}… [shortened]` };
}
