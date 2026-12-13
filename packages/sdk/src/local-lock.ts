import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { hookTurnWait } from "./hook-guard.ts";
import {
  holderLives,
  fenced,
  legacyOf,
  type HeldLock,
  type LockIO,
  MARKER,
  markerName,
  ownStart,
  startOf,
} from "./lock-holder.ts";
import { openElsewhere } from "./replace-file.ts";

const native = {
  fs,
  kill: process.kill.bind(process),
  startOf,
  platform: process.platform,
  pause: (ms: number) =>
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  warn: (message: string) => process.emitWarning(message),
};

const leaseMs = 30_000;
/**
 * A lock file an earlier nodrail left (one file, not a folder) is stale
 * once untouched this long, as those were.
 */
const legacyStaleMs = 30_000;
/**
 * The most an acquire, a commit or a release waits in all for paths being
 * deleted elsewhere, however many of its steps (the lock, its guard, their
 * entries) run into one. Each step's own filesystem calls come on top.
 */
const settleMs = 1_500;
/** A heartbeat blocks the event loop, so it waits far less. */
const heartbeatSettleMs = 50;
/**
 * A lock `withProcessLock` takes is held for one short step (a ledger or
 * lease file read and written), so a marker this old is a holder that
 * hangs or is gone, whatever its process id says.
 */
export const PROCESS_LOCK_STALE_MS = 15_000;

/** Time left to wait, shared by every step of one operation. */
type Budget = { left: number; next: number };
const budget = (ms: number): Budget => ({ left: ms, next: 5 });

/** Waits a little longer each time: false, without waiting, once spent. */
function wait(io: LockIO, time: Budget) {
  if (time.left <= 0) return false;
  const ms = Math.min(time.next, time.left);
  time.left -= ms;
  time.next = Math.min(time.next * 2, 200);
  (io.pause ?? native.pause)(ms);
  return true;
}

function errno(error: unknown) {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * On Windows a file or folder that another process is deleting stays in
 * place until its last handle closes, and listing, reading or removing it
 * fails with EPERM, EACCES or EBUSY meanwhile. That is another contender's
 * step in progress, so look again shortly. Elsewhere these are real errors.
 */
const pending = (error: unknown, io: LockIO) =>
  openElsewhere(error, io.platform);

/** A lock path was mid-deletion elsewhere: nothing was decided or removed. */
class Pending extends Error {}

function settle<T>(io: LockIO, step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (pending(error, io)) throw new Pending("lock path is being deleted");
    throw error;
  }
}

/** Runs `step` again while a deletion elsewhere is pending, within `time`. */
function retrying<T>(io: LockIO, time: Budget, step: () => T): T {
  for (;;) {
    try {
      return settle(io, step);
    } catch (error) {
      if (!(error instanceof Pending) || !wait(io, time)) throw error;
    }
  }
}

export function processAlive(pid: number, kill = native.kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return errno(error) !== "ESRCH";
  }
}

/** Removes the folder if empty. One left behind is cleared by the next claim. */
function removeEmpty(folder: string, io: LockIO) {
  try {
    io.fs.rmdirSync(folder);
  } catch (error) {
    if (
      !["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errno(error) ?? "") &&
      !pending(error, io)
    )
      throw error;
  }
}

/** How a lock counts as given up: a lease, a short step's cap, or neither. */
type Holding = { leased: boolean; stale?: number };

/**
 * Whether a marker's holder still holds it: its process lives (as its id,
 * and once the marker is old enough its start time, say), and the marker
 * is younger than the lock's lease or cap.
 */
function holds(
  owner: RegExpExecArray,
  age: number,
  { leased, stale }: Holding,
  io: LockIO,
) {
  if (leased && age >= leaseMs) return false;
  if (stale !== undefined && age >= stale) return false;
  return holderLives(owner, age, io);
}

/** Reclaim only the marker observed. A replacement always arrives nonempty. */
function observedStale(folder: string, holding: Holding, io: LockIO) {
  let names: string[];
  try {
    names = settle(io, () => io.fs.readdirSync(folder));
  } catch (error) {
    if (errno(error) === "ENOENT") return true;
    if (errno(error) !== "ENOTDIR") throw error;
    // An earlier nodrail's lock file: held while it is fresh.
    const state = settle(io, () =>
      io.fs.statSync(folder, { throwIfNoEntry: false }),
    );
    if (!state) return true;
    return Math.abs(Date.now() - state.mtimeMs) > legacyStaleMs
      ? legacyOf(state)
      : false;
  }
  if (names.length) {
    const [name] = names;
    const owner = MARKER.exec(name ?? "");
    if (names.length !== 1 || !owner) return false;
    const marker = join(folder, name!);
    const state = settle(io, () =>
      io.fs.statSync(marker, { throwIfNoEntry: false }),
    );
    if (!state) return true;
    return holds(owner, Date.now() - state.mtimeMs, holding, io)
      ? false
      : marker;
  }
  return true;
}

/**
 * Removes an earlier nodrail's stale lock file, only the one observed, under
 * the lock's guard: it is moved aside first, and put back if what moved was
 * another one, which an earlier nodrail took meanwhile.
 */
function removeLegacy(folder: string, observed: string, io: LockIO) {
  const aside = `${folder}.stale-${randomUUID()}`;
  try {
    settle(io, () => io.fs.renameSync(folder, aside));
  } catch (error) {
    if (errno(error) === "ENOENT") return true;
    throw error;
  }
  const moved = settle(io, () =>
    io.fs.statSync(aside, { throwIfNoEntry: false }),
  );
  if (!moved || legacyOf(moved) === observed) {
    io.fs.rmSync(aside, { force: true });
    return true;
  }
  // Not the one observed: back in place unless another lock is there now.
  try {
    if (moved.isDirectory()) io.fs.renameSync(aside, folder);
    else io.fs.linkSync(aside, folder);
  } catch (error) {
    if (!["EEXIST", "ENOTEMPTY", "ENOTDIR"].includes(errno(error) ?? ""))
      throw error;
  }
  io.fs.rmSync(aside, { force: true, recursive: true });
  return false;
}

function reclaim(folder: string, holding: Holding, io: LockIO, time: Budget) {
  const { leased } = holding;
  const stale = observedStale(folder, holding, io);
  if (!stale) return false;
  // Recheck under the same guard used for committing a staged write. The
  // first observation keeps contenders off the guard while the lease is live.
  const clear = () => {
    const current = observedStale(folder, holding, io);
    if (!current || (typeof current === "string" && current !== stale))
      return false;
    if (typeof current === "string" && current.startsWith("legacy:"))
      return removeLegacy(folder, current, io);
    if (typeof current === "string") {
      try {
        settle(io, () => io.fs.unlinkSync(current));
      } catch (error) {
        if (errno(error) !== "ENOENT") throw error;
      }
    }
    removeEmpty(folder, io);
    return true;
  };
  // An earlier nodrail's file is removed under the guard too: new nodrails
  // take turns there, and none can claim the folder while the file is in
  // its place, so only an earlier nodrail can replace it meanwhile.
  const legacy = typeof stale === "string" && stale.startsWith("legacy:");
  if (!leased && !legacy) return clear();
  try {
    return guarded(`${folder}.commit`, clear, io, { time });
  } catch (error) {
    if (error instanceof LocalLockBusy) return false;
    throw error;
  }
}

export class LocalLockBusy extends Error {}

/** The lock this process held is gone: never waited on, never retried. */
class Expired extends LocalLockBusy {}

/**
 * Runs `work` holding the process lock at `folder`: held while this
 * process lives, so one that dies holding it is taken back at once. With
 * `wait`, a lock another process holds is waited for that many
 * milliseconds; then `busy`, when given, says what was busy.
 */
export function withProcessLock<T>(
  folder: string,
  work: (lock: HeldLock) => T,
  io: LockIO = native,
  { wait = 0, busy }: { wait?: number; busy?: string } = {},
): T {
  const until = Date.now() + hookTurnWait(wait);
  for (;;) {
    try {
      return guarded(folder, work, io, {
        time: budget(settleMs),
        stale: PROCESS_LOCK_STALE_MS,
      });
    } catch (error) {
      if (!(error instanceof LocalLockBusy) || error instanceof Expired)
        throw error;
      if (Date.now() >= until)
        throw busy
          ? new LocalLockBusy(`${busy}: another nodrail holds ${folder}.`)
          : error;
      (io.pause ?? native.pause)(10 + Math.floor(Math.random() * 20));
    }
  }
}

/** Runs `work` under a process lock taken, and given back, within `time`. */
function guarded<T>(
  folder: string,
  work: (lock: HeldLock) => T,
  io: LockIO,
  { time, stale }: { time: Budget; stale?: number },
) {
  const lock = acquire(folder, { leased: false, stale }, io, time);
  try {
    return work({ fence: () => lock.fence() });
  } catch (error) {
    // Not the lock's own busy: `work` failed, and is never run again.
    if (error instanceof LocalLockBusy && !(error instanceof Expired))
      throw new Expired(error.message);
    throw error;
  } finally {
    lock.release();
  }
}

/** Whether a failed claim found the lock taken, rather than failing outright. */
const taken = (error: unknown, io: LockIO) =>
  ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EPERM", "EACCES"].includes(
    errno(error) ?? "",
  ) ||
  (errno(error) === "EBUSY" && pending(error, io));

/** Reclaims what's stale: "cleared", "held", or "pending" mid-deletion elsewhere. */
function tryReclaim(
  folder: string,
  holding: Holding,
  io: LockIO,
  time: Budget,
) {
  try {
    return reclaim(folder, holding, io, time) ? "cleared" : "held";
  } catch (error) {
    if (error instanceof Pending) return "pending";
    throw error;
  }
}

/** Moves the prepared folder into place, reclaiming what's stale; false when busy. */
function claim(
  prepared: string,
  folder: string,
  { holding, io, time }: { holding: Holding; io: LockIO; time: Budget },
) {
  for (let attempt = 0; attempt < 4;) {
    try {
      // Windows renames a folder over a file, which would replace an
      // earlier nodrail's lock file whether it holds or not: a file in
      // place is taken, as rename says elsewhere, and reclaimed only once stale.
      if (
        io.fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory() ===
        false
      )
        throw Object.assign(new Error(`${folder} is a lock file`), {
          code: "ENOTDIR",
        });
      io.fs.renameSync(prepared, folder);
      return true;
    } catch (error) {
      if (!taken(error, io)) throw error;
    }
    const outcome = tryReclaim(folder, holding, io, time);
    if (outcome === "held") return false;
    if (outcome === "cleared") attempt++;
    // Another contender is deleting part of the lock: look again once it
    // has finished, and report busy if it doesn't in time.
    else if (!wait(io, time)) return false;
  }
  return false;
}

/** The holder's own marker: checked and touched, or let go. */
function markerOf(marker: string, leased: boolean, io: LockIO) {
  const expired = () =>
    new Expired("The local write lock expired. Run the command again.");
  return {
    renew: (time: Budget) => {
      let state: fs.Stats | undefined;
      try {
        state = retrying(io, time, () =>
          io.fs.statSync(marker, { throwIfNoEntry: false }),
        );
      } catch (error) {
        if (error instanceof Pending) throw expired();
        throw error;
      }
      if (!state || (leased && Date.now() - state.mtimeMs >= leaseMs))
        throw expired();
      const now = new Date();
      try {
        retrying(io, time, () => io.fs.utimesSync(marker, now, now));
      } catch (error) {
        // Still fresh, as just checked: the next heartbeat renews it.
        if (!(error instanceof Pending)) throw error;
      }
    },
    /** Whether the marker is gone, so its folder may be removed. */
    remove: (time: Budget) => {
      try {
        retrying(io, time, () => io.fs.unlinkSync(marker));
        return true;
      } catch (error) {
        if (errno(error) === "ENOENT") return false;
        if (!(error instanceof Pending)) throw error;
        // A leased marker left behind expires with its lease, and the next
        // claim reclaims it. A process lock's marker counts as held for as
        // long as this process lives, so other nodrail processes are busy
        // until it exits: say so rather than leave them blocked unexplained.
        if (!leased)
          (io.warn ?? native.warn)(
            `nodrail could not release the lock at ${dirname(marker)}: Windows keeps its entry in use. Other nodrail processes will find it busy until this one exits.`,
          );
        return false;
      }
    },
  };
}

/** Atomic instance publication and renewal by a marker whose name is never reused. */
export function acquireLocalLock(
  folder: string,
  { leased = true, io = native }: { leased?: boolean; io?: LockIO } = {},
) {
  return acquire(folder, { leased }, io);
}

/**
 * Takes the lock. A process lock taken as one step of a larger operation
 * shares its `time`, for the claim and for the release.
 */
function acquire(
  folder: string,
  holding: Holding,
  io: LockIO,
  shared?: Budget,
) {
  const { leased } = holding;
  io.fs.mkdirSync(dirname(folder), { recursive: true, mode: 0o700 });
  const prepared = io.fs.mkdtempSync(`${folder}.claim-`);
  const name = markerName(process.pid, ownStart());
  io.fs.writeFileSync(join(prepared, name), "", { flag: "wx", mode: 0o600 });
  let acquired = false;
  try {
    acquired = claim(prepared, folder, {
      holding,
      io,
      time: shared ?? budget(settleMs),
    });
    if (!acquired)
      throw new LocalLockBusy(
        "Another nodrail is changing this project or machine. Try again when it has finished.",
      );
  } finally {
    if (!acquired)
      io.fs.rmSync(prepared, { recursive: true, force: true, maxRetries: 5 });
  }
  const marker = markerOf(join(folder, name), leased, io);
  const renew = () => marker.renew(budget(settleMs));

  const heartbeat = leased
    ? setInterval(() => {
        try {
          marker.renew(budget(heartbeatSettleMs));
        } catch {
          // The next operation will reject this expired instance.
        }
      }, 5_000).unref()
    : undefined;

  return {
    renew,
    commit<T>(write: () => T) {
      const time = budget(settleMs);
      return guarded(
        `${folder}.commit`,
        () => {
          marker.renew(time);
          return write();
        },
        io,
        { time },
      );
    },
    fence: () =>
      fenced(folder, () =>
        settle(io, () =>
          io.fs.statSync(join(folder, name), { throwIfNoEntry: false }),
        ),
      ),
    release() {
      clearInterval(heartbeat);
      if (marker.remove(shared ?? budget(settleMs))) removeEmpty(folder, io);
    },
    /**
     * Hands a process lock to another live process, such as one this one
     * started to carry on its work: it holds it from now, and gives it
     * back with `releaseHeldLock`.
     */
    handOver(pid: number) {
      clearInterval(heartbeat);
      // It was started just now: its start is about now.
      io.fs.renameSync(
        join(folder, name),
        join(folder, markerName(pid, Date.now())),
      );
    },
  };
}

/** Gives back what a lock handed to this process holds; nothing when it holds none. */
export function releaseHeldLock(folder: string, io: LockIO = native) {
  let names: string[];
  try {
    names = io.fs.readdirSync(folder);
  } catch {
    return;
  }
  const mine = names.filter((each) => each.startsWith(`${process.pid}-`));
  for (const each of mine) io.fs.rmSync(join(folder, each), { force: true });
  if (mine.length) removeEmpty(folder, io);
}
