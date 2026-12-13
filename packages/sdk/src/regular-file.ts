import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  writeSync,
} from "node:fs";
import { readSmall } from "./read-small.ts";

/** Opens a regular file without following a link at its final component. */
export function openRegular(path: string, flags: number, mode?: number) {
  const fd = openSync(
    path,
    flags | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
    mode,
  );
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = constants.O_NOFOLLOW
      ? opened
      : lstatSync(path, { bigint: true });
    if (
      !opened.isFile() ||
      !named.isFile() ||
      opened.dev !== named.dev ||
      opened.ino !== named.ino
    )
      throw new Error("Expected a regular file.");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** More than any file a hook reads comes to: past it, it isn't nodrail's. */
const MAX_READ = 256 * 1024 * 1024;

/**
 * Opens what `path` leads to, a link followed, without ever waiting: a named
 * pipe or a device in its place would hold the hook until its host gives up
 * on it, and some hosts then run the call.
 */
function regularAt<T>(
  path: string,
  flags: number,
  use: (fd: number) => T,
  mode = 0o666,
) {
  const fd = openSync(path, flags | constants.O_NONBLOCK, mode);
  try {
    if (!fstatSync(fd).isFile())
      throw new Error(`${path} isn't a regular file.`);
    return use(fd);
  } finally {
    closeSync(fd);
  }
}

/** A regular file's bytes, at most `limit` of them; anything else throws. */
export const readRegularBytes = (path: string, limit = MAX_READ) =>
  regularAt(path, constants.O_RDONLY, (fd) => {
    const chunks: Buffer[] = [];
    let left = limit;
    // One byte past the size says it ended, so most files take one read more.
    let next = Math.min(fstatSync(fd).size, limit) + 1;
    for (;;) {
      const chunk = Buffer.allocUnsafe(next);
      const count = readSync(fd, chunk, 0, next, null);
      if (count === 0) return Buffer.concat(chunks);
      if ((left -= count) < 0)
        throw new Error(`${path} is larger than ${limit} bytes.`);
      chunks.push(chunk.subarray(0, count));
      next = 64 * 1024;
    }
  });

/**
 * The text of a file written whole (readSmall). Anything readSmall doesn't
 * trust throws, so no caller takes it for a file that isn't there.
 */
export function readRegular(path: string, limit = MAX_READ) {
  const text = readSmall(path, limit);
  if (text === null)
    throw new Error(
      `${path} isn't a regular file, is too large, or changed while it was read.`,
    );
  return text;
}

/**
 * The text of a file another hook may be writing in place or adding to (a
 * run's ledger, evidence, a session's pinned run), which may grow between
 * being measured and read.
 */
export const readGrowing = (path: string, limit?: number) =>
  readRegularBytes(path, limit).toString("utf8");

const written = (path: string, text: string, flag: number, mode?: number) =>
  regularAt(
    path,
    constants.O_WRONLY | constants.O_CREAT | flag,
    (fd) => {
      const bytes = Buffer.from(text);
      for (let at = 0; at < bytes.length;)
        at += writeSync(fd, bytes, at, bytes.length - at);
    },
    mode,
  );

/** Writes a regular file over; anything else in its place throws. */
export const writeRegular = (path: string, text: string, mode?: number) =>
  written(path, text, constants.O_TRUNC, mode);

/** Adds to the end of a regular file; anything else in its place throws. */
export const appendRegular = (path: string, text: string, mode?: number) =>
  written(path, text, constants.O_APPEND, mode);
