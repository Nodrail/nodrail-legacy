// Run limits and path locks (engine level 6, document version 5): how many
// runs, sessions or subagent dispatches may be active at once, per value of
// a declared key or brief field, and which repository paths only one active
// run may change. A control plane counts every limit but one across this
// machine; without one, a limit across the project that counts sessions,
// dispatches or calls is counted on this machine (lease-store.ts), and path
// locks and the rest need one.
// No Node modules: browsers bundle this.
import { z } from "zod";
import { condition, resourceScope } from "./policy-schema.ts";
import { expandBraces, globSegment } from "./secrets.ts";

/** The engine level a file asks for to use run limits or path locks. */
export const COORDINATION_ENGINE_LEVEL = 6;

const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);
const name = z.string().trim().min(1).max(120);

/**
 * Where a run limit counts: the enrolled project (this clone, without a
 * control plane), the environment, or this machine: every clone of the
 * repository on it (engine level 12).
 */
export const runLimitScopes = ["project", "environment", "machine"] as const;
export type RunLimitScope = (typeof runLimitScopes)[number];
export const runLimitScope = z.enum(runLimitScopes);

/**
 * What a run limit counts: runs (a run's sessions count once), live
 * sessions, in-flight subagent dispatches, or in-flight tool calls its
 * matcher covers (engine level 12).
 */
export const runLimitCounts = [
  "runs",
  "sessions",
  "dispatches",
  "calls",
] as const;
export type RunLimitCount = (typeof runLimitCounts)[number];

/** What a run with no value for a limit's `per` gets: refused, or not counted. */
export const runLimitMissing = ["deny", "skip"] as const;

/**
 * A limit's `per`: one value of a declared key (`key.<name>`), or of a
 * field of the dispatch's brief (`brief.<path>`, dot-separated).
 */
export const LIMIT_PER =
  /^(?:key\.([a-z][a-z0-9_]{0,31})|brief\.([a-z][a-z0-9_]{0,62}(?:\.[a-z][a-z0-9_]{0,62}){0,3}))$/;

/** What a limit partitions by: a key's name, a brief field's path, or nothing. */
export function limitPer(limit: { per?: string }) {
  const match = limit.per ? LIMIT_PER.exec(limit.per) : null;
  if (!match) return null;
  return match[1]
    ? ({ key: match[1] } as const)
    : ({ brief: match[2]! } as const);
}

/**
 * What a limit counts: as it says, else dispatches per brief field (a brief
 * is only ever a dispatch's), sessions per key, and runs without `per`.
 */
export function limitCount(limit: {
  per?: string;
  count?: RunLimitCount;
}): RunLimitCount {
  if (limit.count) return limit.count;
  const per = limitPer(limit);
  return per?.brief ? "dispatches" : per ? "sessions" : "runs";
}

/**
 * Whether a hook without a control plane counts the limit itself: across
 * the project (this clone's leases are the project's on this machine) and
 * counting sessions, dispatches or calls, which it sees (runs span
 * machines); or across this machine, whatever it counts.
 */
export const countedLocally = (limit: RunLimit) =>
  limit.across === "machine" ||
  (limit.across === "project" && limitCount(limit) !== "runs");

/**
 * Whether a connected project's control plane counts the limit: every one
 * but a limit across this machine, which its hook counts there either way.
 */
export const countedByServer = (limit: Pick<RunLimit, "across">) =>
  limit.across !== "machine";

/**
 * The rule file level that added `count: calls` and its matcher, which a
 * file must ask for so an older engine refuses it instead of counting
 * something else.
 */
export const CALLS_ENGINE_LEVEL = 12;

/**
 * Whether a document has a run limit only engine level 12 reads: one that
 * counts calls, or counts across this machine.
 */
export const usesCallLimits = (document: object) =>
  "run_limits" in document &&
  Array.isArray(document.run_limits) &&
  document.run_limits.some(
    (limit: { count?: RunLimitCount; across?: RunLimitScope }) =>
      limit.count === "calls" ||
      limit.across === "machine" ||
      (limit as { wait?: number }).wait !== undefined,
  );

/** Whether a limit holds a slot per tool call (`count: calls`). */
export const countsCalls = (limit: { count?: RunLimitCount }) =>
  limit.count === "calls";

/**
 * Which calls hold a slot of a limit that counts calls: what a rule with
 * the same tool, operation, resource (or command) and conditions matches,
 * compiled by the rule compiler. One entry per expansion, as a rule's.
 */
export const callMatch = z
  .object({
    toolKey: z.string().regex(/^[a-z0-9_-]{1,64}$/),
    operationKey: z.string().regex(/^[a-z0-9_.-]{1,128}$/),
    resource: resourceScope,
    conditions: z.array(condition).max(20),
  })
  .strict();
export type CallMatch = z.infer<typeof callMatch>;

/**
 * The most seconds a limit may hold a call while another holds its slot
 * (`wait`, engine level 12). The whole run limit gate keeps to its wait
 * plus WAIT_MARGIN_MS (limit-wait.ts), at most 11 s, which with the run
 * lock's 5 s stays under the tightest host's hook limit (Copilot's 20 s,
 * past which a call goes through). A limit the control plane counts waits
 * less when the hook's other requests were slow (shared-wait.ts).
 */
export const MAX_WAIT_SECONDS = 10;

/** Most matcher expansions one limit that counts calls may carry. */
export const MAX_CALL_MATCHES = 50;

/** What a full run limit does: deny the call (the default), or let it through with a warning. */
export const runLimitModes = ["deny", "warn"] as const;
export type RunLimitMode = (typeof runLimitModes)[number];

/**
 * What an entry the control plane counts does when it can't answer: block
 * (the default), or go ahead uncounted, recorded in the run ledger.
 */
export const unreachableModes = ["deny", "allow"] as const;

/** Most runs a limit allows at once. */
export const MAX_ACTIVE_RUNS = 1000;

/**
 * How long a session holds its place after its last sign of life, locally
 * and in the control plane alike.
 */
export const ACTIVE_LEASE_SECONDS = 600;

/**
 * How long a dispatch holds its place after its session's last sign of
 * life, locally and in the control plane alike. A dispatch ends at its
 * outcome or its session's turn, end or resume, so this only frees what a
 * crash left; it is long, as one tool call or permission prompt inside a
 * live dispatch can be silent for well over a session's lease.
 */
export const DISPATCH_LEASE_SECONDS = 3600;

/**
 * How long a call holds its place of a limit that counts calls when its
 * outcome never comes (its process was killed): as long as the longest
 * shell call Claude Code runs (10 minutes). A call's outcome, or its
 * session's turn or end, gives it back sooner.
 */
export const CALL_LEASE_SECONDS = 600;

export const runLimit = z
  .object({
    id: key,
    name,
    max: z.number().int().min(1).max(MAX_ACTIVE_RUNS),
    across: runLimitScope,
    /** `key.<name>` or `brief.<path>`: count per value. */
    per: z.string().regex(LIMIT_PER).optional(),
    /** Left out when it is what `per` implies (limitCount). */
    count: z.enum(runLimitCounts).optional(),
    /** With `per`: refuse a run with no value. Left out: not counted. */
    missing: z.literal("deny").optional(),
    /** Set only to warn: a limit without it denies. */
    mode: z.literal("warn").optional(),
    /** Seconds a call waits for a slot before it is denied (engine level 12). */
    wait: z.number().int().min(1).max(MAX_WAIT_SECONDS).optional(),
    /** With `count: calls`: which calls hold a slot. */
    calls: z.array(callMatch).min(1).max(MAX_CALL_MATCHES).optional(),
    /**
     * Set only to go ahead uncounted when the control plane can't answer:
     * a limit without it blocks then (hook-unreachable.ts).
     */
    unreachable: z.literal("allow").optional(),
  })
  .strict()
  .refine((limit) => !limit.missing || limit.per, {
    message: "missing is for a run limit with per",
  })
  .refine(
    (limit) => !limitPer(limit)?.brief || limitCount(limit) === "dispatches",
    { message: "a run limit per brief field counts dispatches" },
  )
  .refine((limit) => countsCalls(limit) === (limit.calls !== undefined), {
    message: "a run limit that counts calls says which, and only it does",
  })
  .refine((limit) => limit.wait === undefined || limit.mode !== "warn", {
    message: "a limit that only warns never holds a call",
  });
export type RunLimit = z.infer<typeof runLimit>;

/** Globs one path lock may hold. */
export const MAX_LOCK_GLOBS = 20;

/**
 * A repository-relative POSIX glob: no leading `/`, no `\`, no `.` or `..`
 * segment, so it can only ever name paths inside the repository.
 */
export const repositoryGlob = z
  .string()
  .min(1)
  .max(500)
  .refine(
    (glob) =>
      !glob.startsWith("/") &&
      !glob.includes("\\") &&
      !glob
        .split("/")
        .some((part) => part === "" || part === "." || part === ".."),
    { message: "A path glob is repository-relative, such as src/db/**" },
  );

export const pathLock = z
  .object({
    id: key,
    name,
    globs: z.array(repositoryGlob).min(1).max(MAX_LOCK_GLOBS),
  })
  .strict();
export type PathLock = z.infer<typeof pathLock>;

/** One glob segment by segment: `**` spans any number of folders. */
function matchesParts(pattern: string[], names: string[]) {
  let row = names.map(() => false).concat(false);
  row[0] = true;
  for (const segment of pattern) {
    if (segment === "**") {
      for (let depth = 1; depth <= names.length; depth += 1)
        row[depth] ||= row[depth - 1]!;
      continue;
    }
    const matches = globSegment(segment, false);
    row = [false, ...names.map((part, at) => row[at]! && matches(part))];
  }
  return row[names.length]!;
}

/**
 * Whether a repository-relative POSIX path matches a lock's glob, with the
 * same segment wildcards (`*`, `?`, `[...]`) and braces as protected-path
 * globs, and `**` for any depth. Case is kept: repositories are.
 */
export function globMatches(glob: string, path: string) {
  const names = path.split("/").filter(Boolean);
  if (!names.length) return false;
  const alternatives = expandBraces(glob) ?? [glob];
  return alternatives.some((alternative) =>
    matchesParts(alternative.split("/").filter(Boolean), names),
  );
}

/** The path locks whose globs match any of these repository-relative paths. */
export const locksFor = (
  locks: readonly PathLock[],
  paths: readonly string[],
) =>
  locks.filter((lock) =>
    lock.globs.some((glob) => paths.some((path) => globMatches(glob, path))),
  );

/**
 * The Claude Code events that are only a session's heartbeat, for a
 * connected project: each keeps the session active (and its run's slot and
 * locks held), and none is a tool call, so a session that only talks, or
 * waits, is seen idle. Never a decision: the hook answers them quietly.
 */
export const SESSION_HEARTBEAT_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Notification",
  "Stop",
  "SessionEnd",
] as const;
export type SessionHeartbeatEvent = (typeof SESSION_HEARTBEAT_EVENTS)[number];

/** Why a run limit or path lock can't be enforced without a control plane. */
export const COORDINATION_NEEDS_CONNECTION =
  "run limits and path locks are enforced only on a control-plane-managed connection";

/**
 * The oldest of what fills a run limit: its run (null when it can't be
 * shown, a run named by a session id), its session's short ref locally,
 * how long since its last sign of life and until its lease runs out.
 */
export type RunLimitHolder = {
  run: string | null;
  /** Its page in the console, when the run has no name to show. */
  url?: string;
  session?: string | null;
  idle_seconds: number;
  expires_in_seconds: number;
};

/** A full run limit, as the hook is told of it (or works it out itself). */
export type FullRunLimit = {
  id: string;
  max: number;
  active: number;
  across: RunLimitScope;
  per?: string;
  count?: RunLimitCount;
  mode?: "warn";
  /** Per a key or brief field: the value whose holders fill the limit. */
  value?: string;
  holder?: RunLimitHolder;
  /** With `missing: deny`: the call has no value for `per`. */
  missing_value?: boolean;
  /**
   * Counted by the control plane: its runs are stopped in the console, not
   * with `nodrail stop` on this machine. Never on the wire.
   */
  connected?: boolean;
  /** With `wait`: how long the call waited for a slot before it was denied. */
  waited_seconds?: number;
  /**
   * When a slot probably frees, estimated from how long `calls` recent calls
   * under the limit took; `lease` when the holder's lease runs out sooner,
   * and it is that. Without `calls`, only a lease's end is known: a slot
   * frees then at the latest. None with nothing to say it from.
   */
  retry_after?: { seconds: number; calls?: number; lease?: boolean };
};

const ago = (seconds: number) =>
  seconds < 60
    ? "less than a minute ago"
    : `${Math.round(seconds / 60)} min ago`;

const within = (seconds: number) =>
  `${Math.max(1, Math.ceil(seconds / 60))} min`;

const UNITS: Record<RunLimitCount, [string, string]> = {
  runs: ["run", "runs"],
  sessions: ["session", "live sessions"],
  dispatches: ["dispatch", "subagent dispatches"],
  calls: ["call", "calls"],
};

/** Why a call with no value for a limit's `per` is refused, and how to give it one. */
function missingReason(limit: FullRunLimit) {
  const per = limitPer(limit);
  const how = per?.key
    ? `Give it one from a source key ${per.key} declares (see keys: in nodrail.yaml).`
    : `Give the dispatch's brief a value for ${per?.brief}.`;
  return `run limit ${limit.id} counts ${UNITS[limitCount(limit)][1]} per ${limit.per}, and this call has no value for it. ${how}`;
}

/**
 * How a call's place in the control plane is freed. When its lease ends is
 * said once: by retryReason, if the control plane told it.
 */
function sharedCallFrees(limit: FullRunLimit, seconds: number) {
  const end = limit.retry_after
    ? ", else when its lease runs out."
    : `; else its lease runs out ${within(seconds)} from now.`;
  return `It is given back when that call finishes or, on Claude Code, its session's turn ends${end} A person who stops that run in the console frees it now; all the run's calls are then denied until it is resumed, and the command already running goes on.`;
}

/** A holder as a person can find it: by its page, or as the console lists it. */
function whose({ run, url, session }: RunLimitHolder) {
  if (url) return `the run at ${url}`;
  if (run)
    return `run ${/^[0-9a-f]{32}$/.test(run) ? run.slice(0, 12) : run}'s`;
  return session ? `session ${session}'s` : "another run's";
}

/** Who holds the oldest place, and how it is freed. */
function holderReason(limit: FullRunLimit) {
  const { holder } = limit;
  const count = limitCount(limit);
  const oldest = holder
    ? `; the oldest is ${whose(holder)}, last active ${ago(holder.idle_seconds)}`
    : "";
  if (!holder) return { oldest, free: "" };
  const lapse = `else its lease runs out ${within(holder.expires_in_seconds)} from now if it stays quiet.`;
  // Counted by the control plane: no lease on this machine to release.
  if (limit.connected && count === "calls")
    return { oldest, free: sharedCallFrees(limit, holder.expires_in_seconds) };
  if (limit.connected)
    return {
      oldest,
      free: `Stop that run in the console or end its session; ${lapse}`,
    };
  const machine = limit.across === "machine" ? " --machine" : "";
  const ended = holder.session
    ? ` If that session has ended, \`nodrail leases release ${holder.session} --confirm-ended${machine}\` frees it now.`
    : "";
  if (count === "dispatches")
    return {
      oldest,
      free: `It is given back when that dispatch finishes or its session stops or ends; ${lapse}${ended}`,
    };
  if (count === "calls")
    return {
      oldest,
      free: `It is given back when that call finishes or, on Claude Code, its session's turn ends; else its lease runs out ${within(holder.expires_in_seconds)} from now.${ended}`,
    };
  const stop = holder.run
    ? `Stop that run (nodrail stop ${holder.run} --reason <why>)`
    : "Stop that run";
  return { oldest, free: `${stop} or end its session; ${lapse}${ended}` };
}

/**
 * How long the call waited, and when to retry: an estimate, or said to be
 * unknown. Nothing for a limit that only warns, as its call goes ahead.
 */
function retryReason(limit: FullRunLimit) {
  const { mode, waited_seconds, retry_after } = limit;
  if (mode === "warn") return "";
  const waited =
    waited_seconds === undefined
      ? ""
      : ` This call waited ${waited_seconds} s for a slot`;
  if (retry_after) {
    const { seconds, calls, lease } = retry_after;
    // Rounded down: a lease's end is never said later than it is.
    if (calls === undefined)
      return `${waited ? `${waited}; retry` : " Retry"} after at most ${seconds < 120 ? `${Math.floor(seconds)} s` : `${Math.floor(seconds / 60)} min`}, an estimate from when a holder's lease runs out: sooner if its call finishes.`;
    const about =
      seconds < 120 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
    return `${waited ? `${waited}; retry` : " Retry"} after about ${about}, an estimate from how long ${calls} recent calls under this limit took${lease ? ", and at most until the holder's lease runs out" : ""}.`;
  }
  if (waited && limit.connected)
    return `${waited}. The control plane can't say when a slot frees.`;
  return waited
    ? `${waited}. Retry after ${waited_seconds} s or more: too few recent calls say when a slot frees.`
    : "";
}

/**
 * The reason the hook gives when a run limit is full; with `mode: warn`,
 * the warning it gives as the call goes ahead.
 */
export const runLimitReason = (limit: FullRunLimit) => {
  const many = UNITS[limitCount(limit)][1];
  const { oldest, free } = holderReason(limit);
  const value =
    limit.value === undefined ? "" : ` with ${limit.per} ${limit.value}`;
  const said = limit.missing_value
    ? missingReason(limit)
    : `run limit ${limit.id}: ${limit.active} of ${limit.max} ${many}${value} are active in ${limit.across}${oldest}.${retryReason(limit)}`;
  if (limit.mode === "warn")
    return `Nodrail: warning: ${said} This call goes ahead: the limit only warns.`;
  if (limit.missing_value) return `Nodrail: ${said}`;
  return free
    ? `Nodrail: ${said} ${free} Then retry.`
    : `Nodrail: ${said} Wait for one to finish or end an idle session, then retry.`;
};

/** The reason the hook gives when another active run holds a path lock. */
export const pathLockReason = (lock: { id: string; holder: string | null }) =>
  `Nodrail: path lock ${lock.id} is held by ${lock.holder ? `run ${lock.holder}` : "another active run"}. Work on other files until that run ends, then retry.`;
