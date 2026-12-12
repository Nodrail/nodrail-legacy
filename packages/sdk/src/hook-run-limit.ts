// Run limits at the hook. A control plane counts every limit; the hook only
// reads what a dispatch's value is, from its brief, and refuses one it
// can't read. Without one, a limit across the project that counts sessions
// or dispatches is counted here, in this clone's lease store
// (lease-store.ts), by (limit, value); any other limit counts what no
// machine sees alone, so the calls it covers are denied (or, with
// `mode: warn`, said to be uncounted). Which events start and end a
// dispatch is the host adapter's (host-dispatch.ts).
import { randomUUID } from "node:crypto";
import { nonEmptyText, type HookResult } from "./actions.ts";
import { deniesCall } from "./hook-touches.ts";
import { callStart, heldBy, holdsSlot, perCall } from "./call-limits.ts";
import {
  COORDINATION_NEEDS_CONNECTION,
  countedLocally,
  countsCalls,
  limitCount,
  limitPer,
  SESSION_HEARTBEAT_EVENTS,
  type RunLimit,
} from "./coordination-rules.ts";
import type { HostDenial } from "./host-denial.ts";
import { dispatchStart } from "./host-dispatch.ts";
import { currentKeys } from "./hook-keys.ts";
import { legacyGroup } from "./lease-carry.ts";
import type { FullLease, LeaseClaim } from "./lease-store.ts";
import { callDurations } from "./lease-durations.ts";
import { admitWaiting, fullAnswer } from "./limit-wait.ts";
import { noting, recordWait } from "./record-wait.ts";
import {
  admitAcross,
  countsOnMachine,
  leaseStores,
  releaseAcross,
  renewAcross,
  peekAcross,
  type LeaseStore,
} from "./lease-stores.ts";
import { ledgerDirectory, readWholeRun } from "./ledger.ts";
import {
  cannot,
  combined,
  dispatchValues,
  said,
  valueOf,
  type RunLimitAnswer,
} from "./limit-values.ts";
import { parseEvent } from "./local-hook.ts";
import { keysOf, runLimitsOf, type PolicyDocument } from "./policies.ts";
import { runKey, type Environment } from "./run-key.ts";
import { latestStop } from "./run-stop.ts";
import type { LimitWait } from "./run-waited.ts";
import type { WatchedDenial } from "./run-watched.ts";

export { dispatchValues, type RunLimitAnswer } from "./limit-values.ts";
export { fullAnswer } from "./limit-wait.ts";
export {
  releaseDispatchOutcome,
  releaseSubagentCalls,
} from "./lease-give-back.ts";
import { giveBack, keyLimitsOf, onMachine } from "./lease-give-back.ts";

/** Where the hook is: its policy, whether a control plane counts runs, and its settings. */
export type RunLimitPlace = {
  document: PolicyDocument;
  connected: boolean;
  host?: string;
  env?: Environment;
  now?: Date;
  /** The hook only watches: a full limit holds no call back, so none waits. */
  watch?: boolean;
};

const SIGNS_OF_LIFE = new Set<unknown>([
  ...SESSION_HEARTBEAT_EVENTS,
  "PreToolUse",
]);

/** A limit this hook can't count: refused as before, or warned of. */
const uncounted = (limit: RunLimit): RunLimitAnswer =>
  said(
    limit,
    limit.mode === "warn"
      ? `Nodrail: warning: run limit ${limit.id} isn't counted here: ${COORDINATION_NEEDS_CONNECTION}.`
      : `Nodrail: ${COORDINATION_NEEDS_CONNECTION}.`,
  );

/** Whether a run was stopped in this repository's ledger (`nodrail stop`). */
export const stoppedIn = (ledger: string) => (run: string) => {
  try {
    return latestStop(readWholeRun(ledger, run)) !== null;
  } catch {
    return false;
  }
};

type Here = Required<Pick<RunLimitPlace, "document" | "env" | "now">> & {
  host?: string;
  watch?: boolean;
  attemptId: string;
};

/** The call's run and its keys' values, or why its limits can't count it. */
function runOf(
  event: Record<string, unknown>,
  asked: RunLimit[],
  place: Here,
):
  | { run: string; session: string; keys: Record<string, string> }
  | RunLimitAnswer {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  try {
    const run = runKey(cwd, session, place.env, { pin: false });
    if (!run || !session)
      return combined(
        asked.map((limit) =>
          cannot(limit, "its run can't be told (it has no session id)"),
        ),
      );
    const keys = currentKeys(cwd, run, place.env, keysOf(place.document));
    return { run, session, keys };
  } catch (error) {
    const why = `its run couldn't be named (${(error as Error).message})`;
    return combined(asked.map((limit) => cannot(limit, why)));
  }
}

type Claim = LeaseClaim & { of: RunLimit };

type Claiming = {
  document: PolicyDocument;
  keys: Record<string, string>;
  start: ReturnType<typeof dispatchStart>;
  /** The call a limit that counts calls holds a slot for. */
  call: ReturnType<typeof callStart> | null;
};

/** What each limit claims for the call, and the ones that refuse it first. */
function claimsOf(asked: RunLimit[], input: Claiming) {
  const answers: RunLimitAnswer[] = [];
  const claims: Claim[] = [];
  const { start } = input;
  const counted = start && !("unsupported" in start) ? start : null;
  for (const limit of asked) {
    const held = heldBy(limit, input);
    if ("answer" in held) {
      answers.push(held.answer);
      continue;
    }
    const valued = valueOf(limit, { ...input, start: counted });
    if ("answer" in valued) answers.push(valued.answer);
    if (!("value" in valued)) continue;
    const field = limitPer(limit)?.brief;
    claims.push({
      of: limit,
      limit: {
        id: limit.id,
        max: limit.max,
        mode: limit.mode,
        count: limitCount(limit),
      },
      value: valued.value,
      ...held,
      ...(field !== undefined && valued.raw !== undefined
        ? { legacy: legacyGroup(limit.id, field, valued.raw) }
        : {}),
    });
  }
  return { answers, claims };
}

/** Only a sign of life: what its session holds is renewed. */
function renew(event: Record<string, unknown>, place: Here) {
  const session = nonEmptyText(event.session_id);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  try {
    if (session)
      renewAcross(
        leaseStores(cwd, place.env, onMachine(place.document)),
        session,
        place.now,
        keyLimitsOf(place.document),
      );
  } catch {
    // One renewal missed: a lease runs out only after a long silence.
  }
}

/**
 * What each full limit says of the call. How long its recent calls took is
 * read only here, once one is full.
 */
function fullAnswers(
  fulls: readonly FullLease[],
  claims: readonly Claim[],
  {
    at,
    wait,
    stores,
  }: { at: Date; wait: LimitWait | null; stores: readonly LeaseStore[] },
) {
  if (!fulls.length) return [];
  const waited = wait?.outcome === "denied" ? wait.wait : null;
  const took = stores.flatMap(({ directory }) => callDurations(directory, at));
  return fulls.map((full) => {
    const claim = claims.find((each) => each.limit.id === full.limit.id)!;
    return fullAnswer(full, claim.value, at, { ...claim.of, waited, took });
  });
}

/**
 * The limits this machine counts, for one sign of life of a session: the
 * leases its run and, on a dispatch, the dispatch take, keep or give back,
 * and the limits it finds full. Locally any declared key counts, shared or
 * not: its value never leaves the machine here.
 */
function countHere(
  event: Record<string, unknown>,
  limits: RunLimit[],
  place: Here,
): RunLimitAnswer {
  const pre = event.hook_event_name === "PreToolUse";
  const start = pre ? dispatchStart(event, place.host) : null;
  // A limit that counts calls asks only of a call its matcher covers.
  const holding = pre
    ? limits.filter(
        (limit) =>
          countsCalls(limit) && holdsSlot(limit, event, place.host, place.now),
      )
    : [];
  const call = holding.length ? callStart(event) : null;
  // Dispatch limits say nothing of a call that starts none.
  const asked = limits.filter((limit) =>
    countsCalls(limit)
      ? holding.includes(limit)
      : limitCount(limit) !== "dispatches" || start,
  );
  if (!asked.length) return (renew(event, place), {});
  const named = runOf(event, asked, place);
  if (!("run" in named)) return named;
  const { answers, claims } = claimsOf(asked, {
    document: place.document,
    keys: named.keys,
    start,
    call,
  });
  // Refused before counting: nothing is taken.
  if (answers.some((answer) => answer.refusal)) return combined(answers);
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  let result: ReturnType<typeof admitAcross>;
  let wait: LimitWait | null;
  let at = place.now;
  let stores: LeaseStore[];
  let ledger: string;
  try {
    ledger = ledgerDirectory(cwd, place.env);
    stores = leaseStores(cwd, place.env, countsOnMachine(limits));
    const base = {
      session: named.session,
      run: named.run,
      claims,
      counted: limits.filter((limit) => !perCall(limit)),
      attempt: place.attemptId,
      agent: nonEmptyText(event.agent_id) ?? undefined,
      stopped: stoppedIn(ledger),
      keyLimits: keyLimitsOf(place.document),
    };
    ({ result, wait, at } = admitWaiting(
      {
        admit: (now, lockWait) =>
          admitAcross(stores, { ...base, now, lockWait }),
        peek: (now) => peekAcross(stores, { ...base, now }),
      },
      // Without its limits' waits, a refusal is answered at once.
      place.watch ? [] : limits,
      place.now,
    ));
  } catch (error) {
    const why = `its lease couldn't be kept (${(error as Error).message})`;
    return combined([...answers, ...claims.map(({ of }) => cannot(of, why))]);
  }
  answers.push(...fullAnswers(result.full, claims, { at, wait, stores }));
  const dispatched =
    result.created && claims.some((claim) => claim.call !== undefined);
  const { run } = named;
  return noting(
    combined([
      ...answers,
      ...(dispatched ? [{ dispatchClaims: [place.attemptId] }] : []),
    ]),
    recordWait(event, wait, { ledger, run, host: place.host, at }),
  );
}

/** Gives back the leases one admission took, once its call is denied after all. */
export function rollbackDeniedDispatch(
  place: { cwd: string; env: Environment },
  attempts: string[] | undefined,
  result?: HookResult,
) {
  if (
    !attempts?.length ||
    (result && !deniesCall(result) && result.exitCode === 0)
  )
    return;
  try {
    const stores = leaseStores(place.cwd, place.env, "existing");
    for (const attempt of attempts) releaseAcross(stores, { attempt });
  } catch {
    // Unresolved claims stay counted until the session stops or ends.
  }
}

/** On a call, the limits no machine counts alone: refused, or warned of. */
function notCountedHere(
  event: Record<string, unknown>,
  limits: RunLimit[],
  host: string | undefined,
) {
  if (event.hook_event_name !== "PreToolUse") return [];
  const dispatching = dispatchStart(event, host) !== null;
  return limits
    .filter(
      (limit) =>
        !countedLocally(limit) &&
        (limitCount(limit) !== "dispatches" || dispatching),
    )
    .map(uncounted);
}

/**
 * Run limits for a hook, asked before the rules on every sign of life of
 * a session (a call, its start, a prompt, a notice, a stop; its end gives
 * its leases back). Connected, only a dispatch's brief is read here; the
 * control plane counts. Only a call (PreToolUse) can be refused; any other
 * event is told what a call would be.
 */
export function runLimitGate(
  stdin: string,
  place: RunLimitPlace,
): RunLimitAnswer {
  const limits = runLimitsOf(place.document);
  if (!limits.length) return {};
  if (place.connected) return dispatchValues(stdin, place).answer;
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  const name = event?.hook_event_name;
  if (!event || !SIGNS_OF_LIFE.has(name)) return {};
  const env = place.env ?? process.env;
  const here = limits.filter(countedLocally);
  if (here.length)
    giveBack(event, env, keyLimitsOf(place.document), {
      calls: here.some(countsCalls),
      machine: countsOnMachine(here),
      host: place.host,
    });
  if (name === "SessionEnd") return {};
  const answers = notCountedHere(event, limits, place.host);
  const attemptId = randomUUID();
  if (here.length)
    answers.push(
      countHere(event, here, {
        document: place.document,
        env,
        now: place.now ?? new Date(),
        host: place.host,
        watch: place.watch,
        attemptId,
      }),
    );
  const answer = combined(answers);
  // Refused by another limit: what this attempt took is given back.
  if (answer.refusal && answer.dispatchClaims?.length) {
    rollbackDeniedDispatch(
      { cwd: nonEmptyText(event.cwd) ?? process.cwd(), env },
      answer.dispatchClaims,
    );
    const { dispatchClaims: _, ...rest } = answer;
    return rest;
  }
  return answer;
}

/** Where a hook's run limits are asked: its policy and clock. */
export const runLimitPlace = (
  run: { document: PolicyDocument; now: Date },
  options: { host?: string; keyHost?: string },
  { connected, watch }: { connected: boolean; watch: boolean },
  env: Environment,
): RunLimitPlace => ({
  document: run.document,
  connected,
  watch,
  host: options.keyHost ?? options.host,
  env,
  now: run.now,
});

/** A run limit's refusal that a watched call goes ahead past. */
export const pastLimit = (
  refusal: string,
  denial?: HostDenial,
): WatchedDenial => ({
  reason: "limit",
  refusal,
  ...(denial ? { denial } : {}),
});

/**
 * The access check's answer with the run limits' own: their refusal, as
 * what denies the call (or, watched, what it goes ahead past), or their
 * warning next to the access check's. A refused call holds no slot either
 * way, so what audit mode counts is what enforcement would.
 */
export function withRunLimits<
  T extends {
    accessRefusal?: string;
    accessDenial?: HostDenial;
    accessWarning?: string;
    watchedDenial?: WatchedDenial;
  },
>(access: T, gate: RunLimitAnswer, watch = false): T {
  const claims = gate.dispatchClaims
    ? { dispatchClaims: gate.dispatchClaims }
    : {};
  if (gate.refusal && watch)
    return {
      ...access,
      ...claims,
      watchedDenial:
        access.watchedDenial ?? pastLimit(gate.refusal, gate.denial),
    };
  if (gate.refusal)
    return {
      ...access,
      ...claims,
      accessRefusal: gate.refusal,
      ...(gate.denial ? { accessDenial: gate.denial } : {}),
    };
  const warning = [access.accessWarning, gate.warning]
    .filter(Boolean)
    .join("\n");
  return warning
    ? { ...access, ...claims, accessWarning: warning }
    : { ...access, ...claims };
}

/** A call a full run limit only warns of: it goes ahead, told so. */
export const withWarning = (
  result: HookResult,
  warning: string | undefined,
): HookResult =>
  warning ? { ...result, stderr: `${result.stderr}${warning}\n` } : result;
