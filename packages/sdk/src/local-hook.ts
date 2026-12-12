import {
  allow,
  allowQuietly,
  deny,
  describeToolCall,
  nonEmptyText,
  type HookResult,
  type ToolInput,
} from "./actions.ts";
import { connectionCall, type ConnectionCalls } from "./connections.ts";
import { checkContracts } from "./contract-calls.ts";
import type { Observed } from "./hook-telemetry.ts";
import type { JobAttempt } from "./job-hook.ts";
import type { BudgetAuthority } from "./budget-ledger.ts";
import type { Descriptor } from "./evaluator.ts";
import type { EvidenceReader } from "./run-evidence.ts";
import type { HistoryReader } from "./query-requirement.ts";
import type { PolicyDocument } from "./policies.ts";
import type { PendingStop } from "./run-stop.ts";
import { fingerprint, type ActionDescriptor } from "./protocol.ts";
import type { RunContext, RunEvent, Subject } from "./runs.ts";
import { HANDBACK_ACTION } from "./hook-runs.ts";
import type { HostDenial } from "./host-denial.ts";
import { refused } from "./hook-answer.ts";
import { asEnforced, type WatchedDenial } from "./run-watched.ts";
import { resolveHookCaller, type CallerEvent } from "./hook-caller.ts";
import { loneLiftedCommand } from "./lone-lift.ts";
import { movedRefusal } from "./unknown-folder.ts";
import {
  namesLifted,
  touchedData,
  touchedRules,
  touchedSetup,
  type DataGuard,
  type SetupGuard,
  type SetupLift,
} from "./rules-guard.ts";
import { shellReadAction } from "./shell-reads.ts";
import { simulate, type SimulationResult } from "./simulator.ts";
import { reportedKeys, type DispatchBrief } from "./hook-keys.ts";
import type { KeyValues } from "./keys.ts";

export type Identity = { agent?: string; installation?: string };

export const toDescriptor = (
  action: ActionDescriptor,
  { agent, installation }: Identity = {},
): Descriptor => ({
  agentId: agent ?? "local-agent",
  installationId: installation ?? "local-install",
  toolKey: action.tool,
  operationKey: action.operation,
  resourceKind: action.resource.kind,
  resourceId: action.resource.id,
  params: action.params as Descriptor["params"],
});

export type StepReport = {
  message: string | null;
  via: "stop" | "handback";
  /** The shared key values the step counts for (step-keys.ts). */
  counts: KeyValues;
};

export type LocalHookOptions = Identity & {
  document: PolicyDocument;
  /** The caller admitted by the control plane for a connected event. */
  caller?: string;
  /**
   * The control plane didn't answer and the call goes ahead past these
   * entries marked `unreachable: allow` (none: only its stop and pause went
   * unconfirmed, within the grace); recorded before its action.
   */
  unanswered?: string[];
  accessRefusal?: string;
  /** What `accessRefusal` is, for the control plane: states and ids only. */
  accessDenial?: HostDenial;
  /** Watched: a full run limit or a held path lock the call goes ahead past. */
  watchedDenial?: WatchedDenial;
  /** The declared id of each rule and gate compiled under another: see declaredIds. */
  declared?: ReadonlyMap<string, string>;
  pausedAgents?: string[];
  admission?: { id: string; call: string };
  /** Local dispatch leases taken before rule evaluation, rolled back if it throws. */
  dispatchClaims?: string[];
  pausedRun?: string | null;
  watch?: boolean;
  /**
   * A job's Claude Code session (`nodrail job run`), which runs with
   * `--permission-mode dontAsk`: Claude Code refuses whatever isn't
   * approved, so a call the rules allow is answered `allow`, and Nodrail
   * alone decides. Anything else, an uncovered call included, isn't.
   */
  jobAllows?: boolean;
  /** The job's attempt the session belongs to, as the ledger shows it running. */
  jobAttempt?: JobAttempt | null;
  /**
   * The control plane holds this run's stop (a connected call): the access
   * check already refused a stopped run, so the ledger's stops aren't read.
   */
  controlPlaneStops?: boolean;
  /**
   * Told when a loop guard stops the run, or a stop it made is still
   * pending, so the control plane can be told too.
   */
  guardStopped?: ((stop: PendingStop) => void) | null;
  now: Date;
  /**
   * What to do when no rule covers a call: deny it, or allow it and leave it
   * to the host's own permissions. Denied unless set otherwise.
   */
  unmatched: "deny" | "allow";
  /** The run this call belongs to, when the rules have gates or budgets. */
  run?: RunContext | null;
  /** Reads the revision the work is at, for requirements with `subject: revision`. */
  subject?: Subject | null;
  /**
   * The digest of an agent's definition, as `nodrail apply` installed it
   * (agent-revisions.ts), which its finished steps record; null when unknown.
   */
  revision?: ((agent: string) => string | null) | null;
  /** Reads evidence for evidence requirements (version 4). */
  evidence?: EvidenceReader | null;
  /** Answers saved queries for requirements on them (engine level 10). */
  history?: HistoryReader | null;
  /** Why the run's value of a key can't be relied on now (key-mismatch.ts). */
  keyProblem?: ((name: string) => string | null) | null;
  /** Who counts numeric budgets (version 4): `local` is the run ledger. */
  budgets?: BudgetAuthority;
  /**
   * The host prefix of a call's key (`host:tool_use_id`): Copilot's calls
   * are judged as Claude Code's but keyed as Copilot's.
   */
  keyHost?: string;
  /** Rule files and folders no file tool may change, whatever the rules say. */
  protect?: readonly string[];
  /** A setup no shell command may name, whatever the rules say. */
  setup?: SetupGuard | null;
  /**
   * The setup files this job's verified session may change (`changes`):
   * neither guard refuses a call for naming one of them. The rules still
   * decide the call.
   */
  lift?: SetupLift | null;
  /**
   * Why a job's session lost its lift: the protected files no longer match
   * how they were when its attempt started. Every call is then refused.
   */
  tampered?: string | null;
  /** The setup's tool connections: how to read a call to each. */
  connections?: ConnectionCalls | null;
  /** The data the connections keep, which agents reach only through them. */
  data?: DataGuard | null;
  /** The host whose hook this is: it decides how a plugin's tools are named. */
  host?: "claude-code" | "codex";
  /** Told of every judged call, as it was judged; can't change the result. */
  observe?: ((observed: Observed) => void) | null;
  /**
   * Told of every run event recorded, with the run's issue key; can't
   * change the result.
   */
  report?:
    | ((
        run: string,
        event: RunEvent,
        step?: StepReport,
        keys?: KeyValues | null,
      ) => void)
    | null;
};

/** The same caller goes to policy evaluation, runs and observers. */
export function callerOf(event: CallerEvent, options: LocalHookOptions) {
  const { agent, installation } = options;
  const resolved = resolveHookCaller(event, agent ?? "main", options.caller);
  return { installation, agent: resolved.agent };
}

export const parseEvent = (stdin: string) => {
  try {
    return JSON.parse(stdin) as CallerEvent & {
      hook_event_name?: unknown;
      tool_name?: unknown;
      tool_input?: unknown;
      cwd?: unknown;
    };
  } catch {
    return null;
  }
};

export type Judged = {
  result: HookResult;
  /** What was decided, when the call could be described at all. */
  action: ActionDescriptor | null;
  decision: SimulationResult | null;
  refusal?: string;
  /** What refused it before the rules, when that is known: see HostDenial. */
  denial?: HostDenial;
  /** Watched: why its brief or input would have been refused before the rules. */
  offContract?: string;
  /**
   * A dispatch's validated brief and the agent it starts, when its brief is
   * declared: what `brief:` key sources read (see keysOfDispatch).
   */
  brief?: DispatchBrief;
};

const heldByRun = (decision: SimulationResult) =>
  decision.reason === "gate" || decision.reason === "budget";

/**
 * A rule says what it does; a gate or budget says what is missing, so the
 * agent can fix it and retry. A gate is met by doing what it needs; a
 * used-up budget stays used up for the step or run. Nothing waits for a person.
 */
function denied(decision: SimulationResult, subject: string) {
  // A loop guard names the repeat and what to do instead.
  if (decision.reason === "guard") return `Nodrail: ${decision.explanation}`;
  if (!heldByRun(decision))
    return `Nodrail: rule ${decision.matchedRuleId} denies ${subject}.`;
  return decision.reason === "budget"
    ? `Nodrail: ${decision.explanation} So ${subject} is denied.`
    : `Nodrail: ${decision.explanation} Until then, ${subject} is denied; meet the gate, then try again.`;
}

/** What a job's listed files may get from a file tool: Write, Edit, MultiEdit. */
const LIFTED_FILE_OPERATIONS = new Set(["file.write", "file.edit"]);

/**
 * A job's verified session may write or edit the files its job lists,
 * named as they are, when the call reaches that very file. Never a
 * delete, a notebook or a patch (which names its files in its text).
 */
const liftedFile = (
  action: ActionDescriptor,
  input: ToolInput,
  cwd: string,
  lift: SetupLift | null | undefined,
) =>
  action.tool === "files" &&
  LIFTED_FILE_OPERATIONS.has(action.operation) &&
  lift?.paths.includes(action.resource.id) === true &&
  namesLifted(nonEmptyText(input.file_path) ?? "", cwd, lift);

/**
 * What the hook refuses whatever the rules say: a file tool changing the
 * rules or the setup, and a shell command naming the setup or Nodrail.
 */
function guardRefusal(
  action: ActionDescriptor,
  input: ToolInput,
  event: { cwd?: unknown },
  options: LocalHookOptions,
) {
  if (options.tampered)
    return `Nodrail: this job's setup changed while it ran (${options.tampered}), so every call is denied and the job ends failed.`;
  const cwd = nonEmptyText(event.cwd) ?? process.cwd();
  const rules = liftedFile(action, input, cwd, options.lift)
    ? null
    : touchedRules(action, options.protect ?? []);
  if (rules)
    return `Nodrail: ${rules} holds the rules this hook enforces, or the setup they come from, so changing it is denied. Change it yourself, outside the agent.`;
  const command = nonEmptyText(input.command);
  if (!options.setup || action.tool !== "shell" || !command) return null;
  // A read in a shape known exactly (`cat`, `sed -n`, `rg`…) changes
  // nothing: the file rules decide it, as they decide the Read tool. Codex
  // loads a skill this way.
  if (readView(action, input, event)) return null;
  const moved = movedRefusal(command, cwd, options.setup);
  if (moved) return moved;
  const word = touchedSetup(command, cwd, options.setup, options.lift);
  if (!word) return null;
  const lone = loneLiftedCommand(
    command,
    cwd,
    options.setup,
    options.lift ?? null,
  );
  return lone
    ? `Nodrail: this command names ${lone.file}, a file this job may change, but only by a lone cat, git add or git diff -- of it: run \`${lone.command}\` as a call of its own, not chained and not after cd, and the rest separately.`
    : `Nodrail: this command names ${word}, part of the setup this hook enforces or Nodrail itself, so it is denied. Change the setup yourself, outside the agent.`;
}

/**
 * A call reaching a connection's data by another way than the connection,
 * whatever the rules say: the connection's own rules decide who may read or
 * change what it keeps, and a file tool or the shell would go around them.
 */
function dataRefusal(
  action: ActionDescriptor,
  input: ToolInput,
  event: { cwd?: unknown },
  options: LocalHookOptions,
) {
  if (!options.data) return null;
  const place = touchedData(
    action,
    nonEmptyText(input.command),
    nonEmptyText(event.cwd) ?? process.cwd(),
    options.data,
  );
  return place
    ? `Nodrail: ${place.path} holds the data of connection ${place.connection}, so this call is denied. Agents reach it only through ${place.connection}, as its rules allow.`
    : null;
}

/** The file reads a shell call also is, or null. */
function readView(
  action: ActionDescriptor,
  input: ToolInput,
  event: { cwd?: unknown },
) {
  const command = nonEmptyText(input.command);
  return action.tool === "shell" && command
    ? shellReadAction(command, nonEmptyText(event.cwd))
    : null;
}

const STRICTNESS: Record<string, number> = { deny: 2, allow: 1 };
/**
 * In a job's session, nothing outranks an allow too: an allow is answered
 * `allow` there, so a call that also reads what no rule covers stays
 * unanswered, and Claude Code refuses it.
 */
const JOB_STRICTNESS: Record<string, number> = { deny: 3, none: 2, allow: 1 };

type View = { view: ActionDescriptor; decision: SimulationResult };

/**
 * Of a call and the read it also is, the decision that holds: a deny over an
 * allow over nothing. The call's own wins a tie, so its rules
 * keep the meaning they had.
 */
function stricter(call: View, read: View | null, job = false): View {
  if (!read) return call;
  const ranks = job ? JOB_STRICTNESS : STRICTNESS;
  const rank = (view: View) => ranks[view.decision.outcome] ?? 0;
  return rank(read) > rank(call) ? read : call;
}

/**
 * A hand-back no rule covers goes ahead (see HANDBACK_ACTION); a rule that
 * covers it, a gate or a budget decides it as written.
 */
function handbackDefault(
  view: ActionDescriptor,
  decision: SimulationResult,
): SimulationResult {
  const handback =
    view.tool === HANDBACK_ACTION.tool &&
    view.operation === HANDBACK_ACTION.operation;
  return handback && decision.outcome === "none"
    ? {
        ...decision,
        outcome: "allow",
        explanation:
          "No rule covers this hand-back, and a subagent may hand its report back to its caller unless a rule says otherwise.",
      }
    : decision;
}

/**
 * Decides a Claude Code PreToolUse event from local rules, with no server.
 * A call is allowed or denied with its reason; nothing ever waits for a person.
 */
export function judgeToolCall(
  stdin: string,
  options: LocalHookOptions,
): Judged {
  const judged = judgeCall(stdin, options);
  if (options.observe) {
    const event = parseEvent(stdin);
    options.observe({
      judged: asEnforced(judged, options),
      event: event as Record<string, unknown> | null,
      agent: callerOf(event ?? {}, options).agent ?? null,
      run: options.pausedRun ?? options.run?.run ?? null,
      keys: options.run
        ? reportedKeys(options.run.events, options.document)
        : null,
      ...(options.admission ? { admission: options.admission } : {}),
      ...(options.pausedAgents ? { pausedAgents: options.pausedAgents } : {}),
      step: options.run?.step?.id ?? null,
      ...(options.watch ? { watch: true } : {}),
    });
  }
  return judged;
}

function describeEvent(stdin: string, options: LocalHookOptions) {
  const event = parseEvent(stdin);
  if (event?.hook_event_name !== "PreToolUse")
    return "Nodrail: unsupported hook event, so this action is blocked.";
  const name = nonEmptyText(event.tool_name);
  const input = event.tool_input;
  if (!name || typeof input !== "object" || input === null)
    return "Nodrail: this call could not be identified, so it is blocked.";
  const action = describedCall(name, input as ToolInput, event, options);
  return typeof action === "string"
    ? action
    : { action, event, input: input as ToolInput };
}

function integrityOf(
  call: Exclude<ReturnType<typeof describeEvent>, string>,
  options: LocalHookOptions,
) {
  const { action, input, event } = call;
  return (
    guardRefusal(action, input, event, options) ??
    dataRefusal(action, input, event, options)
  );
}

/**
 * Enforce the same protected paths, setup files and connection data in watch
 * mode as in the policy evaluator, even if policy or ledger reads fail.
 */
export function toolIntegrity(stdin: string, options: LocalHookOptions) {
  const call = describeEvent(stdin, options);
  if (typeof call === "string") return null;
  const reason = integrityOf(call, options);
  return reason ? deny(reason) : null;
}

function judgeCall(stdin: string, options: LocalHookOptions): Judged {
  const call = describeEvent(stdin, options);
  if (typeof call === "string") return refused(call);
  const { action, event, input } = call;
  if (options.accessRefusal)
    return refused(options.accessRefusal, action, options.accessDenial);
  const guarded = integrityOf(call, options);
  if (guarded) return refused(guarded, action);
  const contracted = checkContracts(
    options.document,
    action,
    input as ToolInput,
  );
  const offContract = "refusal" in contracted ? contracted.refusal : null;
  // Watched, the rules still say what its run's history holds.
  if (offContract && !options.watch) return refused(offContract);
  const values = "values" in contracted ? contracted.values : null;

  const { document, now, unmatched, run } = options;
  const caller = callerOf(event, options);
  // What loop guards compare: the call as its action entry will record it.
  const recorded = { input: callDigest(action), agent: caller.agent };
  const judge = (view: ActionDescriptor) =>
    handbackDefault(
      view,
      simulate({
        document,
        descriptor: toDescriptor(view, caller),
        caller: options.caller,
        now,
        run,
        subject: options.subject,
        evidence: options.evidence,
        history: options.history,
        keyProblem: options.keyProblem,
        budgets: options.budgets,
        // A read a shell call also is has no declared input.
        values: view === action ? values : null,
        call: recorded,
      }),
    );
  // A shell command that only reads a file is also judged as that read, so
  // the file rules apply to it, secrets included. The stricter decision wins.
  const reads = readView(action, input, event) ?? [];
  const { view, decision } = reads.reduce(
    (strictest, read) =>
      stricter(
        strictest,
        { view: read, decision: judge(read) },
        options.jobAllows,
      ),
    { view: action, decision: judge(action) },
  );
  const subject = `${view.tool} ${view.operation} on ${view.resource.id}`;
  const judged = (result: HookResult) => ({
    result: offContract ? deny(offContract) : result,
    action,
    decision,
    ...(offContract ? { offContract } : {}),
    ...(values?.brief !== undefined
      ? { brief: { agent: action.resource.id, value: values.brief } }
      : {}),
  });
  switch (decision.outcome) {
    case "allow":
      // Silence defers to Claude Code's permissions: a rule can only narrow
      // them. A job's session has no one to ask, so the rules' allow stands.
      return judged(
        options.jobAllows
          ? allow(`Nodrail: ${subject} is allowed by the policy.`)
          : allowQuietly,
      );
    case "deny":
      return judged(deny(denied(decision, subject)));
    default:
      // Allowed when set so, like an allow: the host's permissions decide.
      return judged(
        unmatched === "allow"
          ? allowQuietly
          : deny(
              `Nodrail: no rule covers ${subject}, so it is denied. Add a rule that allows it if it should run.`,
            ),
      );
  }
}

/**
 * The call as an action: a call to one of the setup's connections as its
 * declaration says, any other as the host's tool it is. Why not, if it
 * can't be read.
 */
export function describedCall(
  name: string,
  input: ToolInput,
  event: { cwd?: unknown },
  options: Pick<LocalHookOptions, "connections" | "host">,
): ActionDescriptor | string {
  const declared = options.connections
    ? connectionCall(name, input, options.connections, options.host)
    : null;
  if (typeof declared === "string")
    return `Nodrail: ${declared}, so this call is blocked.`;
  return (
    declared ??
    describeToolCall(name, input, nonEmptyText(event.cwd), options.host) ??
    "Nodrail: this call could not be described, so it is blocked."
  );
}

/**
 * The digest of the call as described: its tool, operation, resource and
 * the parameters that say what it does, never the host's wording around
 * them. Loop guards compare it, so a repeat is caught when the agent
 * rewords a Bash call's `description` or changes its `timeout`; null when
 * it can't be taken. Cloud compares the descriptor's digest the same way.
 */
export function callDigest(action: ActionDescriptor) {
  try {
    const { tool, operation, resource, params } = action;
    return fingerprint({ tool, operation, resource, params });
  } catch {
    return null;
  }
}

/**
 * The digest of a call's exact input, the same one a mediated connector
 * gives the call, which joins a budget reservation to it; null when it
 * can't be taken.
 */
export function inputDigest(input: unknown) {
  try {
    return fingerprint(input ?? null);
  } catch {
    return null;
  }
}

export function decideToolCall(
  stdin: string,
  options: LocalHookOptions,
): HookResult {
  return judgeToolCall(stdin, options).result;
}
