// Which lease stores a hook counts its local run limits in: this clone's
// (`.git/nodrail/leases.json`), for limits across the project, and this
// machine's for the repository (`~/.nodrail/leases/<repository>/`), for
// limits across the machine (engine level 12). One admission takes its
// places in each and, refused by either, gives back what the other took.
import { existsSync } from "node:fs";
import type { RunLimit } from "./coordination-rules.ts";
import type { KeyLimitOf } from "./lease-carry.ts";
import {
  admitLeases,
  peekFull,
  releaseLeases,
  renewLeases,
  type FullLease,
  type LeaseClaim,
  type LeaseRelease,
} from "./lease-store.ts";
import {
  asSent,
  callFolder,
  isAway,
  machineLeaseDirectory,
  nodrailDirectory,
  realPath,
  type Environment,
} from "./run-key.ts";

/** A lease store, and whether it is this machine's rather than this clone's. */
export type LeaseStore = { directory: string; machine: boolean };

const onMachine = (limit: Pick<RunLimit, "across">) =>
  limit.across === "machine";

/**
 * This clone's store, and this machine's when a limit counts across it
 * (`machine`), or, with `existing`, when it was ever written. A folder
 * outside git has no machine store: a limit across the machine can't name
 * the repository there, so it can't be counted.
 */
export function leaseStores(
  cwd: string,
  env: Environment,
  machine: boolean | "existing",
): LeaseStore[] {
  const stores: LeaseStore[] = [
    { directory: nodrailDirectory(cwd, env), machine: false },
  ];
  if (!machine) return stores;
  const directory = machineLeaseDirectory(cwd, env);
  if (machine === "existing")
    return directory && existsSync(directory)
      ? [...stores, { directory, machine: true }]
      : stores;
  if (!directory)
    throw new Error(
      "this folder isn't in a Git repository, so a limit across this machine can't tell which repository it counts",
    );
  return [...stores, { directory, machine: true }];
}

/**
 * The event as it is counted in its session's project and, when the call runs
 * in another lease store, as it is counted there: a place taken in either
 * holds, so neither the folder a call names nor where its session is gets it
 * past a limit that is full in the other.
 */
export function countedAt(event: Record<string, unknown>, env: Environment) {
  if (!isAway(event)) return [event];
  const sent = asSent(event);
  const store = (each: Record<string, unknown>) =>
    realPath(nodrailDirectory(callFolder(each), env));
  return store(event) === store(sent) ? [event] : [event, sent];
}

/** `countedAt`, where a place that can't be found is refused as it is counted. */
export function placesOf(event: Record<string, unknown>, env: Environment) {
  try {
    return countedAt(event, env);
  } catch {
    return [event];
  }
}

/** A release in each place the event is counted; across the machine, in its project only. */
export function releaseAt(
  event: Record<string, unknown>,
  env: Environment,
  machine: boolean | "existing",
  release: (stores: LeaseStore[]) => void,
) {
  for (const [at, counted] of countedAt(event, env).entries())
    release(leaseStores(callFolder(counted), env, at === 0 && machine));
}

/** Whether a document's local limits count across this machine. */
export const countsOnMachine = (limits: readonly RunLimit[]) =>
  limits.some(onMachine);

type Across = {
  session: string;
  run: string;
  now: Date;
  attempt: string;
  /** The subagent making the call, if not the main agent. */
  agent?: string;
  /** How long each store's lock may be waited for. */
  lockWait?: number;
  claims: (LeaseClaim & { of: RunLimit })[];
  /** Limits that hold a session's place (not per call), each in its store. */
  counted: RunLimit[];
  stopped: (run: string) => boolean;
  keyLimits: readonly KeyLimitOf[];
};

/**
 * One call's admission in every store its limits count in: the limits
 * full for it, and whether it took a place. Refused in one store (a limit
 * that denies is full), it gives back what this attempt took in the others,
 * so a call refused takes nothing anywhere.
 */
export function admitAcross(stores: LeaseStore[], input: Across) {
  const full: FullLease[] = [];
  const took: string[] = [];
  const giveBack = () => {
    for (const directory of took)
      try {
        releaseLeases(directory, { attempt: input.attempt });
      } catch {
        // Missed: the place runs out with its lease.
      }
  };
  try {
    admitEach(stores, input, { full, took });
  } catch (error) {
    // A store that can't be read or written refuses the call: what the
    // stores before it took for this attempt goes back.
    giveBack();
    throw error;
  }
  const refused = full.some(({ limit }) => limit.mode !== "warn");
  if (refused) giveBack();
  return { full, created: took.length > 0 && !refused };
}

/** What one store is asked for this call, or null when it counts none of it. */
function storeInput(store: LeaseStore, input: Across) {
  const mine = (limit: RunLimit) => onMachine(limit) === store.machine;
  const claims = input.claims.filter(({ of }) => mine(of));
  const counted = input.counted.filter(mine).map((limit) => limit.id);
  if (store.machine && !claims.length && !counted.length) return null;
  return {
    session: input.session,
    run: input.run,
    now: input.now,
    claims,
    counted,
    attempt: input.attempt,
    agent: input.agent,
    stopped: input.stopped,
    lockWait: input.lockWait,
    // Leases an earlier nodrail kept are only ever this clone's.
    ...(store.machine ? {} : { keyLimits: input.keyLimits }),
  };
}

function admitEach(
  stores: LeaseStore[],
  input: Across,
  { full, took }: { full: FullLease[]; took: string[] },
) {
  for (const store of stores) {
    const asked = storeInput(store, input);
    if (!asked) continue;
    const result = admitLeases(store.directory, asked);
    full.push(...result.full);
    if (result.created) took.push(store.directory);
  }
}

/**
 * The limits full for this call in every store, read without a lock and
 * changing nothing: whether a waiting call should try its admission again.
 */
export function peekAcross(stores: LeaseStore[], input: Across) {
  return stores.flatMap((store) => {
    const asked = storeInput(store, input);
    return asked ? peekFull(store.directory, asked) : [];
  });
}

/** Gives back in every store; the first error is thrown once all were tried. */
export function releaseAcross(
  stores: LeaseStore[],
  release: LeaseRelease,
  keyLimits?: readonly KeyLimitOf[],
) {
  let failed: unknown = null;
  for (const store of stores)
    try {
      releaseLeases(
        store.directory,
        release,
        store.machine ? undefined : keyLimits,
      );
    } catch (error) {
      failed ??= error;
    }
  if (failed) throw failed;
}

/** Renews a session's places in every store. Best effort. */
export function renewAcross(
  stores: LeaseStore[],
  session: string,
  now: Date,
  keyLimits?: readonly KeyLimitOf[],
) {
  for (const store of stores)
    try {
      renewLeases(
        store.directory,
        session,
        now,
        store.machine ? undefined : keyLimits,
      );
    } catch {
      // One renewal missed: a lease runs out only after a long silence.
    }
}
