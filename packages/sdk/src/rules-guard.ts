// The hook never lets an agent change the rules it enforces. Rules in the
// files can be wrong or missing; this holds whatever they say.
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { CHANGING_FILE_OPERATIONS } from "./changes.ts";
import { CHANGE_PATH } from "./job-changes.ts";
import {
  canonicalPath,
  fullPath,
  isWithin,
  pathReader,
  pathWithinLimits,
  type PathReader,
  relativePath,
} from "./paths.ts";
import { dataGlob, dataGlobReaches } from "./data-globs.ts";
import { COPILOT_PLACES, SETUP_PLACES } from "./project-team.ts";
import type { ActionDescriptor } from "./protocol.ts";
import { classifyCommand, plainWords, shellWords } from "./commands.ts";
import { guardedState, homeWord, unplacedState } from "./home-state.ts";
import {
  expandWildcard,
  GLOB,
  segmentMatches,
  wildcardParts,
} from "./shell-globs.ts";
export { expandWildcard } from "./shell-globs.ts";
import { gitConfigWrite } from "./git-config-write.ts";
import { shellDirectories } from "./shell-directories.ts";
import { shellPath } from "./shell-path.ts";
import { setupUnknownWord, unknownFolderWord } from "./unknown-folder.ts";
import { writesOntoRoot } from "./shell-writes.ts";
import {
  gitPlace,
  checksDirectory,
  ledgerDirectory,
  nodrailDirectory,
  type Environment,
} from "./run-key.ts";
import { readRegular } from "./regular-file.ts";

export { GLOB, wildcardParts } from "./shell-globs.ts";

/** The rule files and folders the hook loaded, as file tools name paths. */
export function protectedPaths(paths: string[], cwd = process.cwd()) {
  return paths.map((path) => canonicalPath(resolve(cwd, path)));
}

/**
 * The files a protect list names. Each line is a path from the project
 * folder, the one that holds the list's own folder (`<project>/.nodrail/
 * protected.txt`), so the list works wherever the project is. Blank lines
 * and lines starting with `#` are skipped. A list that can't be read throws:
 * the hook must block then, not run unprotected.
 */
export function listedPaths(list: string) {
  const file = resolve(list);
  const project = dirname(dirname(file));
  return readRegular(file)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => canonicalPath(resolve(project, line)));
}

/** Every path a file change touches. */
function targets(action: ActionDescriptor) {
  const { paths } = action.params as { paths?: unknown };
  if (action.operation === "file.patch" && Array.isArray(paths))
    return paths.filter((path): path is string => typeof path === "string");
  return [action.resource.id];
}

/** The paths a file tool's call changes; none for a read, or another tool. */
export const changedFiles = (action: ActionDescriptor) =>
  action.tool === "files" && CHANGING_FILE_OPERATIONS.has(action.operation)
    ? targets(action)
    : [];

/**
 * The rules file or folder a file change would touch, or null. Writes, edits,
 * deletes, patches and notebook edits are all changes.
 */
export function touchedRules(
  action: ActionDescriptor,
  rules: readonly string[],
): string | null {
  for (const target of changedFiles(action))
    if (rules.some((rule) => isWithin(target, rule))) return target;
  return null;
}

/**
 * The setup files a job's verified session may change (`changes`), as the
 * guard compares paths: the project folder, and each listed file that is,
 * on disk, a plain Markdown file at exactly that path, with no link on the
 * way and no second name (a hard link), so lifting it can't reach another
 * file. A listed path that isn't, or is a link, lifts nothing.
 */
export type SetupLift = { root: string; paths: string[] };

export function setupLift(
  root: string,
  changes: readonly string[],
): SetupLift | null {
  const paths = changes.flatMap((change) => {
    if (!CHANGE_PATH.test(change) || !change.endsWith(".md")) return [];
    const path = join(root, ...change.split("/"));
    return plainFile(path) && canonicalPath(path) === path ? [path] : [];
  });
  return paths.length > 0 ? { root, paths } : null;
}

function plainFile(path: string) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.nlink === 1;
  } catch {
    return false;
  }
}

/**
 * Whether a path as a call wrote it names a lifted file, and only by its
 * own name: no `..` (which a link on the way would read differently), no
 * `~`, and no link between the project folder and the file, the project
 * folder itself included, so a link from elsewhere, or a listed name that
 * now leads to another file, is never lifted.
 */
export function namesLifted(
  raw: string,
  cwd: string,
  lift: SetupLift | null | undefined,
) {
  if (!lift || !pathWithinLimits(raw) || raw.startsWith("~")) return false;
  if (raw.split(/[\\/]/).includes("..")) return false;
  const absolute = resolve(cwd, raw);
  const real = canonicalPath(absolute);
  if (!lift.paths.includes(real) || !plainFile(real)) return false;
  for (let at = absolute; ; at = dirname(at)) {
    try {
      if (lstatSync(at).isSymbolicLink()) return false;
    } catch {
      return false;
    }
    if (canonicalPath(at) === lift.root) return true;
    if (dirname(at) === at) return false;
  }
}

/**
 * A setup's project folder and the paths in it no agent may touch. `roots`:
 * places no wildcard may reach either (the run ledger, git's folders).
 */
export type SetupGuard = { root: string; paths: string[]; roots?: string[] };

/** The setup a protect list names, the list, and the writes nodrail stages at home. */
export function setupGuard(list: string): SetupGuard {
  const root = canonicalPath(dirname(dirname(resolve(list))));
  return {
    root,
    paths: [
      ...listedPaths(list),
      // The list itself, and where nodrail stages its writes.
      canonicalPath(resolve(list)),
      canonicalPath(join(homedir(), ".nodrail")),
    ],
    roots: guardedState(homedir()),
  };
}

/** The installed hook's own files remain protected even without the list. */
export function connectedSetup(file: string, home = homedir()): SetupGuard {
  const root = canonicalPath(dirname(dirname(resolve(file))));
  return {
    root,
    paths: protectedPaths(
      [
        ...SETUP_PLACES,
        ...COPILOT_PLACES,
        resolve(file),
        join(home, ".nodrail"),
      ],
      root,
    ),
    roots: guardedState(home),
  };
}

/**
 * The run ledger, wherever it resolves for this folder, and the session pins
 * kept with it: `NODRAIL_LEDGER` when set, else Nodrail's directory
 * (`.git/nodrail`, or ~/.nodrail outside git). The hook and the person's
 * `nodrail evidence run` write there; an agent never may, or it could
 * forge the steps, reservations and evidence a gate reads.
 */
export function ledgerGuardPath(cwd: string, env: Environment) {
  return canonicalPath(
    env.NODRAIL_LEDGER ? ledgerDirectory(cwd, env) : nodrailDirectory(cwd, env),
  );
}

/**
 * Git's own folders for this folder: the worktree's and the shared
 * one, which hold its hooks, its config and Nodrail's ledger. Git commands
 * change them through `git`, never by naming them.
 */
function gitFolders(cwd: string) {
  const place = gitPlace(cwd);
  const found = place ? [place.own, place.common].filter(Boolean) : [];
  return found.map((folder) => canonicalPath(resolve(cwd, folder)));
}

/**
 * The person's own git config files: what they say, git runs (a filter
 * driver, say) wherever the person works, so an agent never writes them.
 */
export function personalGitConfig(env: Environment) {
  const home = env.HOME || homedir();
  return [
    join(home, ".gitconfig"),
    join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config"),
    join(home, ".config", "git", "config"),
  ].map(canonicalPath);
}

/**
 * The setup guard with the run ledger, git's folders as seen from each
 * folder, the checks folder and the person's git config, protected too,
 * and kept from any wildcard.
 */
export function withLedger(
  guard: SetupGuard,
  cwds: string[],
  env: Environment,
): SetupGuard {
  const roots = [
    canonicalPath(join(guard.root, ".git")),
    canonicalPath(checksDirectory(env)),
    ...personalGitConfig(env),
    ...[...new Set(cwds)].flatMap((cwd) => [
      ledgerGuardPath(cwd, env),
      ...gitFolders(cwd),
    ]),
  ];
  return {
    ...guard,
    paths: [...new Set([...guard.paths, ...roots])],
    roots: [...new Set([...(guard.roots ?? []), ...roots])],
  };
}

/** A connection's data: where it is, and the connection that keeps it. */
export type DataPlace = { path: string; connection: string };

/** The project folder and the data its connections keep in it. */
export type DataGuard = { root: string; places: DataPlace[] };

/**
 * The data each connection keeps, from the connections file: its paths are
 * from the project folder, the one that holds the file's own folder.
 */
export function dataGuard(
  file: string,
  calls: Record<string, { data?: string[] }>,
): DataGuard {
  const root = canonicalPath(dirname(dirname(resolve(file))));
  return {
    root,
    places: Object.entries(calls).flatMap(([connection, { data }]) =>
      (data ?? []).map((path) => ({
        path: canonicalPath(resolve(root, path)),
        connection,
      })),
    ),
  };
}

/**
 * The data a call reaches outside its connection, or null: a file tool on
 * a path in it, reading or changing; a search from inside it; a shell
 * command naming it, or a folder in the project holding it. Shell glob
 * alternatives count when they can select a protected path.
 */
export function touchedData(
  action: ActionDescriptor,
  command: string | null,
  cwd: string,
  guard: DataGuard,
): DataPlace | null {
  const { root, places } = guard;
  if (places.length === 0) return null;
  const named = (path: string) =>
    places.find((place) => namesProtected(path, place.path, root));
  if (action.tool === "files") {
    for (const path of [...targets(action), action.resource.id]) {
      const place = named(path);
      if (place) return place;
    }
  }
  if (action.tool !== "shell" || !command) return null;
  const where = shellDirectories(command, cwd);
  if (
    where.unknown &&
    unknownFolderWord(where.unknown, {
      root,
      paths: places.map((place) => place.path),
    }) !== null
  )
    return places[0]!;
  for (const folder of where.folders)
    for (const word of namedWords(command)) {
      const path = fullPath(word, folder);
      if (path === null) return places[0]!;
      const place =
        named(path) ??
        (dataGlob.test(word)
          ? dataGlobReaches(word, folder, guard, named)
          : undefined);
      if (place) return place;
    }
  return null;
}

function namesProtected(path: string, protectedPath: string, root: string) {
  const inside = relativePath(root, path);
  return (
    isWithin(path, protectedPath) ||
    (inside !== null && inside !== "" && isWithin(protectedPath, path))
  );
}

// Splitting an HTTP URL at its scheme creates a false UNC path on Windows.
const pathColon = /(?<!\bhttps?):|:(?!\/\/)/.source;
const looseSeparator = new RegExp(
  `${/[\s;|&<>()`'"=$]+/.source}|${pathColon}`,
  "i",
);
const pathSeparator = new RegExp(`=|${pathColon}`, "i");

const words = (command: string) => command.split(looseSeparator);

/**
 * The path a shell word names from `cwd`. Git Bash's `/c/x` is drive C on
 * Windows; another path from `/` there is in Git's mounts, read as before
 * from the current drive.
 */
export function wordPath(word: string, cwd: string, real = canonicalPath) {
  const path = word.replace(/^~(?=$|\/)/, homedir());
  const resolved = shellPath(path, cwd) ?? resolve(cwd, path);
  // Windows treats a colon in a path as a stream separator. An HTTP scheme
  // followed by more path components cannot name such a local stream.
  if (
    process.platform === "win32" &&
    /^https?:\/\//i.test(path) &&
    /\\https?:\\/i.test(resolved)
  )
    return resolved;
  return real(resolved);
}

const NODRAIL_PROGRAMS = new Set([
  "nodrail",
  "nodrail.mjs",
  "nodrail-policy",
  "nodrail-claude-hook",
]);

/** Every word a line names: read leniently, and as the shell joins quotes. */
function namedWords(command: string) {
  const joined = (shellWords(command) ?? [])
    .flatMap((word) => [word, ...word.split("="), ...word.split(pathSeparator)])
    .map(homeWord);
  return [...new Set([...words(command), ...joined])].filter(Boolean);
}

/**
 * Whether a wildcard word could name a root, a folder holding one, or a
 * path inside one: `.gi?/nodrail/x`, `.c*`, `sub/alt*`. Its literal
 * folders are resolved; what follows the first wildcard is matched segment
 * by segment, and a `..` after it could go anywhere. What it names on disk
 * is checked as literal paths too, so a link (`sub/g*` to `.git`) counts.
 */
function wildcardReaches(
  word: string,
  cwd: string,
  {
    roots,
    named,
    real,
  }: { roots: string[]; named: (path: string) => boolean; real: PathReader },
) {
  const parts = wildcardParts(word, cwd, real);
  if (!parts) return false;
  const { folder, rest } = parts;
  if (rest.includes("..")) return true;
  const pattern = [...folder.split(sep).filter(Boolean), ...rest];
  const byPattern = roots.some((root) => {
    const names = root.split(sep).filter(Boolean);
    const shared = Math.min(names.length, pattern.length);
    for (let at = 0; at < shared; at += 1)
      if (!segmentMatches(pattern[at]!, names[at]!)) return false;
    return true;
  });
  if (byPattern) return true;
  const expanded = expandWildcard(folder, rest, real.look);
  return expanded === null || expanded.some((path) => named(real(path)));
}

/**
 * The places no wildcard may reach: the guard's roots, and the setup's
 * dot folders in the project (`.nodrail`, `.claude`, …).
 */
function wildcardRoots(guard: SetupGuard) {
  const dotted = guard.paths.filter((path) => {
    const inside = relative(guard.root, path);
    return inside.startsWith(".") && !inside.startsWith("..");
  });
  return [...new Set([...(guard.roots ?? []), ...dotted])];
}

/**
 * What in a shell command touches the setup, or null. A shell command can
 * write any file it names, and none of its words can be trusted to only
 * read, so a command naming a setup path at all is refused, as is Nodrail
 * itself run by any path or through a package runner. Words are read
 * leniently (quotes and shell punctuation split them) and as the shell
 * joins them (`".git/nod""rail"`), so a quoted, joined or spliced path
 * still counts, and a wildcard that could reach git's folders, the ledger
 * or a setup dot folder counts too, as does one that names a setup path on
 * disk now. A word naming the project folder itself doesn't, or every
 * command run on the whole project would be refused.
 */
export function touchedSetup(
  command: string,
  cwd: string,
  guard: SetupGuard,
  lift: SetupLift | null = null,
): string | null {
  if (liftedCommand(command, cwd, lift)) return null;
  // A path is read from every folder the line could be in when it runs
  // (`cd .. && rm nodrail.yaml`), and a line whose folder can't be known
  // is refused.
  const where = shellDirectories(command, cwd);
  const unknown = where.unknown && setupUnknownWord(where.unknown, guard);
  if (unknown) return unknown;
  const roots = wildcardRoots(guard);
  const words = namedWords(command);
  const oversized = words.find(
    (word) => GLOB.test(word) && !pathWithinLimits(word),
  );
  if (oversized !== undefined) return oversized;
  const onto = gitConfigWrite(command);
  if (onto !== null) return onto;
  const program = words.find(
    (word) =>
      NODRAIL_PROGRAMS.has(basename(word)) ||
      /@nodrail\/(?:cli|sdk|policy-engine)/.test(word),
  );
  if (program !== undefined) return program;
  const unplaced = unplacedState(command);
  if (unplaced !== undefined) return unplaced;
  const real = pathReader();
  for (const folder of where.folders) {
    const found = setupWordFrom(command, folder, guard, { words, roots, real });
    if (found !== null) return found;
  }
  return null;
}

/** What in a line names the setup, its words read from one folder. */
function setupWordFrom(
  command: string,
  folder: string,
  guard: SetupGuard,
  {
    words,
    roots,
    real,
  }: { words: string[]; roots: string[]; real: PathReader },
) {
  const onto = writesOntoRoot(command, folder, roots);
  if (onto !== null) return onto;
  for (const word of words) {
    if (
      GLOB.test(word) &&
      // What it names on disk is judged as the literal paths would be:
      // `agents/lea*.md` is agents/lead.md, a listed Skill's folder by
      // `agents/skills/q*` is that folder.
      wildcardReaches(word, folder, {
        roots,
        real,
        named: (path) => namesSetupPath(path, guard),
      })
    )
      return word;
    if (namesSetupPath(wordPath(word, folder, real), guard)) return word;
  }
  return null;
}

/**
 * The only commands a job's lift lets name its listed files, each as one
 * simple command naming one listed file by its own name: they read it or
 * stage it, and none can move, link, copy or remove anything.
 */
const LIFTED_COMMANDS = [
  ["cat"],
  ["git", "add"],
  ["git", "add", "--"],
  ["git", "diff", "--"],
];

/**
 * Whether a command is one of those, on a file the job lifts. Anything else,
 * a chain or a command run through another included, is judged by the guard
 * as in any session: one naming a listed file is refused.
 */
export function liftedCommand(
  command: string,
  cwd: string,
  lift: SetupLift | null,
) {
  if (!lift) return false;
  const shape = classifyCommand(command);
  if (shape.operation !== "command.run" || shape.parts) return false;
  const words = plainWords(command);
  if (!words) return false;
  return LIFTED_COMMANDS.some((start) => {
    if (words.length !== start.length + 1) return false;
    if (!start.every((word, at) => words[at] === word)) return false;
    const path = words.at(-1)!;
    return (
      !path.startsWith("-") && !GLOB.test(path) && namesLifted(path, cwd, lift)
    );
  });
}

/** Whether a path is a setup path, in one, or a project folder holding one. */
function namesSetupPath(path: string, guard: SetupGuard) {
  return guard.paths.some((protectedPath) =>
    namesProtected(path, protectedPath, guard.root),
  );
}
