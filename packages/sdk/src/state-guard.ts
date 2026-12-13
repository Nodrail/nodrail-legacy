// What Nodrail keeps on this machine: the run ledger, the session pins, the
// leases, and all of ~/.nodrail. Taking a file away gives a spent budget, a
// stop or a held slot back, and writing one can meet a gate, so no agent's
// call changes them, whatever the rules say and however the hook was set up.
// In every repository: a gate there reads that repository's ledger.
import { homedir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { nonEmptyText, type ToolInput } from "./actions.ts";
import { changedFiles } from "./rules-guard.ts";
import { canonicalPath, isWithin, TooManyPaths } from "./paths.ts";
import type { ActionDescriptor } from "./protocol.ts";
import { hostSettingsRefusal, type HostSettings } from "./host-settings.ts";
import { gitPlace, ledgerDirectory, type Environment } from "./run-key.ts";
import { writable } from "./command-writes.ts";
import { UNREAD_REFUSAL } from "./unread-line.ts";
import { linesOf, ranAs, type Line } from "./written-word.ts";

/**
 * `nodrail` in a git folder: a repository's own (`.git`, `name.git`), a
 * worktree's or a submodule's. Not a branch of that name (`refs/heads/nodrail`).
 */
const IN_GIT = /\.git\/(?:worktrees\/[^/]+\/|modules\/.+\/)?nodrail(?:\/|$)/i;

/** Whether a path, its links followed, is a place Nodrail keeps its state. */
function stateAt(home: string, cwd: string, env: Environment) {
  const places = [canonicalPath(join(home, ".nodrail"))];
  if (env.NODRAIL_LEDGER) places.push(canonicalPath(ledgerDirectory(cwd, env)));
  // A long line names the same few paths over and over.
  const known = new Map<string, boolean>();
  return (path: string) => {
    let state = known.get(path);
    if (state === undefined)
      known.set(
        path,
        (state =
          places.some((place) => isWithin(path, place)) ||
          IN_GIT.test(path.split(sep).join("/"))),
      );
    return state;
  };
}

/**
 * Whether a path is the git folder of the project or of where the call runs.
 * Moving or removing it takes the ledger along. Another repository's can go,
 * and a whole repository can, this one too: its setup is gone with it then.
 */
function ownGitFolder(cwd: string, env: Environment) {
  let own: string[] | undefined;
  return (path: string) => {
    if (!/\.git$/i.test(basename(path))) return false;
    own ??= [cwd, env.CLAUDE_PROJECT_DIR].flatMap((folder) => {
      const place = folder ? gitPlace(folder) : null;
      return place ? [canonicalPath(resolve(folder!, place.common))] : [];
    });
    return own.includes(path);
  };
}

const REMOVES = /^(?:mv|rm|rmdir|unlink)$/;

const refusal = (named: string) =>
  `Nodrail: this call would change ${named}, where Nodrail keeps what its budgets, limits, stops and gates count on this machine, so it is denied. Reading it is fine. Leave it as it is, and say what you need changed: a person can do it outside the agent.`;

type Call = {
  action: ActionDescriptor;
  input: ToolInput;
  event: { cwd?: unknown };
};

/** Why a call that would change what the hook rests on here is refused. */
export function machineRefusal(
  call: Call,
  settings: HostSettings | null | undefined,
) {
  if (!settings) return null;
  const cwd = nonEmptyText(call.event.cwd) ?? process.cwd();
  const command = nonEmptyText(call.input.command);
  const lines =
    call.action.tool === "shell" && command
      ? linesOf(command, cwd, settings)
      : [];
  try {
    return (
      hostSettingsRefusal(call, settings, lines) ??
      stateRefusal(call, settings, cwd, lines)
    );
  } catch (error) {
    if (error instanceof TooManyPaths) return UNREAD_REFUSAL;
    throw error;
  }
}

/** Why a call that would change Nodrail's own state is refused, or null. */
function stateRefusal(
  call: Call,
  { env, folders }: HostSettings,
  cwd: string,
  lines: Line[],
) {
  const home = folders.HOME ?? homedir();
  const isState = stateAt(home, cwd, env);
  const file = changedFiles(call.action).find(isState);
  if (file !== undefined) return refusal(file);
  const isOwnGit = ownGitFolder(cwd, env);
  for (const { read } of lines)
    for (const { redirects, runs, names } of read()) {
      const named =
        redirects.find((target) => names(target, isState)) ??
        runs
          .flatMap(({ words, program }) => [
            writable(words, program).find((word) => names(word, isState)),
            REMOVES.test(ranAs(words))
              ? words.slice(1).find((word) => names(word, isOwnGit))
              : undefined,
          ])
          .find((word) => word !== undefined);
      if (named !== undefined) return refusal(named);
    }
  return null;
}
