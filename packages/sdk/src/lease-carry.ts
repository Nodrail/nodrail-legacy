// The leases an earlier nodrail kept, before one store held them all:
// a file per key value (`leases/key-<digest>.json`) and the dispatch leases
// (`dispatch-leases.json`). Carried into the store once, under its lock,
// then deleted, so an update never frees a place still held: one that can't
// be read or deleted refuses the call and says what to delete. One that last
// changed longer ago than any lease lasts holds nothing, so it is ignored.
import { createHash } from "node:crypto";
import { readdirSync, rmdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DISPATCH_LEASE_SECONDS } from "./coordination-rules.ts";
import { entryShape, type Lease } from "./lease-entry.ts";
import { readIfThere, retryWhileOpen } from "./replace-file.ts";
import { readRegular } from "./regular-file.ts";

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const ref32 = z.string().regex(/^[0-9a-f]{32}$/);

const keyFile = z.object({
  key: z.string(),
  holders: z.array(
    z.object({
      session: ref32,
      run: z.string().min(1).max(200),
      seen: z.iso.datetime(),
    }),
  ),
});

const dispatchFile = z.object({
  entries: z.array(
    z.object({
      group: hex64,
      tool_call: hex64,
      session: hex64,
      attempt: hex64.optional(),
      started_at: z.iso.datetime(),
      limit: z.string().min(1).max(63).optional(),
      seen_at: z.iso.datetime().optional(),
    }),
  ),
});

/** A lease as the store keeps it. */
export type CarriedLease = {
  limit: string;
  value: string;
  session: string;
  run: string;
  call?: string;
  attempt?: string;
  started_at: string;
  seen_at: string;
};

/** A limit counted per key here, so a key value's file names its limits. */
export type KeyLimitOf = { id: string; key: string };

const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

const keysFolder = (directory: string) => join(directory, "leases");
const dispatchesFile = (directory: string) =>
  join(directory, "dispatch-leases.json");

/**
 * The digest an earlier nodrail grouped a dispatch by, so a dispatch it
 * counted still fills the same place until it ends or runs out.
 */
export const legacyGroup = (
  limit: string,
  field: string,
  value: string | number | boolean,
) => digest(JSON.stringify([limit, field, value]));

/** Whether an earlier nodrail's leases are still waiting to be carried over. */
export const leasesToCarry = (directory: string) =>
  holding(dispatchesFile(directory)) || keyFiles(directory).length > 0;

/**
 * Whether `path`, a file or the folder of them, can still hold a lease: it
 * is there, and changed within the longest one, a dispatch's. An earlier
 * nodrail wrote each file anew, which changes its folder too.
 */
function holding(path: string) {
  const state = retryWhileOpen(() => statSync(path, { throwIfNoEntry: false }));
  return (
    !!state && Date.now() - state.mtimeMs <= DISPATCH_LEASE_SECONDS * 1_000
  );
}

/** Runs `step` on `path`; a failure says what to delete, and what that does. */
function on<T>(path: string, can: "read" | "deleted", step: () => T): T {
  try {
    return step();
  } catch (error) {
    const held =
      can === "read"
        ? "the places it holds are then free at once"
        : "what it held is already in the new store";
    throw new Error(
      `The run limit leases an earlier nodrail kept in ${path} can't be ${can} (${(error as Error).message}). Delete it to go on: ${held}. It is ignored an hour after it last changed.`,
      { cause: error },
    );
  }
}

/** An earlier nodrail's key lease files that can hold one; their lock files are left alone. */
function keyFiles(directory: string) {
  const folder = keysFolder(directory);
  if (!holding(folder)) return [];
  return on(folder, "read", () => {
    try {
      return retryWhileOpen(() => readdirSync(folder))
        .filter((name) => name.startsWith("key-") && name.endsWith(".json"))
        .map((name) => join(folder, name))
        .filter(holding);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === "ENOENT" || code === "ENOTDIR") return [];
      throw error;
    }
  });
}

/**
 * A file's JSON as `shape` reads it, or null: one that isn't what an earlier
 * nodrail wrote holds nothing. One that can't be read refuses the call.
 */
function parsed<T>(file: string, shape: z.ZodType<T>): T | null {
  const text = on(file, "read", () =>
    readIfThere(file, undefined, readRegular),
  );
  if (text === null) return null;
  try {
    const result = shape.safeParse(JSON.parse(text));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function carryDispatches(file: string): CarriedLease[] {
  return (parsed(file, dispatchFile)?.entries ?? []).flatMap((entry) => {
    if (!entry.limit) return [];
    const session = entry.session.slice(0, 32);
    return [
      {
        limit: entry.limit,
        value: entry.group,
        session,
        // Never named: a run as an earlier nodrail didn't record one.
        run: `session:${session}`,
        call: entry.tool_call,
        ...(entry.attempt ? { attempt: entry.attempt } : {}),
        started_at: entry.started_at,
        seen_at: entry.seen_at ?? entry.started_at,
      },
    ];
  });
}

function carryKeys(files: string[], limits: readonly KeyLimitOf[]) {
  const leases: CarriedLease[] = [];
  for (const file of files) {
    const lease = parsed(file, keyFile);
    const split = lease ? lease.key.indexOf("=") : -1;
    if (lease && split > 0) {
      const key = lease.key.slice(0, split);
      const value = digest(lease.key.slice(split + 1));
      const first = Math.min(...lease.holders.map((h) => Date.parse(h.seen)));
      lease.holders.forEach((holder, index) => {
        // Kept in their order: the first held the value first.
        const started_at = new Date(first + index).toISOString();
        for (const limit of limits)
          if (limit.key === key)
            leases.push({
              limit: limit.id,
              value,
              session: holder.session,
              run: holder.run,
              started_at,
              seen_at: holder.seen,
            });
      });
    }
  }
  return leases;
}

/** Whether two leases are one: the same holder's, taken at the same time. */
const sameLease = (one: Lease, other: Lease) =>
  one.limit === other.limit &&
  one.value === other.value &&
  one.session === other.session &&
  one.call === other.call &&
  one.started_at === other.started_at;

/**
 * The leases an earlier nodrail kept that the store (`own`) doesn't hold yet,
 * and `remove`, which deletes them from where it kept them: call it once they
 * are in the store. Key leases need the limits per key to know whose they
 * are: without them (`keyLimits` left out) they wait for a call that names
 * them.
 */
export function carryOver(
  directory: string,
  own: readonly Lease[],
  keyLimits?: readonly KeyLimitOf[],
): { leases: Lease[]; remove: () => void } {
  const dispatches = [dispatchesFile(directory)].filter(holding);
  const keys = keyLimits ? keyFiles(directory) : [];
  const leases = [
    ...dispatches.flatMap(carryDispatches),
    ...carryKeys(keys, keyLimits ?? []),
  ].flatMap((lease) => {
    const valid = entryShape.safeParse(lease);
    // Already in the store: its file couldn't be deleted after. One given
    // back since, while that file stayed, is carried in again: it then holds
    // its place until it runs out, 10 minutes after its session was last seen.
    return valid.success && !own.some((kept) => sameLease(kept, valid.data))
      ? [valid.data]
      : [];
  });
  return {
    leases,
    remove() {
      for (const file of [...dispatches, ...keys])
        on(file, "deleted", () =>
          retryWhileOpen(() => rmSync(file, { force: true })),
        );
      if (!keys.length) return;
      try {
        rmdirSync(keysFolder(directory));
      } catch {
        // Something else is in it, such as a lock file: left as it is.
      }
    },
  };
}
