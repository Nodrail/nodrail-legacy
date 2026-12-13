import "server-only";
import { createHash } from "node:crypto";
import type { EntityManager } from "typeorm";
import type { RunGapDto } from "@/contracts/v1/runs";
import {
  AppError,
  isUnstorable,
  UnstorableInput,
  type RuntimeContext,
} from "@/server/db/context";

// What a run misses: a step or a call its machine reported and the server
// refused. It is never sent again, so the run is marked there, and reviews
// begun before the mark have to be done again (`runEvents`).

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
 * Refused reports a run remembers, so that one sent again marks it once: as
 * many as a machine's queue sends again together. Past that, the oldest
 * would mark it anew, which only asks for a review again.
 */
const REMEMBERED = 1000;

/** The run a report names, as it was sent, or null when that can't be read. */
function runKeyOf(report: unknown) {
  const key = (report as { run?: { key?: unknown } | null } | null)?.run?.key;
  return typeof key === "string" && !ODD.test(key) ? key : null;
}

/** A report's own number: the same one, sent again, has the same. */
const numberOf = (report: unknown) =>
  createHash("sha256")
    .update(JSON.stringify(report))
    .digest()
    .readBigInt64BE()
    .toString();

/**
 * Whether a refusal leaves something out of the run. `BUSY` doesn't: it is
 * sent again. Nor does a conflict: that call or step is already in, and the
 * first report of it stands.
 */
export const marksGap = (error: AppError) =>
  error.status < 500 && error.code !== "IDEMPOTENCY_CONFLICT";

/**
 * Marks the run of a refused report, once for each report. A run no one
 * recorded yet has no review to repeat.
 */
export async function markGap(
  { manager, workspaceId, environmentId, installationId }: RuntimeContext,
  report: unknown,
  code: string,
) {
  const key = runKeyOf(report);
  if (key === null) return;
  await manager.query(
    `UPDATE nodrail.runs
     SET unrecorded_seq = ${nextSeq}, unrecorded_at = clock_timestamp(),
         unrecorded_code = $5,
         unrecorded_items = ($6::bigint || unrecorded_items)[1:${REMEMBERED}]
     WHERE workspace_id = $1 AND environment_id = $2 AND installation_id = $3
       AND key = $4 AND NOT COALESCE($6::bigint = ANY(unrecorded_items), false)`,
    [workspaceId, environmentId, installationId, key, code, numberOf(report)],
  );
}

/**
 * Does `work`; when it is refused, undoes it and marks the run of each
 * report it was about. The refusal then commits the marks.
 */
export async function orGap<T>(
  context: RuntimeContext,
  reports: readonly unknown[],
  work: () => Promise<T>,
): Promise<T> {
  const { manager } = context;
  await manager.query("SAVEPOINT run_report");
  try {
    const result = await work();
    await manager.query("RELEASE SAVEPOINT run_report");
    return result;
  } catch (failure) {
    const error =
      isUnstorable(failure) && !(failure instanceof UnstorableInput)
        ? new UnstorableInput(failure)
        : failure;
    if (!(error instanceof AppError) || !marksGap(error)) throw error;
    await manager.query("ROLLBACK TO SAVEPOINT run_report");
    for (const report of reports) await markGap(context, report, error.code);
    error.commits = true;
    throw error;
  }
}

/** The latest report of a run that was refused, or null when none was. */
export async function gapOf(
  { manager, workspaceId }: { manager: EntityManager; workspaceId: string },
  runId: string,
): Promise<RunGapDto | null> {
  const [row]: { at: Date | null; code: string | null }[] = await manager.query(
    `SELECT unrecorded_at AS at, unrecorded_code AS code FROM nodrail.runs
     WHERE workspace_id = $1 AND id = $2`,
    [workspaceId, runId],
  );
  return row?.at && row.code
    ? { at: row.at.toISOString(), code: row.code }
    : null;
}
