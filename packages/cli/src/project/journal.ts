import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CliError } from "../io.ts";
import { linkForm, linkText } from "../import/sources.ts";
import { adoptedCopy } from "../setup/adopted.ts";
import { sha256 } from "./lockfile.ts";

/**
 * A setup write as a journal: every file's new bytes are staged with what was
 * on disk when the plan was made, then marked ready, then put in place one by
 * one. Replaying it is safe at any point: a file already in its new state is
 * skipped, one still in its old state is changed, and one that is neither was
 * changed by someone else meanwhile and is left alone.
 */
export type JournalEntry = {
  /** A `/`-separated path inside the project. */
  path: string;
  /** The hash on disk before, or null when there was no file. */
  before: string | null;
  /** The new bytes' hash, or null to remove the file. */
  after: string | null;
  /**
   * A link to put back instead of bytes, by its target as written: what
   * `nodrail import` took over, restored by destroy. It must lead inside
   * the project, unless `outside` says import read it leading out. `after`
   * is then `link:<target>`.
   */
  link?: string;
  /** The link leads outside the project, as `nodrail import` found it. */
  outside?: true;
  /**
   * The bytes go through the link at `path` to this file, from the
   * project's real folder: `links: write-through`. Written in place, only
   * while the link still leads there; hashes are that file's.
   */
  through?: string;
  /** The permissions to give the file; without it, the ones it has. */
  mode?: number;
};

/** What is at a path, for a link entry: the link itself, else the bytes. */
function linkState(root: string, path: string) {
  try {
    if (lstatSync(join(root, path)).isSymbolicLink())
      return `link:${linkText(join(root, path))}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return onDisk(root, path);
}

/**
 * The file a write-through entry writes: where the link at its path leads,
 * while that is still the file recorded. Null otherwise.
 */
function throughFile(root: string, path: string, through: string) {
  try {
    if (!lstatSync(join(root, path)).isSymbolicLink()) return null;
    const file = resolve(realpathSync(root), through);
    return realpathSync(join(root, path)) === file ? file : null;
  } catch {
    return null;
  }
}

/** What is at a path, for a write-through entry: the bytes it leads to. */
function throughState(root: string, path: string, through: string) {
  return throughFile(root, path, through) === null
    ? "link:changed"
    : onDisk(root, path);
}

/** Whether a link put at `path` would lead inside the project. */
function linkInside(root: string, path: string, target: string) {
  if (isAbsolute(target)) return false;
  const inside = relative(root, resolve(dirname(join(root, path)), target));
  return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
}

const JOURNAL = "setup.json";
const READY = "setup-ready";

const safePath = (path: string) =>
  !path.startsWith("/") &&
  !path.includes("\\") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** The hash of the file's bytes, or null when there is no file. */
export function onDisk(root: string, path: string) {
  try {
    return sha256(readFileSync(join(root, path)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Stages the journal and its files in `folder`, then marks it ready. */
export function stageJournal(
  folder: string,
  entries: JournalEntry[],
  contents: ReadonlyMap<string, Buffer>,
) {
  mkdirSync(join(folder, "setup"));
  entries.forEach((entry, index) => {
    if (!safePath(entry.path)) throw new Error(`Unsafe path ${entry.path}`);
    if (entry.after !== null && entry.link === undefined)
      writeFileSync(
        join(folder, "setup", String(index)),
        contents.get(entry.path)!,
        {
          flush: true,
        },
      );
  });
  const journal = JSON.stringify(entries);
  writeFileSync(join(folder, JOURNAL), journal, { flush: true });
  writeFileSync(join(folder, READY), sha256(journal), { flush: true });
}

/** The ready journal in `folder`, or null when it never got that far. */
function readJournal(folder: string): JournalEntry[] | null {
  let journal: string;
  let ready: string;
  try {
    journal = readFileSync(join(folder, JOURNAL), "utf8");
    ready = readFileSync(join(folder, READY), "utf8");
  } catch {
    return null;
  }
  if (sha256(journal) !== ready) return null;
  const entries = JSON.parse(journal) as JournalEntry[];
  return entries.every((entry) => safePath(entry.path)) ? entries : null;
}

/** Whether `folder` holds a setup journal, ready or not. */
export const hasJournal = (folder: string) => {
  try {
    lstatSync(join(folder, "setup"));
    return true;
  } catch {
    return false;
  }
};

/**
 * Makes every folder on the way to `path`, refusing any that is a link: a
 * link could send the write outside the project.
 */
function folderFor(root: string, path: string) {
  const parts = path.split("/").slice(0, -1);
  let at = root;
  for (const part of parts) {
    at = join(at, part);
    try {
      if (lstatSync(at).isSymbolicLink())
        throw new Error(`${path} goes through a link; not written`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(at);
    }
  }
}

/**
 * `putThrough`, saying what to do when the write fails partway: the file
 * outside the project may then be half written. The journal is kept, so
 * the next nodrail finishes it; the content from before is in its copy.
 */
function writeThrough(
  root: string,
  entry: JournalEntry & { through: string },
  bytes: Buffer,
  marker: string,
) {
  try {
    return putThrough(root, entry, bytes, marker);
  } catch (error) {
    throw new CliError(
      `Writing ${entry.through} through your link ${entry.path} failed partway (${(error as Error).message}), so it may be half written. Fix the cause and run nodrail apply again: it finishes the write. The file's content from before import is in ${adoptedCopy(entry.path)}.`,
    );
  }
}

/** Where a write through a link is marked begun, beside its bytes. */
const begun = (folder: string, index: number) =>
  join(folder, "setup", `${index}.begun`);

/**
 * Writes through the link at `path` to the file recorded, in place, so the
 * file keeps its inode, links, owner and permissions; never anywhere else.
 * The link and the file's content are checked again just before, and the
 * write is marked begun first: a stop partway is finished by a replay.
 */
function putThrough(
  root: string,
  entry: JournalEntry & { through: string },
  bytes: Buffer,
  marker: string,
) {
  folderFor(root, entry.path);
  const file = throughFile(root, entry.path, entry.through);
  if (file === null) return false;
  // Opened once, never through a link where the system can refuse one;
  // what is checked below is the file written.
  const handle = openSync(
    file,
    constants.O_NOFOLLOW === undefined
      ? "r+"
      : constants.O_RDWR | constants.O_NOFOLLOW,
  );
  try {
    const opened = fstatSync(handle);
    // Still the file the link leads to, as opened (Windows can't refuse a
    // link at open, so this is its check).
    const again = throughFile(root, entry.path, entry.through);
    if (
      !opened.isFile() ||
      again !== file ||
      statSync(again).ino !== opened.ino ||
      statSync(again).dev !== opened.dev
    )
      return false;
    const now = sha256(readFileSync(handle));
    if (now !== entry.before && !existsSync(marker)) return false;
    writeFileSync(marker, "", { flush: true });
    ftruncateSync(handle, 0);
    for (let at = 0; at < bytes.length;)
      at += writeSync(handle, bytes, at, bytes.length - at, at);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  return true;
}

/** The permissions of the file at a path, or a new file's. */
function modeAt(target: string) {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.mode & 0o777 : 0o666 & ~process.umask();
}

/** Puts a file in place whole, keeping the permissions of the one there. */
function put(root: string, path: string, bytes: Buffer, mode?: number) {
  folderFor(root, path);
  const target = join(root, path);
  const temporary = `${target}.${process.pid}.nodrail-tmp`;
  rmSync(temporary, { force: true });
  // Private until it has the file's own permissions: it can hold a secret.
  writeFileSync(temporary, bytes, { flag: "wx", flush: true, mode: 0o600 });
  chmodSync(temporary, mode ?? modeAt(target));
  renameSync(temporary, target);
}

function remove(root: string, path: string) {
  folderFor(root, path);
  rmSync(join(root, path), { force: true });
}

/** Puts a link back where a file is, never following one on the way. */
function putLink(root: string, path: string, target: string) {
  folderFor(root, path);
  rmSync(join(root, path), { force: true });
  symlinkSync(target, join(root, path));
}

/**
 * Replays a ready journal onto the project. Returns the paths left alone
 * because someone changed them since the plan, or null when the journal
 * was never marked ready, so nothing of it was written.
 */
export function replayJournal(root: string, folder: string) {
  const entries = readJournal(folder);
  if (entries === null) return null;
  const left: string[] = [];
  entries.forEach((entry, index) => {
    const now =
      entry.through !== undefined
        ? throughState(root, entry.path, entry.through)
        : entry.link === undefined
          ? onDisk(root, entry.path)
          : linkState(root, entry.path);
    if (now === entry.after) return;
    // A write through a link that stopped partway is finished.
    const resumed =
      entry.through !== undefined &&
      now !== "link:changed" &&
      existsSync(begun(folder, index));
    if (now !== entry.before && !resumed) {
      left.push(entry.path);
      return;
    }
    if (entry.link !== undefined) {
      if (entry.outside || linkInside(root, entry.path, entry.link))
        putLink(root, entry.path, entry.link);
      else left.push(entry.path);
    } else if (entry.after === null) remove(root, entry.path);
    else {
      const bytes = readFileSync(join(folder, "setup", String(index)));
      if (sha256(bytes) !== entry.after) {
        left.push(entry.path);
        return;
      }
      if (entry.through === undefined) put(root, entry.path, bytes, entry.mode);
      else if (
        !writeThrough(
          root,
          { ...entry, through: entry.through },
          bytes,
          begun(folder, index),
        )
      )
        left.push(entry.path);
    }
  });
  return left;
}

/**
 * A journal being written: each change records what the file holds now and
 * the digest it will hold after, and keeps the bytes to write.
 */
export function journalWriter(root: string) {
  const contents = new Map<string, Buffer>();
  const entries: JournalEntry[] = [];
  const change = (path: string, bytes: Buffer | null, mode?: number) => {
    if (bytes) contents.set(path, bytes);
    entries.push({
      path,
      before: onDisk(root, path),
      after: bytes ? sha256(bytes) : null,
      ...(mode !== undefined ? { mode } : {}),
    });
  };
  /**
   * Puts back a link `nodrail import` took over, where nodrail's file is;
   * `outside` when import found it leading out of the project.
   */
  const relink = (path: string, target: string, outside = false) =>
    entries.push({
      path,
      before: onDisk(root, path),
      after: `link:${linkForm(target)}`,
      link: target,
      ...(outside ? { outside: true as const } : {}),
    });
  /** Writes through the adopted link at `path` to `through`, and only there. */
  const changeThrough = (path: string, through: string, bytes: Buffer) => {
    contents.set(path, bytes);
    entries.push({
      path,
      before: onDisk(root, path),
      after: sha256(bytes),
      through,
    });
  };
  return { entries, contents, change, relink, changeThrough };
}

/**
 * Inside the project's hold: plans again, refuses when that differs from
 * what the person reviewed, then writes the journal and replays it.
 * Answers what replaying left undone.
 */
export function replayReviewed<Plan>(
  folder: string,
  root: string,
  plans: {
    reviewed: Plan;
    now: Plan;
    same: (a: Plan, b: Plan) => boolean;
    again: string;
  },
  journal: (plan: Plan) => {
    entries: JournalEntry[];
    contents: Map<string, Buffer>;
  },
) {
  if (!plans.same(plans.now, plans.reviewed))
    throw new CliError(
      `The project changed after the plan was shown. Nothing was changed; run ${plans.again} again to see the new plan.`,
    );
  const { entries, contents } = journal(plans.now);
  if (entries.length === 0) return [];
  stageJournal(folder, entries, contents);
  return replayJournal(root, folder) ?? [];
}
