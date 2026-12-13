import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve, sep } from "node:path";
import { globSegment } from "./secrets.ts";
import { canonicalPath, pathWithinLimits, withoutNamespace } from "./paths.ts";

export const GLOB = /[*?[]/;
const separator = sep === "\\" ? /[\\/]/ : /\//;

/** A wildcard word's canonical literal folder and remaining segments. */
export function wildcardParts(word: string, cwd: string, real = canonicalPath) {
  const expanded = word.replace(/^~(?=$|[\\/])/, homedir());
  const written = sep === "\\" ? withoutNamespace(expanded) : expanded;
  // Keep the wildcard before any `..` so it cannot be normalized away.
  const base = sep === "\\" ? withoutNamespace(cwd) : cwd;
  const full = isAbsolute(written) ? written : `${base}${sep}${written}`;
  if (!pathWithinLimits(full)) return null;
  const { root } = parse(full);
  const parts = full.slice(root.length).split(separator).filter(Boolean);
  const first = parts.findIndex((part) => GLOB.test(part));
  if (first < 0) return null;
  return {
    folder: real(resolve(base, join(root, ...parts.slice(0, first)))),
    rest: parts.slice(first),
  };
}

/** Whether a segment as written could name `name`; a wildcard skips dotfiles. */
export function segmentMatches(segment: string, name: string) {
  if (!GLOB.test(segment)) return segment.toLowerCase() === name.toLowerCase();
  if (name.startsWith(".") && !segment.startsWith(".")) return false;
  return globSegment(segment)(name);
}

/** At most this many paths a wildcard is expanded to; more could be anything. */
const MAX_EXPANDED = 500;

/**
 * The paths a wildcard names on disk now, as the shell would expand it,
 * links followed by the caller; null when there are too many to read.
 */
export function expandWildcard(
  folder: string,
  rest: string[],
  look?: () => void,
): string[] | null {
  let found = [folder];
  for (const segment of rest) {
    if (!GLOB.test(segment)) {
      found = found.map((path) => join(path, segment));
      continue;
    }
    const next: string[] = [];
    for (const path of found) {
      let names: string[] = [];
      look?.();
      try {
        names = readdirSync(path);
      } catch {
        continue;
      }
      for (const name of names)
        if (segmentMatches(segment, name)) next.push(join(path, name));
      if (next.length > MAX_EXPANDED) return null;
    }
    found = next;
  }
  return found;
}
