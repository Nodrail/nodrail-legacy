import "server-only";
import { AppError } from "@/server/db/context";

// How many calls a run limit counts may be decided at once in this process.
// Each waits for its limit's lock on a database connection, and a process
// has 10 (pg's default) for everything it serves. Without a cap, calls
// behind one stuck limit take them all, and a stop, a heartbeat and the
// console wait too. Calls past it wait here, on no connection.

const AT_ONCE = 6;
/** With the lock's own wait after it, still within the hook's 3 s. */
const TURN_WAIT_MS = 1_200;

let deciding = 0;
const line = new Set<() => void>();

function release() {
  const [next] = line;
  // The turn passes on: `deciding` stays as it is.
  if (next) next();
  else deciding -= 1;
}

/** What a call that can't be counted in time is told: the server did answer. */
export const limitBusy = () =>
  new AppError(
    "LIMIT_BUSY",
    "Run limits are being counted for other calls right now, so this call wasn't let in. Retry it.",
  );

/** A turn to decide one counted call, in order of arrival; what gives it back. */
export async function takeTurn(): Promise<() => void> {
  if (deciding < AT_ONCE) {
    deciding += 1;
    return release;
  }
  await new Promise<void>((resolve, reject) => {
    const mine = () => {
      clearTimeout(timer);
      line.delete(mine);
      resolve();
    };
    const timer = setTimeout(() => {
      line.delete(mine);
      reject(limitBusy());
    }, TURN_WAIT_MS);
    line.add(mine);
  });
  return release;
}
