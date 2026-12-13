// `@nodrail/sdk/ledger`: the local run ledger as the hooks use it,
// for the CLI and mediated connectors. Write only under `withRunLock`, so a
// hook deciding the next call in the same run sees what was written; and
// numeric budgets (reserve, settle, reconcile) and local evidence. Node only.
import {
  mediatedSettlement,
  type MediatedSettlement,
} from "./budget-ledger.ts";
import { readRun, record } from "./ledger.ts";

export {
  MAX_EVENTS,
  ledgerDirectory,
  readRun,
  readRuns,
  readWholeRun,
  record,
  runFile,
  runKey,
  withRunLock,
  type Environment,
} from "./ledger.ts";
export {
  checksDirectory,
  currentBranch,
  git,
  machineLeaseDirectory,
  nodrailDirectory,
} from "./run-key.ts";
export {
  reviewable,
  reviewableAddress,
  reviewableLine,
  reviewableLines,
  visible,
  visibleLines,
} from "./terminal-text.ts";
export { LEASE_REF, releaseLeases } from "./lease-store.ts";
export { reportsStanding, type ReportsStanding } from "./decision-queue.ts";
export { leaseStores, releaseAcross } from "./lease-stores.ts";
export { MAX_WAITS } from "./record-wait.ts";
export { listLeases } from "./lease-list.ts";
export { callDurations, median, type CallDuration } from "./lease-durations.ts";
export { releaseAttempt, startRefusal } from "./job-limits.ts";
export { sameAttempt } from "./run-lifecycle.ts";
export { attemptGuard } from "./job-guard.ts";
export {
  currentKeys,
  currentPins,
  keyProblems,
  reportedKeys,
} from "./hook-keys.ts";
export { keyMismatch } from "./key-mismatch.ts";
export { stepKeys } from "./step-keys.ts";
export {
  lifecycleItem,
  lifecycleReporter,
  type AttemptOf,
  type JobRunner,
  type LifecycleReporter,
} from "./lifecycle-report.ts";
export { pinKey, pinnedKey, pinnedKeys, type RunKey } from "./run-keys.ts";
export { queryRuns, type QueryContext } from "./step-reducer.ts";
export {
  covers,
  earlierDelivery,
  explainLimit,
  holds,
  limitState,
  mediatedSettlement,
  openKeys,
  reconcile,
  reservationsFor,
  settle,
  settlements,
  type BudgetAuthority,
  type BudgetCall,
  type LimitState,
  type MediatedSettlement,
  type Settlement,
} from "./budget-ledger.ts";
export {
  MAX_STOP_REASON,
  latestStop,
  pendingGuardStop,
  resumeInLedger,
  stopInLedger,
  stopReason,
  stopRefusal,
  type RunResumed,
  type RunStopped,
  type StopChange,
} from "./run-stop.ts";
export {
  dayWindow,
  isTimeZone,
  localDate,
  type DayWindow,
} from "./budget-windows.ts";
export {
  CHECK_PRODUCER,
  EVIDENCE_RUN_PRODUCER,
  evidenceDirectory,
  evidenceEvent,
  evidenceFile,
  readEvidence,
  recordEvidence,
  type EvidenceEvent,
} from "./evidence.ts";
export {
  fetchEvidenceStatus,
  readRemoteConfig,
  remoteStatuses,
  POSITIVE_CACHE_MS,
  REMOTE_TIMEOUT_MS,
  type RemoteAsk,
  type RemoteConfig,
} from "./evidence-remote.ts";
export {
  describeEvidence,
  evidenceShortfall,
  localOnly,
  pinnedProducer,
  type EvidenceReader,
  type RemoteStatus,
} from "./run-evidence.ts";

/**
 * Settles a mediated call's budget reservation and records what it measured
 * (the connector's `BudgetSettler`): succeeded is consumed, failed and
 * not-called are released, unknown stays counted. Call it holding the
 * run's lock, right after the call is recorded. Returns what it wrote.
 */
export function settleMediatedCall(
  directory: string,
  run: string,
  call: MediatedSettlement,
  now: Date = new Date(),
) {
  const written = mediatedSettlement(
    readRun(directory, run),
    call,
    now.toISOString(),
  );
  for (const event of written) record(directory, run, event);
  return written;
}
