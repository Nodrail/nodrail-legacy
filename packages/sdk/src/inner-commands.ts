// The commands a command runs inside it: what a shell is given as text
// (`sh -c '…'`, `eval`), what `$(…)`, backticks and `<(…)` run, and what
// follows a program that only starts another (`sudo`, `env`, `xargs`…). For
// what only makes the answer stricter. Never all of them: a script, a
// here-document fed to a shell or a name worked out as it runs says nothing.
import { basename } from "node:path";
import { assignment } from "./commands.ts";
import { shellCommands, substitutions, unquote } from "./shell-lexer.ts";

/** Shells in shells: how deep lines inside a line are read. */
const MAX_DEPTH = 3;
/** Words a starter's own options may take before the command it starts. */
const MAX_TAKEN = 8;

const SHELL = /^(?:ba|da|z|k|a|fi)?sh$/;
const STARTERS = new Set(
  `sudo doas env command builtin exec nohup nice ionice time timeout setsid
   stdbuf caffeinate xargs watch unshare taskset flock`.split(/\s+/),
);
/** A starter's value: `timeout 5s`, `nice -n 5`. */
const AMOUNT = /^[\d.]+[smhd]?$/;

/** The text a shell is told to run, or null. */
function shellText(written: string[], name: string) {
  if (name === "eval") return written.slice(1).map(unquote).join(" ");
  if (!SHELL.test(name)) return null;
  const words = written.map(unquote);
  const at = words.findIndex((word) => /^-\w*c$/.test(word));
  const text = words.slice(at + 1).find((word) => !/^[-+]/.test(word));
  return at > 0 && text !== undefined ? text : null;
}

/**
 * What a starter starts. An option may take the word after it or not, so
 * both readings count: `sudo -u me git push` starts `me` or `git`.
 */
function started(written: string[], name: string) {
  const found: string[][] = [];
  if (!STARTERS.has(name)) return found;
  let option = false;
  for (let at = 1; at < written.length && at <= MAX_TAKEN; at += 1) {
    const word = unquote(written[at]!);
    if (assignment.test(word)) continue;
    if (word.startsWith("-")) option = true;
    else if (!AMOUNT.test(word)) {
      found.push(written.slice(at));
      if (!option) break;
      option = false;
    }
  }
  return found;
}

/** Each command run inside one, its words as written. */
export function innerCommands(written: string[], depth = 0): string[][] {
  if (depth >= MAX_DEPTH) return [];
  const line = (text: string) =>
    shellCommands(text.replace(/\\\n/g, ""), "skip").flatMap(({ words }) => [
      words,
      ...innerCommands(words, depth + 1),
    ]);
  const first = written.findIndex((word) => !assignment.test(word));
  const own = first === 0 ? written : first < 0 ? [] : written.slice(first);
  const name = basename(unquote(own[0] ?? ""));
  const text = shellText(own, name);
  return [
    ...(text === null ? [] : line(text)),
    ...started(own, name).flatMap((words) => [
      words,
      ...innerCommands(words, depth + 1),
    ]),
    ...written.flatMap(substitutions).flatMap(line),
  ];
}
