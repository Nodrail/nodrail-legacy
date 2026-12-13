// A command that writes where the hook can't read: `cp x "$(node pick.mjs)"`.
// What a line or the hook's environment tells is put in before this; what is
// left could be any path, so a write is refused when the rest of the word
// leaves room for a file that decides the hook's answers.
import { programWords } from "./commands.ts";
import { redirected, writtenFiles } from "./command-writes.ts";
import { wordPath, type SetupGuard } from "./rules-guard.ts";

/** A variable, a positional or a substitution left in a spelled line. */
const LEFT = /\$(?:\w+|\{[^}]*\}|[@*#?!-])/;

/** The files in a project that say what the hook enforces, and how. */
const DECIDING = [
  ".nodrail/effective.yaml",
  ".nodrail/protected.txt",
  ".nodrail/connections.json",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".github/hooks/nodrail.json",
  "nodrail.yaml",
];

const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** Whether a word with a part that isn't known could name one of them. */
function couldBe(word: string, cwd: string, files: string[]) {
  const [start = "", ...rest] = word.split(LEFT);
  if (rest.length === 0) return false;
  // What is written before it counts from the folder the line runs in:
  // `build/$X` stays in build. One that climbs (`build/../..`) isn't seen.
  const cut = start.lastIndexOf("/") + 1;
  const folder = cut > 0 ? `${wordPath(start.slice(0, cut), cwd)}/` : "";
  const known = folder + start.slice(cut);
  const anchored = start === "" || cut > 0 ? known : `${cwd}/${known}`;
  const pattern = new RegExp(
    `^${[anchored, ...rest].map(literal).join(".*")}$`,
    "i",
  );
  return files.some((file) => pattern.test(file));
}

/** The write target of a spelled line that can't be read, or null. */
export function unreadableTarget(line: string, cwd: string, guard: SetupGuard) {
  const files = DECIDING.map((file) => `${guard.root}/${file}`);
  const targets = [
    ...redirected(line),
    ...programWords(line).flatMap(writtenFiles),
  ];
  return targets.find((target) => couldBe(target, cwd, files)) ?? null;
}
