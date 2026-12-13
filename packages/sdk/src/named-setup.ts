// What a shell command names of the setup, however it spells it.
import {
  liftedCommand,
  touchedSetup,
  type SetupGuard,
  type SetupLift,
} from "./rules-guard.ts";
import { knownFolders, spelledLines } from "./shell-spelling.ts";
import { unreadableTarget } from "./unreadable-target.ts";

/**
 * What in a command touches the setup, as it is written or once the shell
 * has read it, or null (see touchedSetup).
 */
export function namedSetup(
  command: string,
  cwd: string,
  guard: SetupGuard,
  lift: SetupLift | null = null,
): string | null {
  const named = touchedSetup(command, cwd, guard, lift);
  if (named !== null || liftedCommand(command, cwd, lift)) return named;
  const lines = spelledLines(command, knownFolders(process.env, guard.root));
  for (const line of lines) {
    if (line !== command) {
      const spelled = touchedSetup(line, cwd, guard);
      if (spelled !== null) return spelled;
    }
    const target = unreadableTarget(line, cwd, guard);
    if (target !== null) return `${target}, a path it can't read, which may be`;
  }
  return null;
}
