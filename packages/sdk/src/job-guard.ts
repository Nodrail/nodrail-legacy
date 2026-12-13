// What a job that changes setup files (`changes`) is checked against while
// it runs. `nodrail job run` records a digest of the protected files as the
// attempt starts (`run.started.guarded`); the hook compares it before each
// of the session's calls, and the runner once more when the host exits. A
// listed file counts only as what it is (a plain file with one name, or
// not), never by its content, which the job may change. Anything else on
// the protect list changing, or a listed file becoming a link, a folder or
// a second name for another file, means the guard was got around, by a
// call it couldn't read or two calls run at once: from then on every call
// is refused and the attempt ends failed.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { JobAttempt } from "./job-hook.ts";
import { canonicalPath, isWithin } from "./paths.ts";
import { openRegular, readRegular } from "./regular-file.ts";
import {
  setupLift,
  withLedger,
  type SetupGuard,
  type SetupLift,
} from "./rules-guard.ts";
import type { Environment } from "./run-key.ts";

/** The protect list `nodrail apply` writes, from the project folder. */
export const PROTECT_LIST_FILE = ".nodrail/protected.txt";

/** More entries than any setup holds: past this nothing is lifted. */
export const MAX_GUARDED_ENTRIES = 5000;

/**
 * What the host itself writes under its setup folder while it runs, which
 * no policy reads: Claude Code's agent memory and its worktrees. Skipped
 * only where the protect list names nothing inside them.
 */
const HOST_WRITTEN = [
  ".claude/agent-memory",
  ".claude/agent-memory-local",
  ".claude/worktrees",
];

type Walk = { lines: string[]; left: number };

/**
 * A regular file's line, read through one descriptor: what is hashed is
 * what was opened, its link count from the same descriptor. Null when it
 * isn't one (a link, a folder, missing), so its kind is read instead.
 */
function fileLine(name: string, path: string) {
  let fd;
  try {
    fd = openRegular(path, constants.O_RDONLY);
  } catch {
    return null;
  }
  try {
    const { nlink } = fstatSync(fd);
    const content = createHash("sha256").update(readFileSync(fd)).digest("hex");
    return `${name}\0file\0${nlink}\0${content}`;
  } finally {
    closeSync(fd);
  }
}

/** What a protected path is, when it isn't a regular file. */
function kindLine(name: string, path: string) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return { line: `${name}\0missing`, folder: false };
  }
  if (stat.isSymbolicLink())
    return { line: `${name}\0link\0${readlinkSync(path)}`, folder: false };
  if (stat.isDirectory()) return { line: `${name}\0folder`, folder: true };
  return { line: `${name}\0other`, folder: false };
}

function entryLine(root: string, path: string, walk: Walk, skip: string[]) {
  if (skip.some((place) => isWithin(path, place))) return;
  if (walk.left-- <= 0) return;
  const name = relative(root, path).split(sep).join("/");
  const file = fileLine(name, path);
  if (file !== null) {
    walk.lines.push(file);
    return;
  }
  const { line, folder } = kindLine(name, path);
  walk.lines.push(line);
  if (!folder) return;
  for (const child of readdirSync(path).sort())
    entryLine(root, join(path, child), walk, skip);
}

/** A protected place's order: files the list names (nodrail.yaml, the lock, the rules) first. */
function folderLast(path: string) {
  try {
    return lstatSync(path).isDirectory() ? 1 : 0;
  } catch {
    return 0;
  }
}

/**
 * The digest of a project's protected files as they are on disk, its
 * listed `changes` by kind only. `skip`: places inside the project that
 * change on their own (git's folder, a ledger kept there). The list is
 * read as written, links not followed, so a protected path turned into a
 * link changes the digest. Throws when the protect list can't be read, or
 * names more than MAX_GUARDED_ENTRIES files and folders: what isn't read
 * can't be compared, so nothing is lifted then.
 */
export function guardedDigest(
  root: string,
  changes: readonly string[],
  skip: readonly string[] = [],
) {
  let text: string;
  try {
    text = readRegular(join(root, PROTECT_LIST_FILE));
  } catch {
    throw new Error(`its protect list (${PROTECT_LIST_FILE}) can't be read`);
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"));
  const listed = changes.map((change) => join(root, ...change.split("/")));
  const walk: Walk = { lines: [], left: MAX_GUARDED_ENTRIES };
  const places = [...new Set(lines.map((line) => resolve(root, line)))]
    .filter((path) => isWithin(path, root))
    .map((path) => ({ path, order: folderLast(path) }))
    .sort((a, b) => a.order - b.order || a.path.localeCompare(b.path))
    .map(({ path }) => path);
  // The host's own writes, unless the list names something in them.
  const hostWritten = HOST_WRITTEN.map((place) => join(root, place)).filter(
    (place) => !places.some((path) => isWithin(path, place)),
  );
  const skipped = [...skip, ...listed, ...hostWritten];
  for (const path of places) entryLine(root, path, walk, skipped);
  for (const path of listed) {
    let kind = "not a plain file";
    try {
      const stat = lstatSync(path);
      if (stat.isFile() && stat.nlink === 1) kind = "plain file";
    } catch {
      kind = "missing";
    }
    walk.lines.push(`${relative(root, path)}\0listed\0${kind}`);
  }
  if (walk.left < 0)
    throw new Error(
      `its protect list names more than ${MAX_GUARDED_ENTRIES} files and folders, too many to compare`,
    );
  const digest = createHash("sha256")
    .update(walk.lines.join("\n"), "utf8")
    .digest("hex");
  return `sha256:${digest}`;
}

/**
 * What a job's session may change now: its listed files (`lift`) while the
 * protected files still match the digest its attempt started with, and
 * otherwise nothing, with why every call is refused (`tampered`). No
 * baseline recorded lifts nothing: the guard holds as for any session.
 */
export function jobGuard(
  job: Pick<JobAttempt, "changes" | "guarded"> | null,
  setup: SetupGuard | null,
): { lift: SetupLift | null; tampered: string | null } {
  if (!job || !setup || job.changes.length === 0 || !job.guarded)
    return { lift: null, tampered: null };
  let now: string;
  try {
    now = guardedDigest(setup.root, job.changes, setup.roots ?? []);
  } catch (error) {
    return { lift: null, tampered: (error as Error).message };
  }
  if (now !== job.guarded)
    return {
      lift: null,
      tampered: `a protected file changed, or one of ${job.changes.join(", ")} is no longer a plain file`,
    };
  return { lift: setupLift(setup.root, job.changes), tampered: null };
}

/**
 * The digest a job's attempt starts with, as `nodrail job run` takes it in
 * the project folder, skipping the places the hook skips (git's folders,
 * the ledger); with no digest, why, and nothing is lifted.
 */
export function attemptGuard(
  root: string,
  changes: readonly string[],
  env: Environment,
): { guarded: string; why: null } | { guarded: null; why: string } {
  try {
    const project = canonicalPath(root);
    const { roots } = withLedger({ root: project, paths: [] }, [project], env);
    return { guarded: guardedDigest(project, changes, roots ?? []), why: null };
  } catch (error) {
    return { guarded: null, why: (error as Error).message };
  }
}
