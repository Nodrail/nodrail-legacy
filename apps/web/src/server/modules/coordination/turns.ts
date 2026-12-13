import "server-only";
import { AppError } from "@/server/db/context";
import { RequestTime } from "@/server/db/request-time";

// How many calls that run limits count may be decided at once in this
// process. Each waits for its limits' locks on a database connection, and a
// process has 10 (pg's default) for everything it serves. Without a cap,
// calls behind one stuck limit take them all, and a stop, a heartbeat and
// the console wait too. Calls past it wait here, on no connection.

const AT_ONCE = 6;
/** Of those, how many under one limit: a stuck one leaves turns for others. */
const AT_ONCE_PER_LIMIT = 3;

/**
 * How long a call that asks to start may take here, from its arrival. The
 * hook gives the whole check 3 s (ACCESS_TIMEOUT_MS), and past that takes
 * the control plane for unreachable. The rest is for the network: a new
 * connection and its request are about three round trips, so one of up to
 * some 260 ms still brings the answer in time.
 */
const CHECK_MS = 2_200;

type Waiting = { limits: readonly string[]; start: () => void };

let deciding = 0;
/** How many are decided now under each limit that has any. */
const under = new Map<string, number>();
const line = new Set<Waiting>();

/** Whether a call under these limits may be decided now. */
const room = (limits: readonly string[]) =>
  deciding < AT_ONCE &&
  limits.every((limit) => (under.get(limit) ?? 0) < AT_ONCE_PER_LIMIT);

function take(limits: readonly string[]) {
  deciding += 1;
  for (const limit of limits) under.set(limit, (under.get(limit) ?? 0) + 1);
}

/** Its turn passes on, to the first in line whose limits have room. */
function release(limits: readonly string[]) {
  deciding -= 1;
  for (const limit of limits) {
    const left = under.get(limit)! - 1;
    if (left) under.set(limit, left);
    else under.delete(limit);
  }
  for (const next of line)
    if (room(next.limits)) {
      line.delete(next);
      take(next.limits);
      next.start();
    }
}

/** What a call that can't be counted in time is told: the server did answer. */
export const limitBusy = () =>
  new AppError(
    "LIMIT_BUSY",
    "Run limits are being counted for other calls right now, so this call wasn't let in. Retry it.",
  );

/** The time a call that asks to start has, and what it is told past it. */
export const checkTime = (counted: boolean) =>
  new RequestTime(CHECK_MS, counted ? limitBusy : () => new AppError("BUSY"));

/**
 * A turn to decide one counted call under `limits`, in order of arrival, for
 * as long as its time lasts; what gives it back.
 */
export async function takeTurn(
  named: readonly string[],
  time: RequestTime,
): Promise<() => void> {
  const limits = [...new Set(named)];
  if (room(limits)) take(limits);
  else
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        line.delete(mine);
        reject(time.late());
      }, time.left());
      const mine: Waiting = {
        limits,
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      line.add(mine);
    });
  return () => release(limits);
}
