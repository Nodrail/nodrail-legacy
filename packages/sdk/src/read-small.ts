// Reads a small file whose place something else could hold.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

/**
 * The text of a regular file of at most `max` bytes, following symlinks to
 * one. Null means what is there can't be trusted: it is something else, is
 * larger, or its length changed while it was read. It never means empty,
 * which is "". A pipe or a device is neither waited on nor read. The file is
 * measured and read through one handle, whatever replaces it meanwhile.
 * Throws when it can't be opened or read, and when `max` isn't a
 * non-negative integer.
 */
export function readSmall(file: string, max: number): string | null {
  if (!Number.isSafeInteger(max) || max < 0)
    throw new RangeError(`max must be a non-negative integer, not ${max}`);
  // O_NONBLOCK: opening a pipe doesn't wait for a writer. Windows has none.
  const handle = openSync(
    file,
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const state = fstatSync(handle);
    if (!state.isFile() || state.size > max) return null;
    // One byte more than it says it holds, so one that grew is told.
    const bytes = Buffer.alloc(state.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const read = readSync(handle, bytes, length, bytes.length - length, null);
      if (!read) break;
      length += read;
    }
    return length !== state.size ? null : bytes.toString("utf8", 0, length);
  } finally {
    closeSync(handle);
  }
}
