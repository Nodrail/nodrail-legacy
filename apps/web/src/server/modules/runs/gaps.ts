import "server-only";
import {
  isUnstorable,
  UnstorableInput,
  type RuntimeContext,
} from "@/server/db/context";

// What a run misses: a step or a change that happened, and that the server
// refused because no row can hold it. It is never sent again, so without a
// mark the run would read as if it hadn't happened, and a gate could open on
// a review older than a change, or on a `pass` that a later `fail` replaced.

/** The next place in a run. Drawn after the run is locked, when it is. */
export const nextSeq = "nextval('nodrail.run_events')";

/** A NUL, or half of a character pair: text has no row with either. */
const ODD = /[\0\p{Surrogate}]/u;

/** Refuses input with such text anywhere, in a name or a value. */
export function requireWholeText(input: unknown) {
  let whole = true;
  JSON.stringify(input, (key, each: unknown) => {
    if (ODD.test(key) || (typeof each === "string" && ODD.test(each)))
      whole = false;
    return each;
  });
  if (!whole) throw new UnstorableInput();
}

/**
 * Marks that the run misses something here: `runEvents` then shows no start
 * before it. A run no one recorded yet has no review to undo, and one whose
 * key no row can hold never will.
 */
export async function markGap(context: RuntimeContext, key: string) {
  if (ODD.test(key)) return;
  await context.manager.query(
    `UPDATE nodrail.runs SET unrecorded_seq = ${nextSeq}
     WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
       AND key = $4`,
    [context.workspaceId, context.environmentId, context.installationId, key],
  );
}

/** Does `work`, or marks the run when no row can hold what it records. */
export async function orGap<T>(
  context: RuntimeContext,
  key: string,
  work: () => Promise<T>,
): Promise<T> {
  const { manager } = context;
  await manager.query("SAVEPOINT run_event");
  try {
    const result = await work();
    await manager.query("RELEASE SAVEPOINT run_event");
    return result;
  } catch (error) {
    if (!isUnstorable(error)) throw error;
    await manager.query("ROLLBACK TO SAVEPOINT run_event");
    await markGap(context, key);
    throw error instanceof UnstorableInput ? error : new UnstorableInput(error);
  }
}
