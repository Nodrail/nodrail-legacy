// Loop guards (engine level 6, document version 5): an agent repeating the
// same call, or the same call failing again and again, is denied with a
// reason that names the repeat, so it changes course and retries. Pure: the
// history comes from the run's ledger, passed in with every decision. Only
// zod and types here, so the document schemas can read it without a cycle.
import { z } from "zod";
import { countsOperation } from "./commands.ts";
import type { RunEvent } from "./runs.ts";

/** The engine level loop guards need in a rules file. */
export const GUARD_ENGINE_LEVEL = 6;

const key = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/);

/** How many identical calls (or failures) in a row a guard allows. */
export const GUARD_COUNT = { min: 2, max: 100 } as const;

/**
 * A guard as the document carries it. `repeats`: `count` identical calls in
 * a row are allowed and the next one is denied. `failures`: after `count`
 * identical failures in a row, the next identical call is denied. `tool`,
 * `operation` and `agent` narrow what it watches, as a rule's would.
 */
export const loopGuard = z
  .object({
    id: key,
    name: z.string().trim().min(1).max(120),
    kind: z.enum(["repeats", "failures"]),
    count: z.number().int().min(GUARD_COUNT.min).max(GUARD_COUNT.max),
    tool: z
      .string()
      .regex(/^[a-z0-9_-]{1,64}$/)
      .nullable(),
    operation: z
      .string()
      .regex(/^[a-z0-9_.-]{1,128}$/)
      .nullable(),
    agent: key.nullable(),
    // oxlint-disable-next-line unicorn/no-thenable -- the roadmap fixes the field as `then: "deny" | "stop_run"`, a string, never a function
    then: z.enum(["deny", "stop_run"]),
  })
  .strict();
export type LoopGuard = z.infer<typeof loopGuard>;

/**
 * The call being decided, as the ledger will record it: the action's tool
 * and operation, its input digest (`fingerprint(tool_input)`) and the agent
 * it is recorded under. Without a digest no call is identical to it.
 */
export type GuardCall = {
  tool: string;
  operation: string;
  input: string | null;
  agent: string;
};

export type GuardState = {
  id: string;
  name: string;
  kind: LoopGuard["kind"];
  /** The identical calls (or failures) in a row before this one. */
  streak: number;
  limit: number;
  /** Whether it denies this call. */
  held: boolean;
  tool: string;
  /** `then: stop_run`: denying the call stops the run too. */
  stopsRun: boolean;
};

type Action = Extract<RunEvent, { type: "action" }>;

const covers = (guard: LoopGuard, call: GuardCall) =>
  (guard.tool === null || guard.tool === call.tool) &&
  (guard.operation === null ||
    countsOperation(guard.operation, call.operation)) &&
  (guard.agent === null || guard.agent === call.agent);

const identical = (event: Action, call: GuardCall) =>
  call.input !== null &&
  event.input_sha256 === call.input &&
  event.tool === call.tool &&
  event.operation === call.operation;

/** The calling agent's actions, newest first: other agents never break a streak. */
function actionsOf(events: readonly RunEvent[], agent: string) {
  const actions: Action[] = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.type === "action" && event.agent === agent) actions.push(event);
  }
  return actions;
}

/** Each keyed call's outcome, as its result entry recorded it; the first word stands. */
function outcomes(events: readonly RunEvent[]) {
  const said = new Map<string, "succeeded" | "failed">();
  for (const event of events)
    if (event.type === "action.result" && !said.has(event.key))
      said.set(event.key, event.execution);
  return said;
}

/** Identical actions in a row, denied attempts included. */
function repeats(actions: readonly Action[], call: GuardCall) {
  let streak = 0;
  for (const action of actions) {
    if (!identical(action, call)) break;
    streak += 1;
  }
  return streak;
}

/**
 * Identical failures in a row. An identical attempt with no outcome (it was
 * denied, or never said) neither counts nor breaks the streak, so repeating
 * a denied call keeps it denied; a success, or any other call, closes it.
 */
function failures(
  actions: readonly Action[],
  call: GuardCall,
  said: ReadonlyMap<string, "succeeded" | "failed">,
) {
  let streak = 0;
  for (const action of actions) {
    if (!identical(action, call)) break;
    const outcome = action.key ? said.get(action.key) : undefined;
    if (outcome === "succeeded") break;
    if (outcome === "failed") streak += 1;
  }
  return streak;
}

/**
 * Where each guard that covers the call stands, from the run's history. No
 * history counts nothing, so a guard never holds a call outside a run.
 */
export function guardStates(
  guards: readonly LoopGuard[],
  events: readonly RunEvent[] | null,
  call: GuardCall,
): GuardState[] {
  const relevant = guards.filter((guard) => covers(guard, call));
  if (!relevant.length) return [];
  const actions = actionsOf(events ?? [], call.agent);
  const said = relevant.some((guard) => guard.kind === "failures")
    ? outcomes(events ?? [])
    : new Map<string, "succeeded" | "failed">();
  return relevant.map((guard) => {
    const streak =
      guard.kind === "repeats"
        ? repeats(actions, call)
        : failures(actions, call, said);
    return {
      id: guard.id,
      name: guard.name,
      kind: guard.kind,
      streak,
      limit: guard.count,
      held: streak >= guard.count,
      tool: call.tool,
      stopsRun: guard.then === "stop_run",
    };
  });
}

/**
 * What a guard found, naming the repeat and never the input: a stop's
 * reason, and the start of a denial's.
 */
export function guardFinding(state: GuardState) {
  const did = state.kind === "repeats" ? "ran" : "failed";
  return `guard ${state.id}: ${state.tool} ${did} with the same input ${state.streak} times in a row (limit ${state.limit})`;
}

/**
 * Why a guard denies. A plain guard tells the agent to change course and
 * retry; one with `then: stop_run` says the run is stopped, since retrying
 * there is denied too. The hook prefixes it with `Nodrail: `.
 */
export function explainGuard(state: GuardState) {
  return state.stopsRun
    ? `${guardFinding(state)}, so the run is stopped. A person can resume it in the console or with nodrail resume.`
    : `${guardFinding(state)}. Change the approach or the input, then retry.`;
}
