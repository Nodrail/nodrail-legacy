// Run limits at the hook. A control plane counts every limit but one across
// this machine, which is counted here either way; of the rest the hook only
// reads what a dispatch's value is, from its brief, and refuses one it
// can't read, and which calls a limit that counts calls matches
// (shared-calls.ts). Without one, a limit across the project that counts sessions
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
  countedByServer,
  countedLocally,
  countsCalls,
  limitCount,
  limitPer,
  SESSION_HEARTBEAT_EVENTS,
  type RunLimit,
} from "./coordination-rules.ts";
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
  placesOf,
  releaseAcross,
  releaseAt,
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
import { callFolder, callRun, type Environment } from "./run-key.ts";
import { latestStop } from "./run-stop.ts";
import type { LimitWait } from "./run-waited.ts";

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
  /** False: a full limit is answered at once. */
  waits?: boolean;
  /** A connected project: the control plane may hold places meanwhile. */
  connected?: boolean;
  /** Only says what is full: nothing is taken. */
  look?: boolean;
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
  try {
    const run = callRun(event, place.env, { pin: false });
    if (!run || !session)
      return combined(
        asked.map((limit) =>
          cannot(limit, "its run can't be told (it has no session id)"),
        ),
      );
    const keys = currentKeys(
      callFolder(event),
      run,
      place.env,
      keysOf(place.document),
    );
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
  try {
    if (session)
      renewAcross(
        leaseStores(callFolder(event), place.env, onMachine(place.document)),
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
  const cwd = callFolder(event);
  let result: ReturnType<typeof admitAcross>;
  let wait: LimitWait | null;
  let at = place.now;
  let stores: LeaseStore[];
  let ledger: string;
  try {
    ledger = ledgerDirectory(cwd, place.env);
    stores = leaseStores(cwd, place.env, countsOnMachine(limits));
    const base: Parameters<typeof peekAcross>[1] = {
      session: named.session,
      run: named.run,
      claims,
      counted: limits.filter((limit) => !perCall(limit)),
      attempt: place.attemptId,
      agent: nonEmptyText(event.agent_id) ?? undefined,
      now: place.now,
      stopped: stoppedIn(ledger),
      keyLimits: keyLimitsOf(place.document),
    };
    if (place.look) {
      const full = peekAcross(stores, base);
      return combined(fullAnswers(full, claims, { at, wait: null, stores }));
    }
    ({ result, wait, at } = admitWaiting(
      {
        admit: (now, lockWait) =>
          admitAcross(stores, { ...base, now, lockWait }),
        peek: (now) => peekAcross(stores, { ...base, now }),
      },
      // Without its limits' waits, a refusal is answered at once. No
      // limit waits in a connected project: its call may hold a place the
      // control plane gave it, and its requests take time of their own.
      place.watch || place.connected || place.waits === false ? [] : limits,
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
  event: Record<string, unknown>,
  env: Environment,
  attempts: string[] | undefined,
  result?: HookResult,
) {
  if (
    !attempts?.length ||
    (result && !deniesCall(result) && result.exitCode === 0)
  )
    return;
  try {
    releaseAt(event, env, "existing", (stores) => {
      for (const attempt of attempts) releaseAcross(stores, { attempt });
    });
  } catch {
    // Unresolved claims stay counted until the session stops or ends.
  }
}

/** On a call, the limits no machine counts alone: refused, or warned of. */
function notCountedHere(
  event: Record<string, unknown>,
  limits: RunLimit[],
  host: string | undefined,
  now: Date,
) {
  if (event.hook_event_name !== "PreToolUse") return [];
  const dispatching = dispatchStart(event, host) !== null;
  return limits
    .filter(
      (limit) =>
        !countedLocally(limit) &&
        (limitCount(limit) !== "dispatches" || dispatching) &&
        (!countsCalls(limit) || holdsSlot(limit, event, host, now)),
    )
    .map(uncounted);
}

/**
 * `countHere` in the call's project and, when it runs elsewhere, there too:
 * the project's pass counted it across the machine, and waited for a place
 * if its limits wait.
 */
function countEverywhere(
  event: Record<string, unknown>,
  limits: RunLimit[],
  place: Here,
) {
  if (!limits.length) return [];
  const apart = limits.filter((limit) => !countsOnMachine([limit]));
  return placesOf(event, place.env).map((counted, at) =>
    at === 0
      ? countHere(counted, limits, place)
      : countHere(counted, apart, { ...place, waits: false }),
  );
}

/**
 * Run limits for a hook, asked before the rules on every sign of life of
 * a session (a call, its start, a prompt, a notice, a stop; its end gives
 * its leases back). Connected, only limits across this machine are counted
 * here, and a dispatch's brief is read for the control plane, which counts
 * the rest. Only a call (PreToolUse) can be refused; any other
 * event is told what a call would be.
 */
export function runLimitGate(
  stdin: string,
  place: RunLimitPlace,
): RunLimitAnswer {
  const limits = runLimitsOf(place.document);
  if (!limits.length) return {};
  const shared = place.connected ? dispatchValues(stdin, place).answer : {};
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  const name = event?.hook_event_name;
  if (!event || !SIGNS_OF_LIFE.has(name)) return shared;
  const env = place.env ?? process.env;
  const here = limits.filter(
    place.connected ? (limit) => !countedByServer(limit) : countedLocally,
  );
  if (here.length)
    giveBack(event, env, keyLimitsOf(place.document), {
      calls: here.some(countsCalls),
      machine: countsOnMachine(here),
      host: place.host,
    });
  if (name === "SessionEnd") return {};
  const now = place.now ?? new Date();
  const answers = place.connected
    ? [shared]
    : notCountedHere(event, limits, place.host, now);
  const attemptId = randomUUID();
  const asked = {
    document: place.document,
    env,
    now,
    connected: place.connected,
    host: place.host,
    watch: place.watch,
    attemptId,
  };
  answers.push(...countEverywhere(event, here, asked));
  const answer = combined(answers);
  // Refused by another limit: what this attempt took is given back.
  if (answer.refusal && answer.dispatchClaims?.length) {
    rollbackDeniedDispatch(event, env, answer.dispatchClaims);
    const { dispatchClaims: _, ...rest } = answer;
    return rest;
  }
  return answer;
}

/**
 * What a full limit across this machine says of a call, taking nothing:
 * looked at before the control plane is asked to count the call, so it
 * isn't given a place there that this machine then refuses.
 */
export function fullOnMachine(
  event: Record<string, unknown>,
  place: Pick<RunLimitPlace, "document" | "host"> & {
    env: Environment;
    now: Date;
  },
): RunLimitAnswer {
  const here = runLimitsOf(place.document).filter(
    (limit) => !countedByServer(limit),
  );
  if (!here.length) return {};
  return countHere(event, here, {
    ...place,
    connected: true,
    look: true,
    attemptId: randomUUID(),
  });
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
