import "server-only";
import {
  countsCalls,
  limitCount,
  limitPer,
  type RunLimit,
  type RunLimitCount,
} from "@nodrail/sdk";
import { DISPATCH_LEASE_SECONDS } from "@/contracts/v1/coordination";
import type { RuntimeContext } from "@/server/db/context";
import { liveRunPolicy } from "@/server/modules/runs/history";
import {
  liveRevision,
  pinnedRevision,
} from "@/server/modules/runtime/policy-revision";
import { namedTo } from "./console-run";
import { heartbeat, type Beat } from "./heartbeat";
import {
  callDigest,
  callLimits,
  countedHere,
  forgetExpired,
  placeCalls,
  type Open,
} from "./calls";
import { digest, holders, queueOn, retryAfter, type Holder } from "./holders";
import { connectedRun, leaseEnd, runRefOf } from "./refs";

// One admission for every run limit, by (limit, value): the value of its
// `per` (a key's, or a dispatch brief field's digest), or none. What it
// counts is live in the registry: runs and sessions from active_sessions
// (a run's sessions count once), dispatches from active_dispatches, calls
// from active_calls. A limit across a machine is counted there, by its
// hooks, and not here. Within
// the limit's scope (the enrolled project, or the environment), the first
// `max` holders by start keep their place; a new one queues on the
// (limit, value)'s advisory lock, so two can't both take the last place.
// Nothing is reserved, so nothing outlives the registry.

/** What the access check answers when a run limit is full. */
export type RunLimitRefusal = {
  id: string;
  max: number;
  active: number;
  across: RunLimit["across"];
  per?: string;
  count?: RunLimitCount;
  /** Per key: the value whose holders fill the limit. */
  value?: string;
  /** The oldest of them, which holds its place. */
  holder?: {
    run: string | null;
    /** Its page in the console, when `run` is only a digest. */
    url?: string;
    idle_seconds: number;
    expires_in_seconds: number;
  };
  /** When a place frees at the latest: a lease that nothing renews ends. */
  retry_after?: { seconds: number; lease: true };
  /** With `missing: deny`: the call has no value for `per`. */
  missing_value?: true;
};

/** Whether the run is let in: the limit that refuses it, and one that only warns. */
export type Admission = {
  refused: RunLimitRefusal | null;
  warned: RunLimitRefusal | null;
  /**
   * The limits that count calls the hook named, each decided here: the hook
   * takes none it isn't told of for counted.
   */
  calls: string[];
};

const ADMITTED: Admission = { refused: null, warned: null, calls: [] };

/** The policy a host decides with: the one it pinned, or the live one. */
async function runLimitsFor(
  context: RuntimeContext,
  pinned: { digest: string | null; workspaceRevision?: string | null },
) {
  const revision = pinned.digest
    ? await pinnedRevision(
        context,
        pinned.digest,
        pinned.workspaceRevision ?? undefined,
      )
    : await liveRevision(context);
  const policy = revision ? liveRunPolicy(revision.run_policy) : null;
  return countedHere(policy?.run_limits ?? []);
}

/** A limit's value for this call: none to count by, or missing. */
function valueOf(limit: RunLimit, beat: Beat): string | null {
  const per = limitPer(limit);
  if (!per) return "";
  const value =
    per.key !== undefined ? beat.keys?.[per.key] : beat.brief?.[per.brief];
  return value ?? null;
}

type Standing = { limit: RunLimit; value: string; mine: string; beat: Beat };

/** Who is ahead of the call under a limit, and whether it has its place. */
async function placeOf(context: RuntimeContext, input: Standing) {
  const { limit, value, mine, beat } = input;
  const live = await holders(context, limit, value, beat);
  const at = live.findIndex((holder) => holder.unit === mine);
  return { held: at >= 0, ahead: at < 0 ? live : live.slice(0, at) };
}

/**
 * Null when the call has room under the limit, else the limit full, with
 * the oldest of what fills it. A holder among the first `max` keeps its
 * place without queueing; a new one queues first, unless it counts calls:
 * `open` then says its place is still to be taken (placeCalls).
 */
async function standing(
  context: RuntimeContext,
  input: Standing,
): Promise<{ full: RunLimitRefusal | null; open: boolean }> {
  const { limit, value } = input;
  let found = await placeOf(context, input);
  const open = !found.held && countsCalls(limit);
  if (!found.held && !open && found.ahead.length < limit.max) {
    await queueOn(context, [{ limit, value }]);
    found = await placeOf(context, input);
  }
  if (found.ahead.length < limit.max) return { full: null, open };
  return { full: await fullBy(context, input, found.ahead), open };
}

/** A full limit, as the call it refuses is told of it. */
async function fullBy(
  context: RuntimeContext,
  { limit, value }: Pick<Standing, "limit" | "value">,
  ahead: readonly Holder[],
): Promise<RunLimitRefusal> {
  const [oldest] = ahead;
  return {
    ...said(limit),
    active: ahead.length,
    ...(limitPer(limit)?.key !== undefined ? { value } : {}),
    ...(oldest
      ? {
          holder: {
            ...(await namedTo(context, oldest)),
            idle_seconds: Math.max(0, Math.round(oldest.idle_seconds)),
            expires_in_seconds: Math.max(
              0,
              Math.round(oldest.expires_in_seconds),
            ),
          },
        }
      : {}),
    ...retryAfter(limit, ahead),
  };
}

/** A limit as a refusal names it. */
const said = (limit: RunLimit): RunLimitRefusal => ({
  id: limit.id,
  max: limit.max,
  active: 0,
  across: limit.across,
  ...(limit.per ? { per: limit.per } : {}),
  ...(limit.count ? { count: limit.count } : {}),
});

/** Takes a place for each dispatch admitted, held until it ends. */
async function holdDispatches(
  context: RuntimeContext,
  beat: Beat,
  admitted: { limit: RunLimit; value: string }[],
) {
  if (!admitted.length) return;
  const runId = await connectedRun(context, beat.run);
  for (const { limit, value } of admitted)
    await context.manager.query(
      `INSERT INTO nodrail.active_dispatches
         (workspace_id, environment_id, installation_id, agent_id, project_id,
          limit_id, value_digest, call_key, session_ref, run_ref, run_id,
          lease_expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
               ${leaseEnd(DISPATCH_LEASE_SECONDS)})
       ON CONFLICT (workspace_id, installation_id, call_key, limit_id)
       DO UPDATE SET lease_expires_at = EXCLUDED.lease_expires_at`,
      [
        context.workspaceId,
        context.environmentId,
        context.installationId,
        context.agentId,
        context.enrollmentProjectId ?? null,
        limit.id,
        digest(context, value),
        beat.call,
        beat.session,
        runRefOf(beat.run),
        runId,
      ],
    );
}

/**
 * A session refused for its own run or session (not one dispatch) holds no
 * place at all: it does no work. Its row is ended, so it no longer counts
 * on the value it held; its next admitted call starts it again.
 */
async function letGo(context: RuntimeContext, beat: Beat) {
  await context.manager.query(
    `UPDATE nodrail.active_sessions SET ended_at = clock_timestamp()
     WHERE workspace_id = $1 AND installation_id = $2 AND session_ref = $3
       AND ended_at IS NULL`,
    [context.workspaceId, context.installationId, beat.session],
  );
}

/** What a call holds a place by: its dispatch, itself, its run or its session. */
function unitOf(context: RuntimeContext, beat: Beat, count: RunLimitCount) {
  if (count === "dispatches") return `${context.installationId}:${beat.call}`;
  if (count === "calls")
    return `${context.installationId}:${callDigest({ call: beat.call!, session: beat.session })}`;
  if (count === "runs") return runRefOf(beat.run);
  return `${context.installationId}:${beat.session}`;
}

/** One limit's answer to the call: full or not, and the value it counts. */
async function check(context: RuntimeContext, beat: Beat, limit: RunLimit) {
  const value = valueOf(limit, beat);
  if (value === null)
    return {
      value,
      open: false,
      full:
        limit.missing === "deny"
          ? { ...said(limit), missing_value: true as const }
          : null,
    };
  const mine = unitOf(context, beat, limitCount(limit));
  return {
    value,
    ...(await standing(context, { limit, value, mine, beat })),
  };
}

/** Whether the call starts a dispatch a limit can count. */
const startsDispatch = (beat: Beat) =>
  beat.event === "PreToolUse" && !!beat.dispatch && !!beat.call;

/** Events that start nothing to count: they only give back. */
const ENDS = new Set(["SessionEnd", "PostToolUse", "PostToolUseFailure"]);

/**
 * Admits a call under every run limit of the host's policy, or names the
 * first one that is full, and records the session of one let in. Limits
 * that count dispatches say nothing of a call that starts none, nor limits
 * that count calls of one the hook doesn't say they match. A full limit with
 * `mode: warn` lets it in, and is named as a warning. Limits are taken in id
 * order, those that count calls last, and a busy one fails this check: the
 * hook denies with a reason the agent can retry.
 */
export async function admitRun(
  context: RuntimeContext,
  beat: Beat,
  pinned: { digest: string | null; workspaceRevision?: string | null },
): Promise<Admission> {
  const limits = ENDS.has(beat.event ?? "")
    ? []
    : await runLimitsFor(context, pinned);
  // Refused before anything is asked: a call that can't say what it matches.
  const calls = callLimits(beat, limits);
  if (!limits.length) {
    await heartbeat(context, beat);
    return ADMITTED;
  }
  // Queueing on a (limit, value) waits briefly; the rest of the request
  // keeps its own lock timeout. A busy lock aborts the transaction, which
  // ends the setting with it.
  const [{ lock_timeout: before }] = await context.manager.query(
    "SELECT current_setting('lock_timeout') AS lock_timeout",
  );
  await context.manager.query("SET LOCAL lock_timeout = '250ms'");
  const asked = await admitUnder(context, beat, { limits, calls });
  await context.manager.query("SELECT set_config('lock_timeout', $1, true)", [
    before,
  ]);
  return asked.refused ? asked : await settle(context, beat, asked);
}

/**
 * How long a call waits for others under its limits that count calls, and
 * for its own session's. Each holds the lock for two trips to the database,
 * so a burst passes in well under this; the hook gives its whole check 3 s.
 */
const PLACE_WAIT_MS = 1_200;

/**
 * What an admitted call leaves: its dispatch's places, its session's sign of
 * life and, last, its places under the limits that count calls. Their locks
 * are held until the transaction ends and every other call waits for them,
 * so nothing but counting, taking the place and the commit comes after. One
 * that finds the last place gone by then is refused, and leaves nothing.
 */
async function settle(
  context: RuntimeContext,
  beat: Beat,
  asked: Awaited<ReturnType<typeof admitUnder>>,
): Promise<Admission> {
  const { manager } = context;
  const { open } = asked;
  const leave = async () => {
    await holdDispatches(context, beat, asked.dispatches);
    await heartbeat(context, beat);
  };
  if (!open.length) {
    await leave();
    return asked;
  }
  await forgetExpired(context, beat);
  const runId = await connectedRun(context, beat.run);
  await manager.query("SAVEPOINT settling");
  // Over a statement, not each lock it waits for: a session's row is waited
  // for in two steps, and each would have the whole time.
  await manager.query(`SET LOCAL statement_timeout = '${PLACE_WAIT_MS}ms'`);
  await leave();
  await queueOn(context, open);
  const full = await placeCalls(context, beat, { open, runId });
  const refusing = full.find(({ limit }) => limit.mode !== "warn");
  const told = async ({ limit, value, active }: (typeof full)[number]) => {
    const mine = unitOf(context, beat, limitCount(limit));
    const asking = { limit, value, mine, beat };
    const { ahead } = await placeOf(context, asking);
    return { ...(await fullBy(context, asking, ahead)), active };
  };
  if (!refusing) {
    const [first] = full;
    return {
      ...asked,
      warned: asked.warned ?? (first ? await told(first) : null),
    };
  }
  // Its locks are given back with the rest, before the holder is looked up.
  await manager.query("ROLLBACK TO SAVEPOINT settling");
  return { refused: await told(refusing), warned: null, calls: [] };
}

/** A limit whose places one call holds, not its session: a full one ends no session. */
const perCall = (limit: RunLimit) =>
  ["dispatches", "calls"].includes(limitCount(limit));

/** Whether a limit says anything of this call: one it counts, or a session's own. */
function covers(limit: RunLimit, beat: Beat, calls: ReadonlySet<string>) {
  if (!perCall(limit)) return true;
  return countsCalls(limit) ? calls.has(limit.id) : startsDispatch(beat);
}

/**
 * The admission under each limit, in id order: the first that refuses wins.
 * `open`: the places still to be taken, of limits that count calls.
 */
async function admitUnder(
  context: RuntimeContext,
  beat: Beat,
  { limits, calls }: { limits: RunLimit[]; calls: ReadonlySet<string> },
): Promise<
  Admission & {
    dispatches: { limit: RunLimit; value: string }[];
    open: Open[];
  }
> {
  const sorted = limits
    .filter((limit) => covers(limit, beat, calls))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const warned: RunLimitRefusal[] = [];
  const dispatches: { limit: RunLimit; value: string }[] = [];
  const opened: Open[] = [];
  for (const limit of sorted) {
    const counted = limitCount(limit);
    const { value, full, open } = await check(context, beat, limit);
    if (full && limit.mode !== "warn") {
      if (!perCall(limit)) await letGo(context, beat);
      return { refused: full, warned: null, calls: [], dispatches, open: [] };
    }
    if (full) warned.push(full);
    if (value !== null && counted === "dispatches")
      dispatches.push({ limit, value });
    if (value !== null && open) opened.push({ limit, value });
  }
  return {
    refused: null,
    warned: warned[0] ?? null,
    calls: [...calls],
    dispatches,
    open: opened,
  };
}

/** Whether the host's policy (pinned, or live) has run limits. */
export async function limitsRuns(
  context: RuntimeContext,
  pinned: { digest: string | null; workspaceRevision?: string | null },
) {
  return (await runLimitsFor(context, pinned)).length > 0;
}
