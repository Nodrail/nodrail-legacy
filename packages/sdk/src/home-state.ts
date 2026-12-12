// What nodrail keeps in the person's home (~/.nodrail), and how a shell line
// names it. The setup guard keeps agents out of all of it.
import { join } from "node:path";
import { canonicalPath } from "./paths.ts";
import { segmentMatches } from "./shell-globs.ts";

/**
 * What the hook keeps at home that decides calls, out of every command's
 * reach, by any wildcard too: what it knows of the control plane being
 * reachable (hook-unreachable.ts), and this machine's run limit leases
 * (lease-stores.ts), which a forged file would empty. And the settings
 * files from before `apply`, which `destroy` puts back.
 */
export const guardedState = (home: string) => [
  canonicalPath(join(home, ".nodrail", "originals")),
  canonicalPath(join(home, ".nodrail", "reach")),
  canonicalPath(join(home, ".nodrail", "leases")),
];

/** `$HOME` and `${HOME}` where a path starts, as the `~` they stand for. */
export const homeWord = (word: string) =>
  word.replace(/^(?:\$HOME|\$\{HOME\})(?=$|[\\/])/, "~");

/**
 * A word that names a `.nodrail` folder under one the line doesn't say: what
 * a variable or a command gives (`$H/.nodrail/x`, `"$(echo ~)/.nodrail/x"`),
 * or a program joins on (`process.env.HOME + "/.nodrail/x"`). Where it leads
 * can't be read and may be the person's home, so it counts. Its `.n` is
 * spelled out, as `/.*` is a pattern more often than a path.
 */
export const unplacedState = (command: string) =>
  command.split(/[\s;|&<>'"`=,()]+/).find((word) => {
    const [start = "", ...rest] = word.split("/");
    if (start !== "" && !/[$}]/.test(start)) return false;
    const at = start === "" ? rest.slice(0, 1) : rest;
    return at.some(
      (segment) => /^\.n/i.test(segment) && segmentMatches(segment, ".nodrail"),
    );
  });
