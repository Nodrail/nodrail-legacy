import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { folderHost } from "../project/host.ts";
import { sha256 } from "../project/lockfile.ts";
import type { Place } from "../project/store.ts";
import { MCP_FILE, SETTINGS_FILE } from "./claude-code.ts";
import { readBytes } from "./steps.ts";

/**
 * The settings files `apply` adds its entries to, as they were before it
 * first did: `destroy` puts those bytes back, formatting and all, while the
 * file is still exactly what `apply` last wrote. One edited since is never
 * written over: only nodrail's entries come out of it.
 *
 * Kept in the person's own home, never in the project: there a commit could
 * plant a copy for `destroy` to put in place, and git could be offered a
 * secret the file holds. The setup guard keeps agents out of it, as of all
 * of `~/.nodrail`. The folder is named after the project's real path, and
 * the record says that path again, so neither a link nor a folder put under
 * another name leads to another project's copies. A moved project has no
 * copies; a worktree has its own.
 */

/** The only files put back this way, whatever the record says, and their copies. */
const COPIES = {
  [SETTINGS_FILE]: "settings.json",
  [MCP_FILE]: "mcp.json",
} as const;
type Shared = keyof typeof COPIES;
export const SHARED_FILES = Object.keys(COPIES) as Shared[];

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const recordShape = z.strictObject({
  originals: z.literal(1),
  /** The project these are of, by its real path. */
  project: z.string(),
  files: z.partialRecord(
    z.enum(SHARED_FILES),
    z.strictObject({
      /** The hash of the file before nodrail, and its permissions. */
      before: hash,
      mode: z.int().min(0).max(0o777),
      /**
       * What apply wrote: the file as it was found by the last apply, and
       * as that one leaves it. Both, as it may stop before its write.
       */
      wrote: z.array(hash).min(1).max(2),
    }),
  ),
});
type Files = z.infer<typeof recordShape>["files"];

/** The project's real path, in the spelling the disk has. */
const projectOf = (root: string) => realpathSync.native(root);

const folderOf = ({ root, home }: Place) =>
  join(home, ".nodrail", "originals", sha256(projectOf(root)));
const recordOf = (place: Place) => join(folderOf(place), "record.json");
const copyOf = (place: Place, path: Shared) =>
  join(folderOf(place), COPIES[path]);

/** Whether anything is kept for this project. */
export const hasOriginals = (place: Place) =>
  lstatSync(recordOf(place), { throwIfNoEntry: false }) !== undefined;

/** Why a path can't be trusted to be the person's own, or null. */
function unsafe(path: string, kind: "folder" | "file", others: number) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) return `${path} is a link`;
  if (kind === "folder" ? !stat.isDirectory() : !stat.isFile())
    return `${path} isn't a ${kind}`;
  if (process.getuid === undefined) return null;
  if (stat.uid !== process.getuid()) return `${path} isn't yours`;
  return (stat.mode & others) === 0
    ? null
    : `${path} is open to other accounts`;
}

/** What on the way to the copies can't be trusted: nothing is kept or read then. */
function unsafePath(place: Place) {
  const folder = folderOf(place);
  const originals = dirname(folder);
  return (
    unsafe(dirname(originals), "folder", 0o022) ??
    unsafe(originals, "folder", 0o077) ??
    unsafe(folder, "folder", 0o077) ??
    [recordOf(place), ...SHARED_FILES.map((path) => copyOf(place, path))]
      .map((path) => unsafe(path, "file", 0o077))
      .find((why) => why !== null) ??
    null
  );
}

/**
 * Why apply couldn't keep the settings files of a host that shares them,
 * said by `plan`, before anything is written.
 */
export function keeping(place: Place, host: { settings: unknown }) {
  const there = SHARED_FILES.some((path) => readBytes(place.root, path));
  const why = host.settings && there ? unsafePath(place) : null;
  const problems =
    why === null
      ? []
      : [
          `${why}. nodrail keeps your settings files from before apply there, for nodrail destroy to put back: make it a private folder of your own (or remove it), then run this again.`,
        ];
  return { problems };
}

/**
 * The record, or none when it isn't there, is another project's or can't be
 * read: destroy then takes nodrail's entries out, as for an edited file.
 */
function readRecord(place: Place): Files {
  if (unsafePath(place) !== null) return {};
  try {
    const parsed = recordShape.safeParse(
      JSON.parse(readFileSync(recordOf(place), "utf8")),
    );
    return parsed.success && parsed.data.project === projectOf(place.root)
      ? parsed.data.files
      : {};
  } catch {
    return {};
  }
}

/** Writes a private file whole, or not at all. */
function put(file: string, bytes: Buffer | string) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, bytes, { flag: "wx", flush: true, mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** One of the shared files as apply writes it. */
export type SharedWrite = {
  path: string;
  bytes: Buffer;
  /** Whether what is there now holds entries nodrail set. */
  holdsOurs: boolean;
};

const isJson = (bytes: Buffer) => {
  try {
    JSON.parse(bytes.toString("utf8"));
    return true;
  } catch {
    return false;
  }
};

/** What the record says of one file next; nothing when its copy goes. */
function nextEntry(
  place: Place,
  path: Shared,
  known: Files[Shared],
  write: SharedWrite | undefined,
): Files[Shared] {
  const now = readBytes(place.root, path);
  if (now === null) return undefined;
  // One that no longer reads keeps its copy: it may be all that is left of it.
  if (now === "folder" || !isJson(now)) return known;
  const found = sha256(now);
  if (known?.wrote.includes(found))
    return write
      ? { ...known, wrote: [...new Set([found, sha256(write.bytes)])] }
      : known;
  if (!write) return undefined;
  const wrote = [sha256(write.bytes)];
  // Back as it was, by git say: the file kept is this one.
  if (found === known?.before) return { ...known, wrote };
  if (write.holdsOurs) return undefined;
  put(copyOf(place, path), now);
  const { mode } = statSync(join(place.root, path));
  return { before: found, mode: mode & 0o777, wrote };
}

/**
 * Keeps what each shared file held before nodrail's first write to it, just
 * before the writes are made, and lets go of a copy the file has no use for:
 * one edited, removed or put back since apply.
 */
export function keepOriginals(place: Place, writes: readonly SharedWrite[]) {
  const record = readRecord(place);
  const files: Files = {};
  for (const path of SHARED_FILES) {
    const write = writes.find((each) => each.path === path);
    const next = nextEntry(place, path, record[path], write);
    if (next) files[path] = next;
    else if (record[path]) rmSync(copyOf(place, path), { force: true });
  }
  if (JSON.stringify(files) === JSON.stringify(record)) return;
  if (Object.keys(files).length > 0) {
    const project = projectOf(place.root);
    const text = JSON.stringify({ originals: 1, project, files }, null, 2);
    put(recordOf(place), `${text}\n`);
    return;
  }
  rmSync(recordOf(place), { force: true });
  for (const folder of [folderOf(place), dirname(folderOf(place))])
    try {
      rmdirSync(folder);
    } catch {
      return; // Something is still kept in it.
    }
}

/** The recorded copy of a shared file, while it is the one recorded. */
function copyKept(place: Place, path: Shared, known: Files[Shared]) {
  if (!known) return null;
  try {
    const copy = readFileSync(copyOf(place, path));
    return sha256(copy) === known.before ? copy : null;
  } catch {
    return null;
  }
}

/** A shared file as destroy puts it back. */
export type Original = { bytes: Buffer; mode: number };

/**
 * What to put back at a shared file: its own from before nodrail, only
 * while it holds exactly what apply wrote, its copy is the one recorded,
 * and no link is on the way. Null otherwise. Its permissions are the ones
 * it had, less any taken away since.
 */
export function originalOf(place: Place, path: Shared): Original | null {
  const { root } = place;
  const known = readRecord(place)[path];
  if (!known || folderHost(root).real(path) !== path) return null;
  const now = readBytes(root, path);
  if (!Buffer.isBuffer(now) || !known.wrote.includes(sha256(now))) return null;
  const bytes = copyKept(place, path, known);
  return bytes === null
    ? null
    : { bytes, mode: known.mode & statSync(join(root, path)).mode };
}

/** Where a shared file from before apply is kept, when it is. */
export function originalKept(place: Place, path: string): string | null {
  const shared = SHARED_FILES.find((each) => each === path);
  if (!shared) return null;
  return copyKept(place, shared, readRecord(place)[shared]) === null
    ? null
    : copyOf(place, shared);
}
