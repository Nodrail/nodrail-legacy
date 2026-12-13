// A file of its own for each stop or pause the control plane said, beside
// the file hooks share (hook-unreachable.ts). Writing one takes no lock and
// replaces nothing, so no other hook or program can be in its way, and the
// stop holds when the shared file can't be changed. Its name says it all:
// `<control plane>.stop-<run and agent, reachRef>-<ms since 1970>-<random>`.
// It is empty, so it is there whole or not at all.
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { retryWhileOpen } from "./replace-file.ts";

/** How long a marker is kept: far longer than any clear answer counts. */
const KEPT_MS = 60 * 60_000;
/** The most markers kept apart: past them, one stands for every run. */
export const MAX_MARKERS = 200;
/** What a marker for every run names instead of one. */
const EVERY = "every";

const NAME = /^(.+)-(\d+)-[^-]+$/;

const prefixOf = (file: string) => `${basename(file, ".json")}.stop-`;
const nameOf = (file: string, ref: string, at: number) =>
  `${prefixOf(file)}${ref}-${Math.ceil(at)}-${randomUUID().slice(0, 8)}`;

type Marker = { path: string; ref: string; at: number };

/** Every marker beside `file`. Throws when they can't be listed. */
function list(file: string): Marker[] {
  const folder = dirname(file);
  const prefix = prefixOf(file);
  let names: string[];
  try {
    names = retryWhileOpen(() => readdirSync(folder));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.flatMap((name) => {
    const [, ref, at] = name.startsWith(prefix)
      ? (NAME.exec(name.slice(prefix.length)) ?? [])
      : [];
    return ref ? [{ path: join(folder, name), ref, at: Number(at) }] : [];
  });
}

/** Writes an empty new file for `ref`. Throws when it can't. */
function add(file: string, ref: string, at: number) {
  const path = join(dirname(file), nameOf(file, ref, at));
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  retryWhileOpen(() => writeFileSync(path, "", { flag: "wx", mode: 0o600 }));
  return path;
}

/** Marks `ref` as stopped at `at`: whether it could. Then clears up, at `now`. */
export function mark(file: string, ref: string, at: number, now: number) {
  try {
    add(file, ref, at);
  } catch {
    return false;
  }
  try {
    const found = list(file);
    const old = found.filter(
      (each) => now - each.at > KEPT_MS || (each.ref === ref && each.at < at),
    );
    const left = found.filter((each) => !old.includes(each));
    if (left.length > MAX_MARKERS) {
      const last = Math.max(...left.map((each) => each.at));
      add(file, EVERY, last);
      old.push(...left);
    }
    for (const { path } of old) rmSync(path, { force: true });
  } catch {
    // Left for the next stop to clear up: a marker too many only blocks.
  }
  return true;
}

/** When `ref` was last marked as stopped. Throws when that can't be told. */
export function lastMark(file: string, ref: string): number | undefined {
  const times = list(file)
    .filter((each) => each.ref === ref || each.ref === EVERY)
    .map((each) => each.at);
  return times.length ? Math.max(...times) : undefined;
}

/** Whether a marker can be written here now: if not, a stop may lack one. */
export function canMark(file: string, now: number) {
  try {
    rmSync(add(file, "probe", now), { force: true });
    return true;
  } catch {
    return false;
  }
}
