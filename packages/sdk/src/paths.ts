// Paths as rules see them: resolved, canonical, and split into named parts.
import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import native, {
  basename,
  dirname,
  isAbsolute,
  join,
  resolve,
  win32,
} from "node:path";
import { nameForms } from "./secrets.ts";

/**
 * The real path where it can be known: symlinks followed, and the disk's own
 * casing, so .CLAUDE can't pass for something other than .claude.
 */
export function canonicalPath(path: string, hops = 0): string {
  return resolveCanonical(path, hops);
}

function resolveCanonical(
  path: string,
  hops: number,
  look?: () => void,
): string {
  const [start, rest] = lookedUp(path);
  const missing = rest ? [rest] : [];
  let existing = start;
  for (;;) {
    look?.();
    try {
      return join(realpathSync.native(existing), ...[...missing].reverse());
    } catch {
      // A link to a file not there yet: writing through it creates its
      // target, so the target is what is judged, not the link's own name.
      const target = linkTarget(existing, look);
      if (target !== null && hops < MAX_LINKS)
        return resolveCanonical(
          join(resolve(dirname(existing), target), ...[...missing].reverse()),
          hops + 1,
          look,
        );
      const parent = dirname(existing);
      if (parent === existing) return path;
      missing.push(basename(existing));
      existing = parent;
    }
  }
}

/**
 * `canonicalPath` for the many words of one line, each looked up once. A name
 * that isn't there costs one look in its folder, whose own path is kept. For
 * one call only: the disk changes between calls.
 */
export function pathReader() {
  const known = new Map<string, string>();
  let looked = 0;
  const look = () => {
    if ((looked += 1) > MAX_LOOKUPS) throw new TooManyPaths();
  };
  function read(path: string): string {
    const kept = known.get(path);
    if (kept !== undefined) return kept;
    const [start, rest] = lookedUp(path);
    const parent = dirname(path);
    const found = rest
      ? join(read(start), rest)
      : parent !== path && isMissing(path, look)
        ? join(read(parent), basename(path))
        : resolveCanonical(path, 0, look);
    known.set(path, found);
    return found;
  }
  return Object.assign(read, { look });
}
export type PathReader = ReturnType<typeof pathReader>;

/** The maximum filesystem probes charged to a single path reader. */
const MAX_LOOKUPS = 20_000;

/** A line names more than is looked up: what it writes can't be told. */
export class TooManyPaths extends Error {}

/** Not there, or it can't be looked up: its folder says where it would be. */
function isMissing(path: string, look: () => void) {
  look();
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return true;
  }
}

/**
 * No system looks up a longer path, so only its first folders are tried: each
 * try of a longer one fails after reading all of it, once per folder in it.
 */
const MAX_LOOKUP = native === win32 ? 32_767 : 4096;

/** A path as far as it can be looked up, and what comes after. */
function lookedUp(path: string): [string, string] {
  if (path.length <= MAX_LOOKUP) return [path, ""];
  const at = path.lastIndexOf(native.sep, MAX_LOOKUP);
  const rest = path.slice(at + 1);
  // `dirname` and `basename` leave a last separator out too.
  const end = rest.endsWith(native.sep) ? join(rest, ".") : rest;
  return at > 0 ? [path.slice(0, at), end] : [path, ""];
}

/** How many links in a row are followed; a longer chain is a loop. */
const MAX_LINKS = 40;

function linkTarget(path: string, look?: () => void) {
  look?.();
  let isLink: boolean;
  try {
    isLink = lstatSync(path).isSymbolicLink();
  } catch {
    return null;
  }
  if (!isLink) return null;
  look?.();
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/**
 * Lets a rule name one folder or file anywhere in a path. A dot file with a
 * suffix also answers to its base, so .env.staging contains .env.
 */
export const partsOf = (path: string) => [
  ...new Set(path.split(/[\\/]/).filter(Boolean).flatMap(nameForms)),
];

/**
 * The file's own name, exactly as written: the last part of the path. Unlike
 * path_parts, a folder that happens to share a name can't match it.
 */
export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? "";

/** Longer or deeper paths aren't real, and would only make checking slow. */
const MAX_PATH = 4096;
const MAX_DEPTH = 256;
const separator = native === win32 ? /[\\/]/ : /\//;

export const pathWithinLimits = (path: string) =>
  path.length <= MAX_PATH &&
  path.split(separator).filter(Boolean).length <= MAX_DEPTH;

export function fullPath(raw: string, cwd: string | null) {
  if (!pathWithinLimits(raw)) return null;
  const expanded = (native === win32 ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/).test(raw)
    ? `${homedir()}${raw.slice(1)}`
    : raw;
  // Resolved, so src/../.claude can't pass as a path inside src/.
  if (!isAbsolute(expanded) && !cwd) return null;
  const absolute = resolve(cwd ?? "/", expanded);
  if (!pathWithinLimits(absolute)) return null;
  return canonicalPath(absolute);
}

/**
 * Whether a path is inside the folder the agent works in. Unknown without a
 * working folder, and a missing value never helps a rule allow anything.
 */
export function insideCwd(
  path: string,
  cwd: string | null,
): Record<string, boolean> {
  const root = cwd ? fullPath(cwd, null) : null;
  return root ? { inside_cwd: isWithinOnDisk(path, root) } : {};
}

/** The ordinary drive or UNC spelling of a Windows namespaced path. */
export function withoutNamespace(path: string) {
  return path
    .replace(/^[\\/]{2}\?[\\/]UNC[\\/]/i, "\\\\")
    .replace(/^[\\/]{2}\?[\\/](?=[a-z]:[\\/])/i, "");
}

export function relativePath(root: string, path: string, flavor = native) {
  if (flavor === win32) {
    root = withoutNamespace(root);
    path = withoutNamespace(path);
  }
  const result = flavor.relative(root, path);
  return result === ".." ||
    result.startsWith(`..${flavor.sep}`) ||
    flavor.isAbsolute(result)
    ? null
    : result;
}

export function isWithin(path: string, root: string, flavor = native) {
  return relativePath(root, path, flavor) !== null;
}

/** Paths are canonicalized through the nearest existing ancestor by fullPath. */
export function isWithinOnDisk(path: string, root: string, flavor = native) {
  const relative = relativePath(root, path, flavor);
  if (relative === null) return false;
  if (flavor !== win32) return true;
  // Verify the project boundary on disk. Its descendants may not exist yet,
  // and a case-sensitive sibling can have the same folded name as the root.
  let ancestor = win32.normalize(withoutNamespace(path));
  for (const _ of relative.split("\\").filter(Boolean))
    ancestor = win32.dirname(ancestor);
  try {
    const candidate = statSync(ancestor, { bigint: true });
    const project = statSync(withoutNamespace(root), { bigint: true });
    return (
      candidate.isDirectory() &&
      project.isDirectory() &&
      project.ino !== 0n &&
      candidate.dev === project.dev &&
      candidate.ino === project.ino
    );
  } catch {
    return false;
  }
}

/** Whether every path is inside the working folder, resolved once. */
export function insideAll(
  paths: string[],
  cwd: string | null,
): Record<string, boolean> {
  const root = cwd ? fullPath(cwd, null) : null;
  return root
    ? { inside_cwd: paths.every((path) => isWithinOnDisk(path, root)) }
    : {};
}

/** Whether searching this folder takes in the whole home folder. */
export function containsHome(path: string) {
  const home = canonicalPath(homedir());
  return isWithin(home, path);
}
