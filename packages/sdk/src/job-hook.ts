// A job's session as its hook knows it. `nodrail job run` names the job
// (NODRAIL_JOB), its run (NODRAIL_RUN) and gives the session a random
// token (NODRAIL_JOB_TOKEN) whose digest it records in the attempt's
// `run.started`. The hook treats the session as the job's only while that
// attempt is still running in the ledger, which agents can't write (the
// setup guard keeps it from them): the environment alone proves nothing.
// It then records the session as the attempt's (`run.session`) and a call
// a full run limit refused (`run.limited`).
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { nonEmptyText } from "./actions.ts";
import { DENIAL_ID } from "./host-denial.ts";
import { JOB_TOKEN, jobSession } from "./job-brief.ts";
import { readRun, record, runFile, withRunLock } from "./ledger.ts";
import type { LocalHookOptions } from "./local-hook.ts";
import { callFolder, ledgerDirectory, type Environment } from "./run-key.ts";
import { sameAttempt } from "./run-lifecycle.ts";
import type { RunEvent } from "./runs.ts";
import { sessionRef } from "./session-ref.ts";

/** The attempt a job's session belongs to. */
export type JobAttempt = {
  directory: string;
  run: string;
  invocation: string | undefined;
  attempt: number;
  session: string | null;
  /** The setup files its session may change, as its `run.started` lists them. */
  changes: string[];
  /** The protected files' digest as it started, with `changes` (job-guard.ts). */
  guarded: string | null;
};

const tokenDigest = (token: string) =>
  createHash("sha256").update(token, "utf8").digest("hex");

/**
 * The attempt still running whose token the session carries, or null: its
 * `run.started` names the job and the token's digest, its deadline hasn't
 * passed, and no `run.finished` ended it.
 */
export function runningAttempt(
  events: readonly RunEvent[],
  env: Environment,
  now: Date,
) {
  const job = jobSession(env);
  const token = env[JOB_TOKEN];
  if (job === null || !token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const digest = tokenDigest(token);
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== "run.started" || event.token !== digest) continue;
    if (event.job !== job) return null;
    // Past its deadline the runner has ended it, or was killed: an orphaned
    // host gets no allow. A start with no deadline proves nothing either.
    if (!event.deadline || Date.parse(event.deadline) < now.getTime())
      return null;
    const ended = events
      .slice(index + 1)
      .some((each) => each.type === "run.finished" && sameAttempt(each, event));
    return ended ? null : event;
  }
  return null;
}

/**
 * The job's attempt this hook's session belongs to, or null when it is no
 * job's (or the ledger can't say). A session seen for the first time is
 * recorded as the attempt's.
 */
export function jobContext(
  stdin: string,
  env: Environment,
  now: Date,
): JobAttempt | null {
  const run = env.NODRAIL_RUN;
  if (!run || jobSession(env) === null) return null;
  let event: Record<string, unknown> = {};
  try {
    event = (JSON.parse(stdin) as Record<string, unknown> | null) ?? {};
  } catch {
    // Not an event: the run's own reading still holds.
  }
  const id = nonEmptyText(event.session_id);
  const session = id ? sessionRef(id).slice(0, 12) : null;
  try {
    const directory = ledgerDirectory(callFolder(event), env);
    if (!existsSync(runFile(directory, run))) return null;
    return withRunLock(directory, run, () => {
      const events = readRun(directory, run);
      const started = runningAttempt(events, env, now);
      if (!started) return null;
      const known = events.some(
        (each) =>
          each.type === "run.session" &&
          each.session === session &&
          sameAttempt(each, started),
      );
      if (session && !known)
        record(directory, run, {
          type: "run.session",
          at: now.toISOString(),
          ...(started.invocation ? { invocation: started.invocation } : {}),
          attempt: started.attempt,
          session,
        });
      const { invocation, attempt } = started;
      const changes = started.changes ?? [];
      const guarded = started.guarded ?? null;
      return { directory, run, invocation, attempt, session, changes, guarded };
    });
  } catch {
    return null;
  }
}

/**
 * A job's call refused for a full run limit, told in the attempt's run, so
 * `nodrail job run` ends that attempt refused, whatever the host's exit
 * code. Best effort: the call is refused either way.
 */
export function limitedJob(
  options: Pick<LocalHookOptions, "accessDenial" | "now" | "jobAttempt">,
) {
  const denial = options.accessDenial;
  const job = options.jobAttempt;
  if (!job || denial?.kind !== "run_limit" || !DENIAL_ID.test(denial.id))
    return;
  try {
    withRunLock(job.directory, job.run, () =>
      record(job.directory, job.run, {
        type: "run.limited",
        at: options.now.toISOString(),
        limit: denial.id,
        ...(job.invocation ? { invocation: job.invocation } : {}),
        attempt: job.attempt,
        ...(job.session ? { session: job.session } : {}),
      }),
    );
  } catch {
    // Unrecorded, the attempt ends as its host does; the call was refused.
  }
}
