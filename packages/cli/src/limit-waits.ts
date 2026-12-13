// How calls waited for run limits' slots, and how long the calls under each
// limit take: what `nodrail runs audit` and `nodrail leases list` show to
// answer one question, whether the wait a limit may declare is long enough.
// Waits come from this clone's run ledger; how long calls took, from the
// lease stores this clone counts in.
import {
  callDurations,
  leaseStores,
  MAX_WAITS,
  median,
  readRuns,
  type CallDuration,
} from "@nodrail/sdk/ledger";
import { visible } from "./api.ts";
import { table } from "./format.ts";

/** The most seconds a limit may hold a call (`wait`, run-limits.md). */
export const LONGEST_WAIT = 10;

export type LimitWaits = {
  limit: string;
  /** Calls that waited for its slot, and how that ended. */
  waited: number;
  admitted: number;
  denied: number;
  /** Denied after the longest wait a limit may declare. */
  denied_at_longest_wait: number;
  typical_wait_ms: number | null;
  longest_wait_ms: number | null;
  /** The last calls under it that ended, at most 20: how long each took. */
  calls: { count: number; typical_ms: number; longest_ms: number } | null;
};

export type Waits = {
  /** Calls that waited, under any limit. */
  total: number;
  limits: LimitWaits[];
};

type Runs = ReturnType<typeof readRuns>;

/** The waits of `runs` at or after `after`, and how long calls took, by limit. */
export function waitsOf(
  runs: Runs,
  after: number,
  durations: readonly CallDuration[] = [],
): Waits {
  const events = runs
    .flatMap(({ events }) => events)
    .filter((event) => event.type === "run.waited")
    .filter(({ at }) => Date.parse(at) >= after);
  const took = durations.filter(({ at }) => Date.parse(at) >= after);
  const ids = new Set([
    ...events.flatMap(({ limits }) => limits),
    ...took.map(({ limit }) => limit),
  ]);
  const limits = [...ids].sort().map((limit): LimitWaits => {
    const mine = events.filter(({ limits }) => limits.includes(limit));
    const denied = mine.filter(({ outcome }) => outcome === "denied");
    const waited = mine.map(({ waited_ms }) => waited_ms);
    const calls = took.flatMap((call) =>
      call.limit === limit ? [call.ms] : [],
    );
    return {
      limit,
      waited: mine.length,
      admitted: mine.filter(({ outcome }) => outcome === "admitted").length,
      denied: denied.length,
      denied_at_longest_wait: denied.filter(({ wait }) => wait >= LONGEST_WAIT)
        .length,
      typical_wait_ms: median(waited),
      longest_wait_ms: waited.length ? Math.max(...waited) : null,
      calls: calls.length
        ? {
            count: calls.length,
            typical_ms: median(calls)!,
            longest_ms: Math.max(...calls),
          }
        : null,
    };
  });
  return { total: events.length, limits };
}

/** The runs that keep no more waits, so the counts may miss later ones. */
export const fullRunNotes = (runs: Runs) =>
  runs
    .filter(
      ({ events }) =>
        events.filter(({ type }) => type === "run.waited").length >= MAX_WAITS,
    )
    .map(
      ({ run }) =>
        `Run ${visible(run)} has ${MAX_WAITS} waits, the most a run keeps: any later ones aren't counted.`,
    );

/** How long the calls under this clone's limits took, in every store it counts in. */
export const durationsIn = (
  cwd: string,
  env: Record<string, string | undefined>,
  now: Date,
) =>
  leaseStores(cwd, env, "existing").flatMap(({ directory }) =>
    callDurations(directory, now),
  );

/** 800 ms, 4.2 s, 45 s, 4 min. */
function length(ms: number | null) {
  if (ms === null) return "-";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1000;
  if (seconds < 10) return `${Math.round(seconds * 10) / 10} s`;
  return seconds < 120
    ? `${Math.round(seconds)} s`
    : `${Math.round(seconds / 60)} min`;
}

/** Whether a limit's wait is long enough, as far as its numbers say. */
function verdict(each: LimitWaits) {
  const { limit, waited, denied, denied_at_longest_wait: capped } = each;
  if (!waited) return null;
  const unanswered = waited - each.admitted - denied;
  if (!denied)
    return unanswered
      ? `${limit}: ${unanswered} of ${waited} waits ended without an answer from the control plane.`
      : `${limit}: every call that waited got a slot.`;
  const of = `${denied} of ${waited} waits ended in a denial`;
  if (!capped)
    return `${limit}: ${of}, none after the longest wait: \`wait\` can go up to ${LONGEST_WAIT}.`;
  return `${limit}: ${of}, ${capped} after ${LONGEST_WAIT} s, the longest a call may wait.`;
}

export function waitsText(waits: Waits) {
  return [
    table([
      [
        "LIMIT",
        "WAITED",
        "GOT IN",
        "DENIED",
        "TYPICAL WAIT",
        "LONGEST WAIT",
        "ITS CALLS TAKE",
      ],
      ...waits.limits.map((each) => [
        each.limit,
        String(each.waited),
        String(each.admitted),
        String(each.denied),
        length(each.typical_wait_ms),
        length(each.longest_wait_ms),
        each.calls
          ? `${length(each.calls.typical_ms)}, at most ${length(each.calls.longest_ms)} (last ${each.calls.count})`
          : "not known yet",
      ]),
    ]),
    ...waits.limits.flatMap((each) => verdict(each) ?? []),
  ];
}
