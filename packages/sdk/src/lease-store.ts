// The run limits a hook counts without a control plane: one lease store per
// Git clone (the shared git folder, so every worktree sees it; never
// committed), keyed by limit and value. A lease is held by a session (a
// limit that counts sessions or runs) or by one of its dispatches (one that
// counts dispatches). One renewal policy for all: each sign of life renews
// the session's leases, rewriting them at most once a RENEW_SECONDS. A
// session's lease holds until ACTIVE_LEASE_SECONDS after its last sign of
// life; a dispatch's, which ends explicitly, until DISPATCH_LEASE_SECONDS,
// only as a backstop for a crash. What ends sooner gives its lease back: a dispatch's
// outcome, its session's turn or end, a session refused or moved to
// another value, a run stopped (`nodrail stop`). Changed under one lock and
// written whole (temporary file, then rename), so a reader never sees half
// a store; values and session ids are kept only as digests.
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { z } from "zod";
import { type RunLimitCount } from "./coordination-rules.ts";
import { carryOver, leasesToCarry, type KeyLimitOf } from "./lease-carry.ts";
import { keepDurations } from "./lease-durations.ts";
import { LOCK_WAIT_MS } from "./ledger.ts";
import { LockTakenOver } from "./lock-holder.ts";
import { withProcessLock } from "./local-lock.ts";
import { OPEN_MS, openElsewhere, retryWhileOpen } from "./replace-file.ts";
import { sessionRef } from "./session-ref.ts";
import { writeWhole } from "./write-whole.ts";
import {
  LEASE_REF,
  digest,
  fileOf,
  current,
  entryShape,
  storeShape,
  MAX_LEASES,
  seenOf,
  BUSY,
  type Lease,
} from "./lease-entry.ts";
export {
  LEASE_REF,
  type Lease,
  digest,
  fileOf,
  leaseRef,
  leaseExpiry,
  current,
} from "./lease-entry.ts";

/** How often a sign of life rewrites a session's leases. */
export const RENEW_SECONDS = 60;

export function read(file: string): Lease[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // A store that can't be read is never taken for an empty one.
  try {
    return storeShape.parse(JSON.parse(text)).leases;
  } catch (error) {
    const why =
      error instanceof z.ZodError
        ? (error.issues[0]?.message ?? "unexpected content")
        : (error as Error).message;
    throw new Error(
      `The run limit leases in ${file} can't be read (${why}). Delete that file to start afresh: what it held is then free at once.`,
    );
  }
}

/** Which store file is in place: none, or its inode, last change and size. */
const identity = (file: string) => {
  const state = statSync(file, { throwIfNoEntry: false });
  return state ? `${state.ino}:${state.mtimeMs}:${state.size}` : "none";
};

/**
 * Writes the store whole, fenced: only while this process still holds the
 * lock and the store is the one it read, so a writer that stalled past the
 * lock's cap never replaces what the one that took over wrote.
 */
function write(
  file: string,
  leases: Lease[],
  fence: () => void,
  openMs?: number,
) {
  const replace = (step: () => void) =>
    retryWhileOpen(() => {
      fence();
      step();
    }, openMs);
  if (!leases.length) return replace(() => rmSync(file, { force: true }));
  writeWhole(file, JSON.stringify({ leases }), replace);
}

/**
 * Changes the store under its lock: `change` returns the leases to keep, or
 * null for none changed, and those whose call ended, whose time is kept.
 * What an earlier nodrail kept is carried in first.
 */
function changing<T>(
  directory: string,
  change: (leases: Lease[]) => {
    leases: Lease[] | null;
    result: T;
    ended?: Lease[];
  },
  keyLimits?: readonly KeyLimitOf[],
  {
    lockWait = LOCK_WAIT_MS,
    openMs,
  }: { lockWait?: number; openMs?: number } = {},
) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = fileOf(directory);
  return withProcessLock(
    `${file}.lock`,
    (lock) => {
      const readAt = identity(file);
      const fence = () => {
        lock.fence();
        if (identity(file) !== readAt)
          throw new LockTakenOver(
            `${file} changed while this nodrail was stalled, so nothing was written. Retry.`,
          );
      };
      const carried = leasesToCarry(directory)
        ? carryOver(directory, keyLimits).flatMap((lease) => {
            const valid = entryShape.safeParse(lease);
            return valid.success ? [valid.data] : [];
          })
        : [];
      const stored = [...read(file), ...carried];
      const { leases, result, ended } = change(stored);
      if (leases) write(file, leases, fence, openMs);
      else if (carried.length) write(file, stored, fence, openMs);
      if (ended?.length) keepDurations(directory, ended, new Date());
      return result;
    },
    undefined,
    { wait: lockWait, busy: BUSY },
  );
}

/** A limit as the store counts it. */
export type LeaseLimit = {
  id: string;
  max: number;
  mode?: "warn";
  count: RunLimitCount;
};

/**
 * One limit a call is counted under: its value, and for a dispatch its tool
 * call and the digest an earlier nodrail grouped it by (lease-carry.ts).
 */
export type LeaseClaim = {
  limit: LeaseLimit;
  value: string;
  call?: string;
  legacy?: string;
};

/** A limit full for this call, with the oldest lease that fills it. */
export type FullLease = { limit: LeaseLimit; active: number; holder: Lease };

type Admitting = {
  session: string;
  run: string;
  now: Date;
  claims: readonly LeaseClaim[];
  /**
   * Limits counted here that count sessions or runs: a session holds a
   * lease in each only on the value it claims now, so one whose value
   * moved, or whose run has none, gives the old one back.
   */
  counted: readonly string[];
  attempt?: string;
  /** The subagent making this call (its host agent id), if not the main agent. */
  agent?: string;
  /** Whether a lease's run was stopped: it has let go. */
  stopped?: (run: string) => boolean;
  /** The limits counted per key here, to carry an earlier nodrail's leases. */
  keyLimits?: readonly KeyLimitOf[];
  /** How long to wait for the store's lock: what the hook's budget has left. */
  lockWait?: number;
};

/** What fills one claim's (limit, value) ahead of this call. */
function standing(leases: Lease[], claim: LeaseClaim, mine: Mine) {
  const value = digest(claim.value);
  // Places held per tool call: a dispatch's, or a counted call's.
  const dispatches =
    claim.limit.count === "dispatches" || claim.limit.count === "calls";
  const held = leases
    .filter(
      (lease) =>
        lease.limit === claim.limit.id &&
        (lease.value === value || lease.value === claim.legacy) &&
        (lease.call !== undefined) === dispatches,
    )
    .sort((a, b) => a.started_at.localeCompare(b.started_at));
  const unitOf = (lease: Lease) =>
    dispatches
      ? lease.call!
      : claim.limit.count === "runs"
        ? lease.run
        : lease.session;
  const own = dispatches
    ? digest(claim.call ?? "")
    : claim.limit.count === "runs"
      ? mine.run
      : mine.session;
  // A session's own lease is matched by its session first: one whose run
  // key changed keeps its place, and is never ahead of itself.
  const mineHeld = dispatches
    ? undefined
    : held.find((lease) => lease.session === mine.session);
  const units: { unit: string; lease: Lease; index: number }[] = [];
  held.forEach((lease, index) => {
    if (lease === mineHeld) return;
    if (!units.some((each) => each.unit === unitOf(lease)))
      units.push({ unit: unitOf(lease), lease, index });
  });
  let at = units.findIndex((each) => each.unit === own);
  if (mineHeld) {
    const place = held.indexOf(mineHeld);
    const later = units.findIndex((each) => each.index > place);
    const byOrder = later < 0 ? units.length : later;
    at = at < 0 ? byOrder : Math.min(at, byOrder);
  }
  const ahead = at < 0 ? units : units.slice(0, at);
  const ownLease = held.find(
    (lease) =>
      lease.session === mine.session &&
      (dispatches ? lease.call === own : true),
  );
  return { value, ahead, ownLease };
}

type Mine = { session: string; run: string };

/**
 * How the leases that still hold fill each claim ahead of `mine`, and the
 * limits full for it: the one count an admission and `fullFor` make.
 */
function counting(
  stored: Lease[],
  input: Pick<Admitting, "now" | "claims" | "stopped">,
  mine: Mine,
) {
  const claimed = new Set(
    input.claims.map((claim) => `${claim.limit.id}\n${digest(claim.value)}`),
  );
  // A run stopped elsewhere has let go; only the values claimed are asked.
  const live = stored.filter(
    (lease) =>
      current(lease, input.now) &&
      (lease.session === mine.session ||
        !claimed.has(`${lease.limit}\n${lease.value}`) ||
        !input.stopped?.(lease.run)),
  );
  const claims = input.claims.map((claim) => ({
    claim,
    ...standing(live, claim, mine),
  }));
  const full: FullLease[] = claims.flatMap(({ claim, ahead }) =>
    ahead.length >= claim.limit.max
      ? [{ limit: claim.limit, active: ahead.length, holder: ahead[0]!.lease }]
      : [],
  );
  return { claimed, live, claims, full };
}

/**
 * The limits a session about to start on `run` would find full, counted as
 * its admission will count them, from the store as it is: read only, with
 * no lock, so the admission still decides.
 */
export function fullFor(
  directory: string,
  input: Pick<Admitting, "run" | "now" | "claims" | "stopped">,
): FullLease[] {
  // A session not started yet holds nothing: no lease has its ref.
  const mine: Mine = { session: "", run: input.run };
  return counting(read(fileOf(directory)), input, mine).full;
}

/**
 * The store after this call's admission: the leases kept, the limits full
 * for it, and whether it took a lease. A call among the first `max` holders
 * of a value keeps its place; a new one takes one when no limit that denies
 * is full (one that only warns lets it in, counted). A refused session
 * holds no session lease at all: it does no work. Its dispatches stay
 * until they end.
 */
function admitted(stored: Lease[], input: Admitting) {
  const { now } = input;
  const mine: Mine = { session: sessionRef(input.session), run: input.run };
  const { claimed, live, claims, full } = counting(stored, input, mine);
  const denies = full.filter(({ limit }) => limit.mode !== "warn");
  const refused = denies.length > 0;
  // Refused for its session (not one dispatch): it holds no place at all.
  const sessionRefused = denies.some(
    ({ limit }) => limit.count !== "dispatches" && limit.count !== "calls",
  );
  const counted = new Set(input.counted);
  const at = now.toISOString();
  const due = (lease: Lease) =>
    seenOf(lease) + RENEW_SECONDS * 1000 <= now.getTime();
  let changed = live.length !== stored.length;
  const leases = live.flatMap((lease) => {
    if (lease.session !== mine.session) return [lease];
    if (lease.call === undefined) {
      const kept =
        !sessionRefused &&
        (!counted.has(lease.limit) ||
          claimed.has(`${lease.limit}\n${lease.value}`));
      if (!kept) {
        changed = true;
        return [];
      }
    }
    // A call's lease is never renewed: it runs out CALL_LEASE_SECONDS after
    // its call started, whatever else its session does meanwhile.
    if (lease.kind === "call" || !due(lease)) return [lease];
    changed = true;
    return [{ ...lease, run: lease.call ? lease.run : input.run, seen_at: at }];
  });
  let created = false;
  if (!refused)
    for (const { claim, value, ownLease } of claims) {
      if (ownLease) continue;
      created = true;
      leases.push({
        limit: claim.limit.id,
        value,
        session: mine.session,
        run: input.run,
        ...(claim.call ? { call: digest(claim.call) } : {}),
        ...(claim.limit.count === "calls" ? { kind: "call" as const } : {}),
        ...(claim.limit.count === "calls" && input.agent
          ? { agent: digest(input.agent) }
          : {}),
        ...(input.attempt ? { attempt: digest(input.attempt) } : {}),
        started_at: at,
        seen_at: at,
      });
    }
  if (leases.length > MAX_LEASES)
    throw new Error("The run limit lease store is full.");
  return { leases: changed || created ? leases : null, full, created };
}

/**
 * Takes, renews or gives back this call's leases under every limit it is
 * counted by, and names the limits that are full for it. Read without the
 * lock first, as the store is only ever replaced whole: a call that changes
 * nothing (it holds its places, and renewed them lately) takes no lock.
 */
export function admitLeases(directory: string, input: Admitting) {
  let unlocked: ReturnType<typeof admitted> | null = null;
  try {
    if (!leasesToCarry(directory))
      unlocked = admitted(read(fileOf(directory)), input);
  } catch {
    // Unreadable without the lock: the locked read below says why.
  }
  if (unlocked && !unlocked.leases)
    return { full: unlocked.full, created: false };
  return changing(
    directory,
    (stored) => {
      const { leases, full, created } = admitted(stored, input);
      return { leases, result: { full, created } };
    },
    input.keyLimits,
    { lockWait: input.lockWait },
  );
}

/**
 * The limits full for this call as the store stands, read without the lock
 * and changing nothing: what a waiting call looks at between admissions.
 */
export const peekFull = (directory: string, input: Admitting) =>
  admitted(read(fileOf(directory)), input).full;

/**
 * A sign of life of a session: its leases are renewed, so they don't
 * expire while it works. Best effort, and no lock at all when nothing is
 * due.
 */
export function renewLeases(
  directory: string,
  sessionId: string,
  now: Date,
  keyLimits?: readonly KeyLimitOf[],
): number {
  const session = sessionRef(sessionId);
  // A call's lease is never renewed (see admitted).
  const renews = (lease: Lease) =>
    lease.session === session && lease.kind !== "call";
  const due = (leases: Lease[]) =>
    leases.some(
      (lease) =>
        renews(lease) && seenOf(lease) + RENEW_SECONDS * 1000 <= now.getTime(),
    );
  try {
    if (!leasesToCarry(directory) && !due(read(fileOf(directory)))) return 0;
  } catch {
    // Unreadable without the lock: the locked read below says why.
  }
  return changing(
    directory,
    (leases) => {
      if (!due(leases)) return { leases: null, result: 0 };
      const at = now.toISOString();
      const mine = leases.filter(renews).length;
      return {
        leases: leases.map((lease) =>
          renews(lease) ? { ...lease, seen_at: at } : lease,
        ),
        result: mine,
      };
    },
    keyLimits,
  );
}

/**
 * Busy on every try: a hook that holds the lock this long is stuck. Open in
 * another program on every try: something other than a hook reads the store,
 * or it can't be written at all. The tries share the time one write has.
 */
const RELEASE_TRIES = 3;

/**
 * What to give back: a session's (by id or short ref); with `dispatches`,
 * only what its main agent's tool calls hold, as its turn ends, and with
 * `keepCalls` not what a limit that counts calls holds; a subagent's calls, as it stops; a dispatch's; or an admission's.
 */
export type LeaseRelease =
  | { session: string; dispatches?: boolean; keepCalls?: boolean }
  | { session: string; agent: string }
  | { run: string }
  | { session: string; call: string }
  | { attempt: string };

function matcher(release: LeaseRelease) {
  if ("attempt" in release) {
    const attempt = digest(release.attempt);
    return (lease: Lease) => lease.attempt === attempt;
  }
  if ("run" in release) return (lease: Lease) => lease.run === release.run;
  const byRef = LEASE_REF.test(release.session);
  const session = byRef ? release.session : sessionRef(release.session);
  const mine = (lease: Lease) =>
    byRef ? lease.session.startsWith(session) : lease.session === session;
  if ("call" in release) {
    const call = digest(release.call);
    return (lease: Lease) => mine(lease) && lease.call === call;
  }
  if ("agent" in release) {
    const agent = digest(release.agent);
    return (lease: Lease) => mine(lease) && lease.agent === agent;
  }
  return (lease: Lease) =>
    mine(lease) &&
    (!release.dispatches ||
      (lease.call !== undefined && lease.agent === undefined)) &&
    !(release.keepCalls && lease.kind === "call");
}

/**
 * Gives leases back now, rather than when they run out; how many. A release
 * that finds the store busy, or open elsewhere, tries again with the lock
 * given up between, as a missed one keeps its place counted until it expires.
 */
export function releaseLeases(
  directory: string,
  release: LeaseRelease,
  keyLimits?: readonly KeyLimitOf[],
) {
  const drop = matcher(release);
  try {
    if (!leasesToCarry(directory) && !read(fileOf(directory)).some(drop))
      return 0;
  } catch {
    // Unreadable without the lock: the locked read below says why.
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return changing(
        directory,
        (leases) => {
          const kept = leases.filter((lease) => !drop(lease));
          return {
            leases: kept.length === leases.length ? null : kept,
            result: leases.length - kept.length,
            // Only an outcome says how long a call took.
            ...("call" in release ? { ended: leases.filter(drop) } : {}),
          };
        },
        keyLimits,
        { openMs: OPEN_MS / RELEASE_TRIES },
      );
    } catch (error) {
      if (
        attempt >= RELEASE_TRIES ||
        !(
          error instanceof LockTakenOver ||
          openElsewhere(error) ||
          (error as Error).message.startsWith(BUSY)
        )
      )
        throw error;
    }
  }
}
