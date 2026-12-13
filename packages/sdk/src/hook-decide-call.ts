// A call's preparation once its run limits have answered: its evidence and
// stop, its budgets, and its path locks, which come after the rules; then
// the decision, in the run's lock.
import { allowQuietly } from "./actions.ts";
import type { HookRun } from "./hook-command.ts";
import type { HostDenial } from "./host-denial.ts";
import type { HookPolicy } from "./hook-policy.ts";
import type { budgetExecution } from "./hook-budget-execution.ts";
import { withWarning } from "./limit-on-access.ts";
import {
  deniesCall,
  sendAllTouches,
  touchPlans,
  type Coordination,
  type TouchPlan,
  type TouchTarget,
} from "./hook-touches.ts";
import { hookEvidence } from "./hook-evidence.ts";
import { hookHistory } from "./hook-history.ts";
import { told } from "./hook-telemetry.ts";
import type { Reach } from "./hook-unreachable.ts";
import { readRun } from "./ledger.ts";
import {
  decideToolCall,
  judgeToolCall,
  parseEvent,
  toolIntegrity,
  type LocalHookOptions,
} from "./local-hook.ts";
import { callPlaces, type Environment, type Placement } from "./run-key.ts";
import { countedOnly, judgeInRun, stepOf } from "./judge-in-run.ts";
import { runHook } from "./run-hook.ts";
import { unledgeredStop, watchedStop } from "./run-stop.ts";

/** What preparing a call needs from the hook's evaluation. */
export type CallInput = {
  run: HookRun;
  base: LocalHookOptions;
  env: Environment;
  connected: HookPolicy | null;
  watch: boolean;
  execution: ReturnType<typeof budgetExecution>;
  runs: boolean;
  target: TouchTarget;
  reach: Reach | null;
};

/** The rest of a call's preparation, once its run limits have answered. */
export async function decideCall(
  event: string,
  input: CallInput,
  context: {
    caller: Partial<
      Pick<
        LocalHookOptions,
        | "caller"
        | "accessRefusal"
        | "accessDenial"
        | "pausedAgents"
        | "admission"
        | "dispatchClaims"
        | "unanswered"
        | "watchedDenial"
      >
    >;
    accessWarning: string | undefined;
    /** The call is decided: its claims are its own now. */
    done: () => void;
    /** Gives back the dispatch leases the call's admission took. */
    giveBack: () => void;
    /** The policy denied it, even when a watched call goes ahead. */
    denied: () => void;
  },
) {
  const { run, base, env, watch, execution, runs } = input;
  const { caller, accessWarning } = context;
  const coordinated = { document: run.document, connected: !!input.target };
  const integrity = watch ? toolIntegrity(event, base) : null;
  // The setup guard's refusal already holds, and says more.
  const { refusal: stopped, placed } = integrity
    ? {}
    : stopOf(event, input, caller);
  // Refused whatever the policy says, in audit mode too: a stopped run, a
  // paused agent, a connection that isn't this project's or didn't answer.
  const held = !!(caller.accessRefusal ?? stopped?.accessRefusal);
  const reads =
    integrity || held
      ? { evidence: null, history: null }
      : await readersOf(event, input, { ...base, ...caller });
  const options = {
    ...base,
    ...caller,
    ...stopped,
    watch: watch && !integrity && !held,
    ...reads,
  };
  const prepared = held ? options : await execution.prepare(event, options);
  // Path locks come after the rules: only a change they allow tells the
  // control plane what it touches, or takes a lock. Watched, the rules
  // deny nothing, so every change that goes ahead is told; but past a full
  // run limit its run isn't an active one, so it takes no lock.
  const plans =
    held || caller.watchedDenial ? [] : touchPlans(event, coordinated);
  const allows = () =>
    watch ? !integrity : wouldAllow(event, prepared, { runs, env });
  const asked = plans.length > 0 && allows();
  const coordination: Coordination = asked
    ? await sendAllTouches(plans, { target: input.target, env })
    : {};
  return () => {
    const decide = (options: LocalHookOptions) => {
      try {
        // runHook gives back what a denied call claimed; past here, the call owns them.
        const result = runs
          ? runHook(event, options, env, placed)
          : decideToolCall(event, options);
        context.done();
        return result;
      } catch (error) {
        context.giveBack();
        throw error;
      }
    };
    const locked =
      coordination.refusal ??
      coordination.held ??
      (!asked && plans.some(locksAsked) && allows() ? raced : undefined);
    const result = withWarning(
      decide(
        locked ? lockedOut(prepared, coordination, locked, watch) : prepared,
      ),
      accessWarning,
    );
    if (deniesCall(result)) context.denied();
    return watch && !held
      ? { ...(integrity ?? allowQuietly), stderr: result.stderr }
      : result;
  };
}

/**
 * The run's stop, where its decision in the run's lock doesn't hold it:
 * rules that keep no ledger still honour a local `nodrail stop`, and so
 * does a watched call, whose decision there holds nothing back. A ledger
 * that can't say there is none refuses the call too.
 */
function stopOf(
  event: string,
  { base, env, watch, runs }: CallInput,
  { accessRefusal }: { accessRefusal?: string },
): Partial<ReturnType<typeof watchedStop>> {
  if (accessRefusal) return {};
  if (watch) return watchedStop(event, env, base);
  return runs || base.controlPlaneStops
    ? {}
    : { refusal: unledgeredStop(event, env) };
}

/** What the call's gates read: evidence, and the history saved queries answer from. */
async function readersOf(
  event: string,
  input: CallInput,
  options: LocalHookOptions,
) {
  const { run, base, env, connected, reach } = input;
  const [evidence, history] = await Promise.all([
    hookEvidence(event, base, {
      env,
      file: run.values.evidence,
      config: connected ? connected.evidence : undefined,
    }),
    hookHistory(event, options, { env, connected, reach }),
  ]);
  return { evidence, history };
}

/**
 * A change its path locks refuse: a held lock is named as what denied it.
 * Watched, the change goes ahead past it.
 */
const lockedOut = (
  prepared: LocalHookOptions,
  coordination: Coordination,
  locked: string,
  watch: boolean,
): LocalHookOptions => {
  const denial: HostDenial | null = coordination.lock
    ? { kind: "path_lock", id: coordination.lock }
    : null;
  if (watch)
    return {
      ...prepared,
      watchedDenial: {
        reason: "path_lock",
        refusal: locked,
        ...(denial ? { denial } : {}),
      },
    };
  return {
    ...prepared,
    accessRefusal: locked,
    ...(coordination.held && denial ? { accessDenial: denial } : {}),
  };
};

/** A change the rules first denied, and allow by the time they decide. */
const raced =
  "Nodrail: this change was allowed only after its path locks were checked, so they weren't asked for. Retry.";

const locksAsked = (plan: TouchPlan) =>
  "refusal" in plan || plan.locks.length > 0;

/**
 * Whether the call would be allowed now: by the rules, the gates and the
 * budgets, with the run's history as it stands, recording nothing. The
 * decision itself is taken later, in the run's lock; if this can't tell,
 * the call is taken to be allowed, so its locks are still asked for.
 */
function wouldAllow(
  event: string,
  options: LocalHookOptions,
  context: { runs: boolean; env: Environment },
) {
  const quiet = { ...options, observe: null };
  try {
    const parsed = parseEvent(event) ?? {};
    const { work, project } = context.runs
      ? callPlaces(parsed, context.env, { pin: false })
      : { work: null, project: null };
    const judged = (place: Placement | null, options: LocalHookOptions) =>
      place?.run
        ? judgeInRun(
            event,
            options,
            {
              run: place.run,
              step: stepOf(parsed, options),
              events: readRun(place.directory, place.run),
            },
            place,
          )
        : judgeToolCall(event, options);
    return (
      told(judged(work, quiet)) === "allow" &&
      (!project || told(judged(project, countedOnly(quiet))) === "allow")
    );
  } catch {
    return true;
  }
}
