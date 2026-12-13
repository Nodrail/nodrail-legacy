import "server-only";
import {
  ACTIVE_LEASE_SECONDS,
  DISPATCH_LEASE_SECONDS,
  type CallsEnded,
  type HeartbeatEvent,
} from "@/contracts/v1/coordination";
import type { RuntimeContext } from "@/server/db/context";
import { flagIdle } from "./idle";
import { connectedRun, hostOf, leaseEnd, runRefOf } from "./refs";

export type Beat = {
  /** The run's key, as the hook computes it. */
  run: string;
  /** The session id's digest. */
  session: string;
  event?: HeartbeatEvent;
  /** The access check's call key, which names the host. */
  call?: string;
  /** The run's shared keys (`{issue: "ENG-123"}`), as the hook said. */
  keys?: Record<string, string>;
  /** A dispatch's brief fields that limits count by, as digests, by path. */
  brief?: Record<string, string>;
  /** The call starts a dispatch a limit counts. */
  dispatch?: boolean;
  /** A SessionStart that resumes the session in a new process. */
  resume?: boolean;
  /** The ids of the limits that count calls this one matches; none: []. */
  calls?: string[];
  /** The subagent the event is of, hashed; none for the main agent. */
  subagent?: string;
  /** What the event ends of the calls its session holds. */
  ended?: CallsEnded;
};

/**
 * What a live session's beat extends: its run's path locks and the
 * dispatches it holds. By the parameters of the statement it opens.
 */
const KEPT_WITH_IT = `
  WITH locks AS (
    UPDATE nodrail.path_locks SET expires_at = ${leaseEnd(ACTIVE_LEASE_SECONDS)}
    WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $7
      AND expires_at > clock_timestamp()
  ), dispatches AS (
    UPDATE nodrail.active_dispatches
    SET lease_expires_at = ${leaseEnd(DISPATCH_LEASE_SECONDS)}
    WHERE workspace_id = $1 AND installation_id = $3 AND session_ref = $6
      AND lease_expires_at > clock_timestamp()
  )`;

/**
 * One sign of life from a session: it is active for another lease from
 * now, and so is each dispatch it holds. A PreToolUse is a tool call, and
 * its outcome one too, which also clear the idle flag; any other beat (a
 * start, a prompt, a notice, a stop) records the flag when the session is
 * idle by then (reads decide idle from the clock, idle.ts); a SessionEnd
 * ends it, and when no other session works in the run, its path locks are
 * given back at once rather than at lease expiry. A session that comes
 * back after it ended starts again: it queues behind the ones live now.
 * Its keys are the run's, for the names the hook sent now: one it no longer
 * has counts no more, as on the machine.
 */
export async function heartbeat(context: RuntimeContext, beat: Beat) {
  const { manager, workspaceId, environmentId, installationId } = context;
  const runRef = runRefOf(beat.run);
  const runId = await connectedRun(context, beat.run);
  const called =
    beat.event === "PreToolUse" ||
    beat.event === "PostToolUse" ||
    beat.event === "PostToolUseFailure";
  const ended = beat.event === "SessionEnd";
  // In one statement: the session's other calls wait for its row until this
  // call is answered, so each trip to the database is one they wait for.
  await manager.query(
    `${ended ? "" : KEPT_WITH_IT}
     INSERT INTO nodrail.active_sessions AS s
       (workspace_id, environment_id, installation_id, agent_id, project_id,
        user_id, session_ref, run_ref, run_id, host, last_call_at,
        lease_expires_at, ended_at, keys)
     SELECT $1, $2, $3, $4, $5, i.enrollment_owner_id, $6, $7, $8, $9,
            CASE WHEN $10 THEN clock_timestamp() END,
            ${leaseEnd(ACTIVE_LEASE_SECONDS)},
            CASE WHEN $11 THEN clock_timestamp() END, $12::jsonb
     FROM nodrail.installations i
     WHERE i.workspace_id = $1 AND i.id = $3
     ON CONFLICT (workspace_id, installation_id, session_ref) DO UPDATE SET
       started_at = CASE WHEN s.ended_at IS NULL
                          AND s.lease_expires_at > clock_timestamp()
                     THEN s.started_at ELSE clock_timestamp() END,
       run_ref = EXCLUDED.run_ref,
       run_id = CASE WHEN s.run_ref = EXCLUDED.run_ref
                     THEN COALESCE(EXCLUDED.run_id, s.run_id)
                     ELSE EXCLUDED.run_id END,
       keys = EXCLUDED.keys,
       project_id = EXCLUDED.project_id,
       host = EXCLUDED.host,
       last_seen_at = clock_timestamp(),
       last_call_at = COALESCE(EXCLUDED.last_call_at, s.last_call_at),
       lease_expires_at = EXCLUDED.lease_expires_at,
       ended_at = EXCLUDED.ended_at,
       idle_flagged_at = CASE WHEN $10 THEN NULL ELSE s.idle_flagged_at END`,
    [
      workspaceId,
      environmentId,
      installationId,
      context.agentId,
      context.enrollmentProjectId ?? null,
      beat.session,
      runRef,
      runId,
      hostOf(beat.call),
      called,
      ended,
      beat.keys ?? {},
    ],
  );
  if (ended) return releaseIfDone(context, runRef);
  // Alive with no tool call: record the flag once that is idle.
  if (!called)
    await flagIdle(manager, {
      where:
        "s.workspace_id = $1 AND s.installation_id = $2 AND s.session_ref = $3",
      params: [workspaceId, installationId, beat.session],
      limit: 1,
    });
}

/** With no session left in the run, its path locks are free now. */
async function releaseIfDone(context: RuntimeContext, runRef: string) {
  const { manager, workspaceId, environmentId } = context;
  const [live]: { live: boolean }[] = await manager.query(
    `SELECT EXISTS (
       SELECT 1 FROM nodrail.active_sessions
       WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $3
         AND ended_at IS NULL AND lease_expires_at > clock_timestamp()
     ) AS live`,
    [workspaceId, environmentId, runRef],
  );
  if (live?.live) return;
  await manager.query(
    `DELETE FROM nodrail.path_locks
     WHERE workspace_id = $1 AND environment_id = $2 AND run_ref = $3`,
    [workspaceId, environmentId, runRef],
  );
}

/**
 * Whether a beat ends what its session dispatched, as the hook's host
 * adapter says (host-dispatch.ts turnEnd): a parent turn's Stop (a
 * subagent's is sent as no event), the next prompt (an interrupted turn
 * fires no Stop), its end, or its resume in a new process.
 */
const endsTurn = (beat: Beat) =>
  beat.event === "Stop" ||
  beat.event === "UserPromptSubmit" ||
  beat.event === "SessionEnd" ||
  (beat.event === "SessionStart" && beat.resume === true);

/**
 * What the host says has ended gives its dispatches' places back: one
 * dispatch at its outcome, and every one a session made as its turn ends
 * (endsTurn): one still held then never ran, or was cut short.
 */
export async function endDispatches(context: RuntimeContext, beat: Beat) {
  const outcome =
    beat.event === "PostToolUse" || beat.event === "PostToolUseFailure";
  if (!outcome && !endsTurn(beat)) return;
  if (outcome && !beat.call) return;
  await context.manager.query(
    `DELETE FROM nodrail.active_dispatches
     WHERE workspace_id = $1 AND installation_id = $2
       AND ${outcome ? "call_key = $3" : "session_ref = $3"}`,
    [
      context.workspaceId,
      context.installationId,
      outcome ? beat.call : beat.session,
    ],
  );
}
