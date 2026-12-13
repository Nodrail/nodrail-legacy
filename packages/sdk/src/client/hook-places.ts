// The runs a call is in: the one where it runs, which Cloud decides it in, and
// its session's project's when that is another, whose stop holds too.
import { type ToolInput as Input } from "../actions.ts";
import { callerCandidate, resolveHookCaller } from "../hook-runs.ts";
import { asSent, callFolder, callRun } from "../run-key.ts";
import { authorize } from "./authorize.ts";
import type { Decision, NodrailClient, RunRef } from "./client.ts";
import { Blocked } from "./errors.ts";
import type { Environment } from "./connection.ts";
import { hookContractFields } from "./hook-contracts.ts";
import type { ActionDescriptor } from "./protocol.ts";
import { revisionAt } from "./subject.ts";

export type HookEvent = {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  tool_use_id?: unknown;
  cwd?: unknown;
  duration_ms?: unknown;
  is_interrupt?: unknown;
  tool_response?: unknown;
  session_id?: unknown;
  source?: unknown;
  agent_id?: unknown;
  agent_type?: unknown;
  agent_name?: unknown;
  session_agent?: unknown;
  last_assistant_message?: unknown;
};

/** The step taking a call, from the subagent fields Claude Code adds. */
export function stepOf(event: HookEvent) {
  return resolveHookCaller(event, "unnamed").step;
}

/**
 * The run a call belongs to: NODRAIL_RUN, else the key pinned to the session
 * (`<repo>/<branch>`, or `session:<id>` on the default branch), the same rule
 * the local ledger uses. Without one, no run is sent.
 */
export function runOf(event: HookEvent, env: Environment): RunRef | undefined {
  const key = callRun(event, env);
  if (!key) return undefined;
  const step = stepOf(event);
  return step ? { key, step } : { key };
}

export const timedOut: Decision = {
  allowed: false,
  code: "TIMED_OUT",
  reason: null,
  reference: null,
};

/**
 * A call's place: the run where it runs, which Cloud decides it in, and the
 * run of its session's project when that is another.
 */
export type Places = { run: RunRef | undefined; project: string | null };

export function placesOf(event: HookEvent, env: Environment): Places {
  const project = runOf(event, env)?.key ?? null;
  const run = runOf(asSent(event), env);
  return { run, project: project === run?.key ? null : project };
}

const refused = (code: string, reason: string | null = null) => ({
  allowed: false as const,
  code,
  reason,
  reference: null,
});

/** Why a stop keeps the call from going ahead; null when none is in force. */
async function stopOf(client: NodrailClient, run: string) {
  try {
    return (await client.runStopped(run))
      ? refused("DENIED", "run_stopped")
      : null;
  } catch (error) {
    if (!(error instanceof Blocked)) return refused("CLIENT_ERROR");
    // A credential that may not ask leaves the call to Cloud's own decision.
    const mayNotAsk = error.status === 403 || error.status === 404;
    return mayNotAsk ? null : refused(error.code);
  }
}

/** The key a call is counted under in its project's run. */
const projectKey = (key: string) => `${key}:project`;

/** Whether this server counts a call in a run without judging its gates there. */
async function countsOnly(client: NodrailClient) {
  try {
    return (await client.features()).has("action.count_only");
  } catch (error) {
    return error instanceof Blocked ? error.code : "CLIENT_ERROR";
  }
}

/**
 * Asks Cloud about the call where it runs, gates included, then has it
 * counted in its project's run when that is another, so the project's stops,
 * budgets and loop guards hold too. A stop there is asked for first: a
 * refused call takes nothing. A server that can't only count a call isn't
 * asked to: it would judge the project's gates, which are about other work.
 */
export async function decideThere(
  { run, project }: Places,
  {
    client,
    event,
    env,
    descriptor,
    key,
  }: {
    client: NodrailClient;
    event: HookEvent;
    env: Environment;
    descriptor: ActionDescriptor;
    key: string;
  },
): Promise<Decision | { refusal: string }> {
  const cwd = callFolder(asSent(event));
  // What Cloud's `where` reads: the brief's reported fields, classified
  // inputs masked. Checked here, so an invalid brief never reaches Cloud.
  const fields = await hookContractFields(
    descriptor,
    event.tool_input as Input,
    { cwd, env },
  );
  if ("refusal" in fields) return { refusal: fields.refusal };
  const agent = callerCandidate(event);
  const decide = () =>
    authorize(client, fields.action, key, {
      run,
      agent,
      subject: revisionAt(cwd),
    });
  if (!project) return decide();

  const [stopped, counts] = await Promise.all([
    stopOf(client, project),
    countsOnly(client),
  ]);
  if (stopped) return stopped;
  if (typeof counts === "string") return refused(counts);
  const decision = await decide();
  if (!decision.allowed || !counts) return decision;
  const step = stepOf(event);
  const counted = await authorize(client, fields.action, projectKey(key), {
    run: step ? { key: project, step } : { key: project },
    agent,
    countOnly: true,
  });
  if (counted.allowed) return decision;
  // It doesn't run, so what it reserved where it runs is given back.
  await client
    .report(decision.actionId, {
      key,
      agent,
      outcome: "failure",
      permitId: decision.permitId,
    })
    .catch(() => undefined);
  return counted;
}

/** The keys a call is known to Cloud by: its own, and its project's run's. */
export function keysOf(event: HookEvent, env: Environment, key: string) {
  try {
    return placesOf(event, env).project ? [key, projectKey(key)] : [key];
  } catch {
    return [key];
  }
}
