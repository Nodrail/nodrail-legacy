// The run's own events, which belong to no agent or step, and a job's
// lifecycle among them (`nodrail job run`): each attempt's start, the
// sessions that joined it, a run limit's refusal while it ran, and how it
// ended. Pure.
import { z } from "zod";
import { DENIAL_ID } from "./host-denial.ts";
import { CHANGE_PATH, MAX_JOB_CHANGES } from "./job-changes.ts";
import { JOB_NAME, JOB_OUTCOMES, JOB_TRIGGERS } from "./job-brief.ts";
import {
  INPUT_SOURCES,
  JOB_INPUT_NAME,
  MAX_JOB_INPUTS,
  MAX_PROVENANCE_IDS,
} from "./job-inputs.ts";
import type { RunEvent } from "./runs.ts";

const at = z.iso.datetime({ offset: true });
const job = z.string().regex(JOB_NAME);
const attempt = z.number().int().min(1).max(10);
/**
 * One `nodrail job run`: runs of one job on one key value share a run, so
 * each invocation's attempts are told apart by it. Optional on read only:
 * a preview build wrote starts without it.
 */
const invocation = z
  .string()
  .regex(/^[0-9a-f]{8}$/)
  .optional();
/** A session as leases name it (`nodrail leases list`): 12 hex digits. */
const session = z.string().regex(/^[0-9a-f]{12}$/);

/**
 * A declared job started an attempt: which job, what started it, which
 * attempt; the digest of the token its session carries (NODRAIL_JOB_TOKEN),
 * which the hook matches before it treats the session as the job's; and
 * when the runner ends it at the latest (its timeout and grace); and what
 * its inputs read (provenance): each input's saved query, that query's
 * digest, how many steps it returned and the ids of those its brief showed,
 * never a value.
 */
export const runStartedEvent = z
  .object({
    type: z.literal("run.started"),
    at,
    job,
    trigger: z.enum(JOB_TRIGGERS),
    invocation,
    attempt,
    token: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    deadline: at.optional(),
    inputs: z
      .array(
        z
          .object({
            name: z.string().regex(JOB_INPUT_NAME),
            query: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/),
            digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
            source: z.enum(INPUT_SOURCES),
            count: z.number().int().min(0),
            steps: z
              .array(
                z
                  .object({
                    run: z.string().min(1).max(200),
                    step: z.string().min(1).max(200),
                  })
                  .strict(),
              )
              .max(MAX_PROVENANCE_IDS),
          })
          .strict(),
      )
      .max(MAX_JOB_INPUTS)
      .optional(),
    /**
     * The setup files the attempt's session may change (`changes`), as
     * the locked job lists them: the hook lifts its guard for exactly
     * these, in this attempt's verified session only.
     */
    changes: z
      .array(z.string().max(300).regex(CHANGE_PATH))
      .max(MAX_JOB_CHANGES)
      .optional(),
    /**
     * With `changes`: the digest of the protected files as the attempt
     * started (job-guard.ts). The hook lifts nothing without it, and
     * refuses every call once the files no longer match it.
     */
    guarded: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
  })
  .strict();

/**
 * How a job's attempt ended: `refused` when a run limit on its key was
 * full, before the host started or while it ran; `stopped` when the run
 * was stopped or the runner interrupted; `not_started` when it couldn't
 * start (a missing secret, a host that isn't there or doesn't enforce the
 * policy). The host's exit code, when it had one.
 */
export const runFinishedEvent = z
  .object({
    type: z.literal("run.finished"),
    at,
    job,
    invocation,
    attempt,
    outcome: z.enum(JOB_OUTCOMES),
    exit_code: z.number().int().nullable(),
  })
  .strict();

/**
 * A session the hook found carrying a running attempt's token: it joined
 * that attempt, so a retry gives back what it holds.
 */
export const runSessionEvent = z
  .object({
    type: z.literal("run.session"),
    at,
    invocation,
    attempt,
    session,
  })
  .strict();

/**
 * A job's call the hook refused for a full run limit, by the limit's id,
 * with the attempt and session it came from: that attempt ends `refused`,
 * whatever the host's exit code.
 */
export const runLimitedEvent = z
  .object({
    type: z.literal("run.limited"),
    at,
    limit: z.string().regex(DENIAL_ID),
    invocation,
    attempt: attempt.optional(),
    session: session.optional(),
  })
  .strict();

/** A job's lifecycle events, as the run's union takes them. */
export const lifecycleEvents = [
  runStartedEvent,
  runFinishedEvent,
  runSessionEvent,
  runLimitedEvent,
] as const;

/**
 * The run's own events, stopped and resumed, its keys, and a job's
 * lifecycle, which belong to no agent or step; and a wait for a run limit's
 * slot, which names the agent that waited but is none of its work.
 */
export type RunStateEvent = Extract<
  RunEvent,
  {
    type:
      | "run.stopped"
      | "run.resumed"
      | "run.key"
      | "run.unkeyed"
      | "run.started"
      | "run.finished"
      | "run.session"
      | "run.limited"
      | "run.waited";
  }
>;
const RUN_STATE_TYPES = new Set<RunEvent["type"]>([
  "run.stopped",
  "run.resumed",
  "run.key",
  "run.unkeyed",
  "run.started",
  "run.finished",
  "run.session",
  "run.limited",
  "run.waited",
]);
/** Everything an agent did in the run: every event but the run's own. */
export type AgentEvent = Exclude<RunEvent, RunStateEvent>;
export const isAgentEvent = (event: RunEvent): event is AgentEvent =>
  !RUN_STATE_TYPES.has(event.type);

/**
 * A job's attempt: running, how it ended, or `unknown` when it was left
 * running past its deadline (its runner was killed, so nothing ended it).
 */
export type JobState = {
  job: string;
  attempt: number;
  outcome: (typeof JOB_OUTCOMES)[number] | "running" | "unknown";
  /** What its inputs read, when it had any: each input's query and count. */
  inputs?: { name: string; query: string; count: number }[];
};

type Started = Extract<RunEvent, { type: "run.started" }>;
type Finished = Extract<RunEvent, { type: "run.finished" }>;

/** Whether an event is one attempt's: the same invocation and attempt. */
export const sameAttempt = (
  event: { invocation?: string | undefined; attempt?: number | undefined },
  of: { invocation?: string | undefined; attempt: number },
) => event.invocation === of.invocation && event.attempt === of.attempt;

/** How the attempt a start began stands, from the events after it. */
function attemptState(
  events: readonly RunEvent[],
  start: Started,
  from: number,
  now: Date,
): JobState {
  const finish = events
    .slice(from)
    .find(
      (event): event is Finished =>
        event.type === "run.finished" && sameAttempt(event, start),
    );
  const stale =
    !finish &&
    start.deadline !== undefined &&
    Date.parse(start.deadline) < now.getTime();
  return {
    job: start.job,
    attempt: start.attempt,
    outcome: finish?.outcome ?? (stale ? "unknown" : "running"),
    ...(start.inputs?.length
      ? {
          inputs: start.inputs.map(({ name, query, count }) => ({
            name,
            query,
            count,
          })),
        }
      : {}),
  };
}

/**
 * The job the run belongs to and where it stands, or null when no job ran
 * in it: its newest attempt, as it ended or still runs. An end with no
 * start (another invocation refused, or not started) that came after an
 * attempt still running doesn't hide it; one left past its deadline is
 * `unknown`, and hides nothing.
 */
export function jobState(
  events: readonly RunEvent[],
  now = new Date(),
): JobState | null {
  let latest: JobState | null = null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type === "run.started") {
      const state = attemptState(events, event, index + 1, now);
      if (state.outcome === "running" || latest === null) return state;
      return latest;
    }
    if (event.type !== "run.finished") continue;
    const started = events
      .slice(0, index)
      .some((each) => each.type === "run.started" && sameAttempt(each, event));
    // A finished attempt is the newest: what it says stands.
    if (started) return latest ?? attemptOf(event);
    latest ??= attemptOf(event);
  }
  return latest;
}

const attemptOf = (event: Finished): JobState => ({
  job: event.job,
  attempt: event.attempt,
  outcome: event.outcome,
});

/**
 * The attempt an event at `index` happened in, and how it stands: the
 * latest start before it, of an invocation that hadn't finished it yet;
 * null when it happened in no job's attempt.
 */
export function jobStateAt(
  events: readonly RunEvent[],
  index: number,
  now = new Date(),
): JobState | null {
  for (let at = index - 1; at >= 0; at -= 1) {
    const event = events[at];
    if (event?.type !== "run.started") continue;
    const ended = events
      .slice(at + 1, index)
      .some((each) => each.type === "run.finished" && sameAttempt(each, event));
    if (!ended) return attemptState(events, event, at + 1, now);
  }
  return null;
}
