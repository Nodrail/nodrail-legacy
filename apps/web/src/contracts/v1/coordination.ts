import { z } from "zod";
import {
  ACTIVE_LEASE_SECONDS,
  DISPATCH_LEASE_SECONDS,
  LIMIT_PER,
  runLimitCounts,
  runLimitScope,
} from "@nodrail/sdk";

// Coordinating parallel agents: which runs are active, what each touched
// (path digests only), which overlap, and the order to merge them in.

/**
 * A session stays active this long after its last heartbeat: the same
 * lease a hook without a control plane keeps for a run limit per key.
 */
export { ACTIVE_LEASE_SECONDS };

/** A dispatch's crash backstop: the hook's own, after its session's last sign of life. */
export { DISPATCH_LEASE_SECONDS };

/**
 * The default and the bounds of an environment's idle threshold. A session
 * gone quiet sends no more heartbeats, so it is active for one lease after
 * its last and no longer: the threshold stays a minute short of the lease,
 * so such a session always reads idle for a while before it drops out.
 */
export const IDLE_AFTER_DEFAULT_SECONDS = 300;
export const IDLE_AFTER_MIN_SECONDS = 60;
export const IDLE_AFTER_MAX_SECONDS =
  ACTIVE_LEASE_SECONDS - IDLE_AFTER_MIN_SECONDS;

/**
 * The hook events a heartbeat may name (the access check's `event`). A
 * PreToolUse is a tool call, and a PostToolUse or PostToolUseFailure its
 * outcome (sent only for a dispatch, whose place it gives back); the
 * others keep a session active, and one that only has those for long is
 * idle.
 */
export const heartbeatEvents = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "SubagentStart",
  "Notification",
  "Stop",
  "SessionEnd",
] as const;
export type HeartbeatEvent = (typeof heartbeatEvents)[number];

/**
 * A run key as the hook sends it (the access check's `run` included): the
 * raw key the hook's ledger names the call's run with,
 * `runKey(cwd, session, env, { pin: false })`, at most 200 characters.
 */
export const runKeyText = z.string().min(1).max(200);
/** A session as Nodrail names it: the session id's hash (`session_ref`). */
export const sessionRef = z.string().regex(/^[0-9a-f]{32}$/);
export const pathDigest = z.string().regex(/^[0-9a-f]{64}$/);
const ruleKey = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

/**
 * The access check's `calls`: the ids of the run limits that count calls
 * this one matches, comma-separated; empty when it matches none. Never what
 * the call runs.
 */
export const matchedCalls = z
  .string()
  .max(1_300)
  .transform((text) => (text === "" ? [] : text.split(",")))
  .pipe(z.array(ruleKey).max(20));
/** A subagent as Nodrail names it: the host's id for it, hashed. */
export const subagentRef = sessionRef;
/**
 * The access check's `ended`: what its event ends of the calls its session
 * holds places for, as the hook's host adapter says.
 */
export const callsEnded = z.enum(["call", "turn", "subagent", "session"]);
export type CallsEnded = z.infer<typeof callsEnded>;

/** `POST /api/v1/runtime/touches`: the paths a call changes, as digests. */
export const touchesBody = z
  .object({
    run: runKeyText,
    session: sessionRef,
    paths: z.array(pathDigest).max(50),
    locks: z.array(ruleKey).max(20),
    /** The repository the paths are in, as a digest: overlaps and locks count within one. */
    repository: pathDigest,
  })
  .strict();
export type TouchesBody = z.infer<typeof touchesBody>;

/**
 * A full run limit, as the access check answers it (`run_limit`, or
 * `run_limit_warning` for one with `mode: warn`). Per a key it names the
 * value; per a key or a brief field, the oldest of what fills it: its run
 * as other runs are shown it, how long since it was last active and until
 * its lease runs out.
 */
export const fullRunLimit = z.object({
  id: ruleKey,
  max: z.number().int(),
  active: z.number().int(),
  across: runLimitScope,
  per: z
    .string()
    .regex(LIMIT_PER)
    .optional()
    .describe("What it counts per: key.<name> or brief.<field>"),
  count: z
    .enum(runLimitCounts)
    .optional()
    .describe("What it counts, when not what per implies"),
  value: z
    .string()
    .optional()
    .describe(
      "Per key: the value whose holders fill it. A brief field's value never leaves the machine",
    ),
  holder: z
    .object({
      run: runKeyText
        .nullable()
        .describe(
          "Its key when that names a branch or a set run, else its digest; null when it isn't known, or is in another project than the host's",
        ),
      url: z
        .url()
        .optional()
        .describe("Its page in the console, when `run` is only a digest"),
      idle_seconds: z.number().int().nonnegative(),
      expires_in_seconds: z.number().int().nonnegative(),
    })
    .optional()
    .describe("The oldest of what fills it"),
  retry_after: z
    .object({
      seconds: z.number().int().nonnegative(),
      lease: z.literal(true),
    })
    .optional()
    .describe(
      "For a limit that counts calls: the seconds until a place frees at the latest, when a lease that nothing renews ends. Sooner if its call finishes",
    ),
  missing_value: z
    .literal(true)
    .optional()
    .describe(
      "With missing: deny, the call has no value for per, so it is refused",
    ),
});
export type FullRunLimitDto = z.infer<typeof fullRunLimit>;

/** One path lock asked for: this run's now, or another active run's. */
export const pathLockState = z.object({
  id: ruleKey,
  state: z.enum(["granted", "held"]),
  holder_run: runKeyText
    .nullable()
    .describe(
      "The holding run: its key when that names a branch or a set run, else its digest (a key made of a session id is never sent); null when this run holds it, or it isn't known",
    ),
  fresh: z
    .literal(true)
    .optional()
    .describe(
      "Granted to this call: the run didn't hold it before. The hook releases it if the call never runs.",
    ),
});
export type PathLockStateDto = z.infer<typeof pathLockState>;
export const touchesReply = z.object({ locks: z.array(pathLockState) });
export type TouchesReplyDto = z.infer<typeof touchesReply>;

/** `PATCH /api/v1/environments/{slug}`. */
export const environmentSettingsBody = z
  .object({
    idleAfterSeconds: z
      .number()
      .int()
      .min(IDLE_AFTER_MIN_SECONDS)
      .max(IDLE_AFTER_MAX_SECONDS),
  })
  .strict();

export type EnvironmentSettingsDto = {
  environment: string;
  idleAfterSeconds: number;
};

/** `GET /api/v1/runs/active`. */
export const activeRunsQuery = z
  .object({
    environment: z.string().min(1).max(63).optional(),
    project: z.uuid().optional(),
  })
  .strict();

export type RunActivityDto = {
  /** Live sessions working in the run. */
  sessions: number;
  lastCallAt: string | null;
  /**
   * Every live session is idle: no tool call for longer than the
   * environment's threshold (shorter than the lease, so a session gone
   * quiet reads idle before it drops out), and no tokens spent meanwhile.
   */
  idle: boolean;
  leaseExpiresAt: string;
};

export type ActiveRunDto = {
  /**
   * The run's key when a connected run has one that names a branch or a set
   * run, else its digest: a key made of a session id is never shown.
   */
  run: string;
  runId: string | null;
  project: string | null;
  person: string | null;
  activity: RunActivityDto;
  /** Other active runs that touched a path this one touched. */
  overlaps: number;
};

export type RunConflictDto = {
  runs: [string, string];
  /** How many paths both runs touched. */
  paths: number;
};

export type ActiveRunsDto = {
  runs: ActiveRunDto[];
  conflicts: RunConflictDto[];
  /** Fewest overlaps first, then the oldest start: the order to merge in. */
  mergeOrder: string[];
};

/**
 * The merge order of active runs: the one that conflicts with the fewest
 * others first, then the oldest, so each merge disturbs the fewest others.
 */
export function mergeOrder(
  runs: readonly { run: string; overlaps: number; startedAt: string }[],
) {
  return [...runs]
    .sort(
      (a, b) =>
        a.overlaps - b.overlaps ||
        Date.parse(a.startedAt) - Date.parse(b.startedAt) ||
        (a.run < b.run ? -1 : a.run > b.run ? 1 : 0),
    )
    .map(({ run }) => run);
}
