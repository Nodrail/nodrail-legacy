import { revisionReader } from "./agent-revisions.ts";
import { accessChecks } from "./hook-access.ts";
import { countedPlaces } from "./end-counted.ts";
import { prepareCalls } from "./hook-prepare-calls.ts";
import { allowQuietly, type HookResult } from "./actions.ts";
import { jobContext } from "./job-hook.ts";
import type { HookIo, HookRun } from "./hook-command.ts";
import type { HookConnection } from "./hook-connection.ts";
import type { HookPolicy } from "./hook-policy.ts";
import { answer, decideForHost, type HostEvent } from "./hook-host-event.ts";
import { budgetExecution } from "./hook-budget-execution.ts";
import {
  startNotice,
  telemetryRefusal,
  type StandingTarget,
} from "./hook-budget-standing.ts";
import { releaseSubagentCalls, runLimitPlace } from "./hook-run-limit.ts";
import {
  deniesCall,
  touchSettling,
  touchTarget,
  type TouchTarget,
} from "./hook-touches.ts";
import { reportingHooks, reportingSink } from "./hook-reporting.ts";
import { told, type Observed } from "./hook-telemetry.ts";
import { reachOf, type Reach } from "./hook-unreachable.ts";
import { homedir } from "node:os";
import { countedByServer } from "./coordination-rules.ts";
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
  const reach = reachOf(
    run.document,
    {
      home: io.home ?? homedir(),
      url: evidence.url,
    },
    undefined,
    settings.signing_keys ?? null,
  );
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
  const host = copilot ? "copilot" : base.host;
  const asking = { ...input, reach, watch, fetch: io.fetch };
  const access = hookAccess(run, asking, evidence, host);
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
  const notices: Observed[] = [];
  const observe = copilot
    ? (item: Observed) => notices.push(item)
    : base.observe;
  const stops = connectedStops(evidence, input.settings);
  const places = countedPlaces(input.event, {
    document: run.document,
    now: run.now,
    host,
    connected: !!target,
    access,
  });
  const prepare = prepareCalls({
    run,
    base: { ...base, observe, ...stops.options },
    env,
    connected,
    watch,
    access,
    execution,
    runs,
    target,
    standing,
    reach,
    places,
  });
  const finish = (result: HookResult, patch: boolean) =>
    reportPatch(execution.finish(result, patch), notices, base.observe);
  const decided = await places.keptUnless(() =>
    decideForHost(input.event, guards.connections, prepare, finish),
  );
  await stops.tell((text) => io.writeError(text));
  // Denied after its touches were told: the change won't happen.
  await touches.settle(decided);
  return answer(io, decided);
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
    fetch?: typeof fetch;
  },
  evidence: HookPolicy["evidence"] | undefined,
  host: string,
) {
  // Its checks keep to the hook's time themselves, and giving a place back
  // may take what the other requests must leave (hook-requests.ts).
  const target = evidence && { ...evidence, fetch: input.fetch ?? fetch };
  return accessChecks(target, input.settings, run.values.agent, {
    host,
    env: input.env,
    runLimited: runLimitsOf(run.document).some(countedByServer),
    now: run.now,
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
      deniesCall(result) && told(item.judged) === "allow"
        ? deniedPatch(item, result)
        : item,
    );
  return result;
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
