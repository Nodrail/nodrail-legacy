import { revisionReader } from "./agent-revisions.ts";
import { accessChecks, endDispatch } from "./hook-access.ts";
import type { HostDenial } from "./host-denial.ts";
import { allowQuietly, type HookResult } from "./actions.ts";
import { jobContext } from "./job-hook.ts";
import type { HookIo, HookRun } from "./hook-command.ts";
import type { HookConnection } from "./hook-connection.ts";
import type { HookPolicy } from "./hook-policy.ts";
import {
  answer,
  decideForHost,
  type HostEvent,
  type PrepareTool,
} from "./hook-host-event.ts";
import { budgetExecution, refuses } from "./hook-budget-execution.ts";
import {
  startNotice,
  telemetryDenial,
  telemetryRefusal,
  type StandingTarget,
} from "./hook-budget-standing.ts";
import { nonEmptyText } from "./text.ts";
import {
  releaseSubagentCalls,
  rollbackDeniedDispatch,
  runLimitGate,
  runLimitPlace,
  withRunLimits,
} from "./hook-run-limit.ts";
import {
  deniesCall,
  touchSettling,
  touchTarget,
  type TouchTarget,
} from "./hook-touches.ts";
import { reportingHooks, reportingSink } from "./hook-reporting.ts";
import { told, type Observed } from "./hook-telemetry.ts";
import { decideCall } from "./hook-decide-call.ts";
import { reachOf, type Reach } from "./hook-unreachable.ts";
import { unansweredCalls } from "./unanswered-calls.ts";
import { homedir } from "node:os";
import { parseEvent, type LocalHookOptions } from "./local-hook.ts";
import type { Environment } from "./run-key.ts";
import type { Guards } from "./hook-setup.ts";
import { keysOf, runLimitsOf } from "./policies.ts";
import { protectedPaths } from "./rules-guard.ts";
import { jobGuard } from "./job-guard.ts";
import { runHook } from "./run-hook.ts";
import { connectedStops } from "./run-stop.ts";
import {
  sessionEvent,
  sessionHeartbeat,
  sessionStanding,
  standingTarget,
} from "./hook-session.ts";

const identityOf = (values: HookRun["values"]) => ({
  agent: values.agent,
  installation: values.installation,
});

export function hookOptions(
  run: HookRun,
  guards: Guards,
  session?: { env: Environment; event: Pick<HostEvent, "stdin" | "copilot"> },
) {
  const { values, document, now, paths } = run;
  const host =
    values.host === "codex" ? ("codex" as const) : ("claude-code" as const);
  // A job's session, as the ledger shows its attempt running.
  const job = session
    ? jobContext(session.event.stdin, session.env, now)
    : null;
  return {
    document,
    declared: run.declared,
    now,
    protect: [...protectedPaths(paths), ...(guards.setup?.paths ?? [])],
    ...guards,
    host,
    // A job's Claude Code session prompts nobody: the rules' allow stands.
    jobAllows: host === "claude-code" && !session?.event.copilot && !!job,
    jobAttempt: job,
    // Only in a session the ledger shows as the job's running attempt,
    // while the protected files match how they were when it started.
    ...jobGuard(job, guards.setup),
    revision: revisionReader(paths),
    unmatched:
      values.unmatched === "allow" ? ("allow" as const) : ("deny" as const),
    ...identityOf(values),
  };
}

/**
 * What goes ahead when the control plane can't answer: only on a connected,
 * enforcing hook whose policy marks entries `unreachable: allow`. Watched,
 * nothing is blocked for want of an answer, so nothing goes ahead past one.
 */
function reachFor(
  run: HookRun,
  io: HookIo,
  settings: HookConnection | null,
  connected: HookPolicy | null,
) {
  const { evidence, watch } = connected ?? {};
  if (watch || settings?.decide !== "cloud" || !evidence) return null;
  const reach = reachOf(run.document, {
    home: io.home ?? homedir(),
    url: evidence.url,
  });
  // The policy fetch went unanswered: the access check needn't wait too.
  if (connected?.unanswered) reach?.unanswered();
  return reach;
}

export async function evaluateHook(
  run: HookRun,
  io: HookIo,
  input: {
    env: Environment;
    event: HostEvent;
    guards: Guards;
    connected: HookPolicy | null;
    settings: HookConnection | null;
  },
) {
  const { env, guards, connected } = input;
  const { copilot } = input.event;
  const { evidence, digest, watch = false } = connected ?? {};
  const sink = reportingSink(run, io, input.settings, evidence?.token);
  const base = {
    ...hookOptions(run, guards, input),
    ...reportingHooks(run, io, sink, input),
    keyHost: copilot ? "copilot" : undefined,
  };
  const runs = run.document.version !== 1 || digest !== undefined || watch;
  const reach = reachFor(run, io, input.settings, connected);
  const access = hookAccess(
    run,
    { ...input, reach, watch },
    evidence,
    copilot ? "copilot" : base.host,
  );
  const standing = standingTarget(input.settings, evidence, watch);
  const target = touchTarget(input.settings, evidence);
  const started = await beforeCalls(run, input.event, base, {
    env,
    runs,
    access,
    connected: !!evidence,
    standing,
    target,
    watch,
  });
  const touches = touchSettling(input.event, { target, env });
  // The turn is over: a call that told its touches and never ran takes them back.
  await touches.settle(null);
  if (started) return answer(io, started);
  const execution = budgetExecution(watch ? null : sink, {
    env,
    policyDigest: run.policyDigest ?? null,
    fetch: io.fetch,
    reach,
  });
  const held = unansweredCalls();
  const notices: Observed[] = [];
  const observe = copilot
    ? (item: Observed) => notices.push(item)
    : base.observe;
  const stops = connectedStops(evidence, input.settings);
  const prepare = prepareCalls({
    run,
    base: { ...base, observe, held, ...stops.options },
    env,
    connected,
    watch,
    access,
    execution,
    runs,
    target,
    standing,
    reach,
  });
  const finish = (result: HookResult, patch: boolean) =>
    reportPatch(execution.finish(result, patch, held), notices, base.observe);
  const decided = await decideForHost(
    input.event,
    guards.connections,
    prepare,
    finish,
  );
  await stops.tell((text) => io.writeError(text));
  // Denied after its touches were told: the change won't happen.
  await touches.settle(decided);
  if (target && !copilot)
    await endDenied(input.event.stdin, decided, run, access);
  return answer(io, decided);
}

/** Denied after the control plane counted its dispatch: it won't run. */
async function endDenied(
  stdin: string,
  decided: HookResult,
  run: HookRun,
  access: ReturnType<typeof accessChecks>,
) {
  if (deniesCall(decided))
    await endDispatch(stdin, { document: run.document, access, denied: true });
}

/** The access check of each call, which also beats for its session. */
function hookAccess(
  run: HookRun,
  input: {
    env: Environment;
    settings: HookConnection | null;
    guards: Guards;
    reach: Reach | null;
    watch: boolean;
  },
  evidence: HookPolicy["evidence"] | undefined,
  host: string,
) {
  return accessChecks(evidence, input.settings, run.values.agent, {
    host,
    env: input.env,
    runLimited: runLimitsOf(run.document).length > 0,
    keys: keysOf(run.document),
    document: run.document,
    reach: input.reach,
    watch: input.watch,
  });
}

/**
 * What a session's heartbeat, a session start or a step is answered
 * with, before any call: null
 * when the event is a call. A Copilot event is never told a standing: its
 * hooks answer in Copilot's own words.
 */
async function beforeCalls(
  run: HookRun,
  event: HostEvent,
  base: LocalHookOptions,
  context: Parameters<typeof recordHookStep>[2] & {
    target: TouchTarget;
    watch: boolean;
  },
) {
  const standing = event.copilot ? undefined : context.standing;
  const told = () =>
    sessionStanding(event.stdin, run, { standing, env: context.env });
  // A session's heartbeat, never a decision: it keeps its place (or lease).
  const session = sessionEvent(event);
  const limited = runLimitPlace(
    run,
    base,
    { connected: !!context.target, watch: context.watch },
    context.env,
  );
  if (session) return sessionHeartbeat(session, context.access, told, limited);
  const started = await told();
  if (started || !event.step) return started;
  return recordHookStep(event.step, base, { ...context, standing });
}

/** A step, recorded; a subagent's stop also gives back what its calls hold, runs or not. */
async function recordHookStep(
  step: string,
  base: LocalHookOptions,
  context: Parameters<typeof stepRecorded>[2],
) {
  const ended = releaseSubagentCalls(parseEvent(step), context.env, base.host);
  const result = await stepRecorded(step, base, context);
  return ended ? { ...result, stderr: `${result.stderr}${ended}` } : result;
}

async function stepRecorded(
  step: string,
  base: LocalHookOptions,
  context: {
    env: Environment;
    runs: boolean;
    access: ReturnType<typeof accessChecks>;
    connected: boolean;
    /** Telemetry budgets: undefined for a host whose steps aren't Claude Code's. */
    standing?: StandingTarget | null;
  },
) {
  if (!context.runs) return allowQuietly;
  const caller = await context.access(step);
  if (caller.accessRefusal || (context.connected && !caller.caller))
    return allowQuietly;
  const recorded = runHook(step, { ...base, ...caller }, context.env);
  if (context.standing === undefined) return recorded;
  // A subagent can't be refused as it starts: it is told, and its calls are denied.
  const notice = startNotice(
    step,
    await telemetryRefusal(step, base, {
      target: context.standing,
      env: context.env,
    }),
  );
  return notice ? { ...recorded, stdout: notice } : recorded;
}

function reportPatch(
  result: HookResult,
  notices: Observed[],
  observe: LocalHookOptions["observe"],
) {
  for (const item of notices)
    observe?.(
      refuses(result, true) && told(item.judged) === "allow"
        ? deniedPatch(item, result)
        : item,
    );
  return result;
}

/**
 * The call's refusal before the rules, in order: a stopped run, a full run
 * limit or a paused agent (the access check); a run limit with no control
 * plane to count runs; then a used-up telemetry budget. None of them is
 * one a rule can lift. Watched, a run limit refuses nothing: the call goes
 * ahead past it, and telemetry budgets aren't asked.
 */
async function callerOf(
  event: string,
  access: Awaited<ReturnType<ReturnType<typeof accessChecks>>>,
  context: {
    limited: Parameters<typeof runLimitGate>[1];
    run: HookRun;
    standing: StandingTarget | null | undefined;
    env: Environment;
    reach: Reach | null;
  },
) {
  if (access.accessRefusal) return access;
  const checked = withRunLimits(
    access,
    runLimitGate(event, context.limited),
    context.limited.watch,
  );
  if (checked.accessRefusal) return checked;
  let unanswered: string[] | undefined;
  const budget =
    context.standing === undefined
      ? null
      : await telemetryDenial(event, context.run, {
          target: context.standing,
          env: context.env,
          reach: context.reach,
          onUnanswered: (ids) => {
            unanswered = ids;
          },
        });
  if (unanswered)
    return {
      ...checked,
      unanswered: [...(checked.unanswered ?? []), ...unanswered],
    };
  if (!budget) return checked;
  return {
    ...checked,
    accessRefusal: budget.reason,
    ...(budget.budget
      ? {
          accessDenial: {
            kind: "telemetry_budget",
            id: budget.budget,
          } as HostDenial,
        }
      : {}),
  };
}

function prepareCalls(input: {
  run: HookRun;
  base: LocalHookOptions;
  env: Environment;
  connected: HookPolicy | null;
  watch: boolean;
  access: ReturnType<typeof accessChecks>;
  execution: ReturnType<typeof budgetExecution>;
  runs: boolean;
  target: TouchTarget;
  /** Where telemetry budgets are asked about; undefined when watched. */
  standing: StandingTarget | null | undefined;
  reach: Reach | null;
}): PrepareTool {
  const { run, base, env, access } = input;
  const limited = runLimitPlace(
    run,
    base,
    { connected: !!input.target, watch: input.watch },
    env,
  );
  return async (event) => {
    // Dispatch leases are taken before the rules: until the call is
    // decided, an exception gives them back, so none leaks a slot.
    let claims: string[] | undefined;
    let decided = false;
    const giveBack = () => {
      if (decided || !claims?.length) return;
      const parsed = parseEvent(event) ?? {};
      rollbackDeniedDispatch(
        { cwd: nonEmptyText(parsed.cwd) ?? process.cwd(), env },
        claims,
      );
    };
    try {
      const { accessWarning, ...caller } = await callerOf(
        event,
        await access(event),
        { limited, run, standing: input.standing, env, reach: input.reach },
      );
      claims = (caller as { dispatchClaims?: string[] }).dispatchClaims;
      return await decideCall(event, input, {
        caller,
        accessWarning,
        done: () => {
          decided = true;
        },
        giveBack,
      });
    } catch (error) {
      giveBack();
      throw error;
    }
  };
}

function deniedPatch(item: Observed, result: HookResult): Observed {
  const { decision } = item.judged;
  return {
    ...item,
    judged: {
      ...item.judged,
      result,
      decision: decision && {
        ...decision,
        outcome: "deny",
        matchedRuleId: null,
        explanation: "Another change in the same Copilot patch was denied.",
      },
    },
  };
}
