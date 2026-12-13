// Decision reporting to the control plane: every call the hook
// decides, and every outcome it sees, goes to Nodrail's `POST
// /runtime/decisions`, so the control plane records it in its runs and
// Activity without deciding it again. The hook never waits on the network:
// it appends the item to a bounded queue in ~/.nodrail and wakes a detached
// sender (decision-sender.ts), exactly as telemetry does. Keys are
// deterministic per call, so a retry is the same row.
import { REDACTED_RESOURCE } from "./protocol.ts";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import {
  forgetClaims,
  readClaims,
  rememberClaims,
  settlementTargets,
  type SettlementTarget,
  type SharedBudgetClaim,
} from "./budget-claims.ts";
import {
  decisionDestination,
  decisionFolder,
  type DecisionTarget,
  type VerifiedReport,
} from "./decision-destination.ts";
import {
  reportedVerdict,
  type HookReporting,
  type Observed,
} from "./hook-telemetry.ts";
import { callerCandidate } from "./hook-caller.ts";
import { decisionDenial, denialRule } from "./host-denial.ts";
import { parseEvent, type StepReport } from "./local-hook.ts";
import { stepItem } from "./decision-steps.ts";
import type { RunEvent } from "./runs.ts";
import { storable } from "./storable.ts";
import { limitsOf, type PolicyDocument } from "./policies.ts";
import {
  readOutcomeFields,
  remoteReadings,
  sharedLimitsForOutcome,
  type OutcomeTool,
} from "./outcome-readings.ts";
import { policyRevision } from "./reporting-spans.ts";
import { withKeys, type KeyValues } from "./keys.ts";
import { enqueue, startSender, wakeSender } from "./telemetry.ts";
import { unansweredItem, type UnansweredItem } from "./unanswered-report.ts";

/** What the queue holds: a decision to record, or what became of one. */
export type QueuedDecision = {
  type: "decision";
  item: Record<string, unknown>;
};
export type QueuedOutcome = {
  type: "outcome";
  key: string;
  agent?: string;
  outcome: "success" | "failure" | "unknown";
  measured?: { path: string; value: number }[];
  tokens?: number;
  settlements?: SettlementTarget[];
  cancellation?: true;
};
export type QueuedStep = {
  type: "step";
  item: Record<string, unknown>;
  /**
   * A checked receipt as a fixed one reads (verdict, findings and usage):
   * what goes to a control plane without `receipt.checked`.
   */
  reading?: Record<string, unknown>;
  /** When a finished step finished, by this machine's clock (`stepAge`). */
  finished?: string;
};
export type QueuedInventory = {
  type: "inventory";
  item: Record<string, unknown>;
};
/** A job attempt starting or ending (lifecycle-report.ts). */
export type QueuedLifecycle = {
  type: "lifecycle";
  item: Record<string, unknown>;
};
/** A call that went ahead unanswered (unanswered-report.ts). */
export type QueuedUnanswered = {
  type: "unanswered";
  item: UnansweredItem;
};
export type Queued =
  | QueuedDecision
  | QueuedOutcome
  | QueuedStep
  | QueuedInventory
  | QueuedLifecycle
  | QueuedUnanswered;

const MAX_REASON = 1000;

const text = (value: unknown) =>
  typeof value === "string" && value.length > 0 && value.length <= 200
    ? value
    : null;

/**
 * A call's key, the same at PreToolUse and at its outcome: the host and a
 * hash of the session and the call's id. A call without an id gets a
 * random key; its outcome then can't be matched, and isn't sent.
 */
export function callKey(
  host: string,
  event: {
    session_id?: unknown;
    tool_use_id?: unknown;
    nodrail_call_part?: unknown;
  } | null,
) {
  const part =
    host === "copilot"
      ? (event?.nodrail_call_part as
          { id?: unknown; index?: unknown } | undefined)
      : undefined;
  const call = text(part?.id ?? event?.tool_use_id);
  if (!call) return null;
  const session = text(event?.session_id) ?? "";
  const hash = createHash("sha256")
    .update(`${session}\n${call}`)
    .digest("hex")
    .slice(0, 40);
  const suffix =
    part &&
    typeof part.index === "number" &&
    Number.isSafeInteger(part.index) &&
    part.index >= 0
      ? `#${part.index}`
      : "";
  return `${host}:${hash}${suffix}`;
}

/** The name the policy gives a rule, gate or budget, if it has one. */
function nameOf(document: PolicyDocument, id: string) {
  const named = [
    ...document.rules,
    ...("gates" in document ? document.gates : []),
    ...("budgets" in document ? document.budgets : []),
  ] as { id: string; name?: string }[];
  const name = named.find((entry) => entry.id === id)?.name;
  return name && name.length <= 200 ? name : undefined;
}

function reportedRule(document: PolicyDocument, id: string | null) {
  if (!id || id.length > 128) return null;
  const name = nameOf(document, id);
  return name ? { id, name } : { id };
}

function decisionRun(
  run: string,
  step?: string | null,
  agent?: string | null,
  keys?: Readonly<KeyValues> | null,
) {
  return withKeys(
    { key: run, ...(step && agent ? { step: { id: step, agent } } : {}) },
    keys,
  );
}

function decisionMarkers(
  tool: string,
  event: Observed["event"],
  pausedAgents: Observed["pausedAgents"],
) {
  const command = (event?.tool_input as { command?: unknown } | undefined)
    ?.command;
  // The console generates an exact echo command containing a random token.
  const check =
    tool === "shell" && typeof command === "string"
      ? /^echo (nodrail-check-[a-f0-9]{16})$/.exec(command)
      : null;
  return {
    ...(check && check[0] === command ? { check_token: check[1] } : {}),
    ...(pausedAgents ? { paused_agents: pausedAgents } : {}),
  };
}

function decisionDescriptor(
  action: NonNullable<Observed["judged"]["action"]>,
  includeArguments: boolean,
  reason?: string,
) {
  return {
    tool: action.tool,
    operation: action.operation,
    resource: includeArguments
      ? action.resource
      : { kind: action.resource.kind, id: REDACTED_RESOURCE },
    params: includeArguments ? action.params : {},
    ...(includeArguments && reason
      ? { reason: reason.slice(0, MAX_REASON) }
      : {}),
  };
}

/**
 * What denied the call, by kind and id, sent even without call arguments,
 * and the id the decision names as its rule.
 */
function deniedBy(
  { judged, pausedAgents }: Observed,
  verdict: ReturnType<typeof reportedVerdict>,
) {
  const found = pausedAgents
    ? null
    : (judged.denial ?? decisionDenial(judged.decision));
  const ruleId =
    judged.decision?.matchedRuleId ?? (found && denialRule(found)) ?? null;
  // Only a call that was denied has a denial; a watched one, what would have.
  return { denial: verdict === "deny" ? found : null, ruleId };
}

/** A judged call as the control plane records it, or null when it can't be. */
export function decisionItem(
  observed: Observed,
  input: {
    host: string;
    document: PolicyDocument;
    policyDigest: string | null;
    now?: Date;
    includeArguments?: boolean;
  },
): Record<string, unknown> | null {
  const { judged, event, agent, run, step, pausedAgents, admission, keys } =
    observed;
  // A call that couldn't be safely described has no action to record.
  if (!judged.action) return null;
  const verdict = reportedVerdict(observed);
  const { denial, ruleId } = deniedBy(observed, verdict);
  const reason = judged.refusal ?? judged.decision?.explanation;
  return storable({
    ...decisionMarkers(judged.action.tool, event, pausedAgents),
    ...decisionDescriptor(
      judged.action,
      !!input.includeArguments && !pausedAgents,
      reason,
    ),
    idempotency_key:
      admission?.call ??
      callKey(input.host, event) ??
      `${input.host}:${randomUUID()}`,
    ...(admission ? { admission_id: admission.id } : {}),
    ...(agent ? { agent } : {}),
    verdict,
    rule: reportedRule(input.document, ruleId),
    ...(denial ? { denial } : {}),
    // Refused before it was recorded (an access refusal): no run ledger has it.
    ...(judged.decision || verdict !== "deny" ? {} : { recorded: false }),
    decided_at: (input.now ?? new Date()).toISOString(),
    policy_digest: input.policyDigest,
    ...(run ? { run: decisionRun(run, step, agent, keys) } : {}),
  });
}

/** PostToolUse ran it; PostToolUseFailure says it failed. Else null. */
export function outcomeOf(
  stdin: string,
  host: string,
  document?: PolicyDocument,
  tool: OutcomeTool = {},
): QueuedOutcome | null {
  return outcomeFor(parseEvent(stdin), host, document, tool);
}

function outcomeFor(
  event: Record<string, unknown> | null,
  host: string,
  document?: PolicyDocument,
  tool: OutcomeTool = {},
): QueuedOutcome | null {
  const name = event?.hook_event_name;
  if (name !== "PostToolUse" && name !== "PostToolUseFailure") return null;
  if (!event) return null;
  const key = callKey(host, event);
  if (!key) return null;
  const limits = document ? limitsOf(document) : [];
  const success = name === "PostToolUse";
  const shared = limits.some(({ across }) => across === "environment");
  const agent = callerCandidate(event);
  return {
    type: "outcome",
    key,
    ...(agent ? { agent } : {}),
    outcome: success ? "success" : shared ? "unknown" : "failure",
    ...(success
      ? remoteReadings(event, sharedLimitsForOutcome(event, limits, tool))
      : {}),
  };
}

/** What the hook tells the sink: each decision, and each outcome. */
export type DecisionSink = {
  destination: DecisionTarget;
  inventory?: () => void;
  observe: (observed: Observed) => void;
  outcome: (stdin: string) => void;
  step: (
    run: string,
    event: RunEvent,
    details?: StepReport,
    keys?: Readonly<KeyValues> | null,
  ) => void;
  remember: (claims: readonly SharedBudgetClaim[]) => () => void;
  cancel: (claims: readonly SharedBudgetClaim[]) => void;
};

/**
 * The hook's sink for a bound destination, or null with a warning when
 * reporting cannot be configured. The decision still stands.
 * Nothing here can change or delay a decision.
 */
type SinkInput = HookReporting & {
  env?: Record<string, string | undefined>;
  verified?: VerifiedReport;
  tool?: OutcomeTool;
  includeArguments?: boolean;
};

export function decisionSink(input: SinkInput): DecisionSink | null {
  let folder: string;
  let destination: ReturnType<typeof decisionDestination>;
  try {
    destination = decisionDestination(
      input.file,
      input.env ?? process.env,
      input.verified,
      250,
    );
    folder = decisionFolder(
      input.home ?? homedir(),
      input.file,
      destination.binding,
    );
  } catch (error) {
    input.warn(
      `Nodrail: decision reporting is off: can't use ${input.file}: ${(error as Error).message}\n`,
    );
    return null;
  }
  const policyDigest =
    input.policyDigest === undefined
      ? policyRevision(input.paths ?? [])
      : input.policyDigest;
  const stepInput = { policyDigest, document: input.document };
  const queue = (entry: Queued) => {
    try {
      const queued = enqueue(folder, entry);
      wakeSender(folder, () =>
        startSender(input.self, folder, input.file, "decisions-send"),
      );
      return queued;
    } catch (error) {
      input.warn(
        `Nodrail: decision reporting failed: ${(error as Error).message}\n`,
      );
      return false;
    }
  };
  return {
    destination,
    inventory: input.verified?.config.project_id
      ? () => {
          queue({
            type: "inventory",
            item: {
              host: input.host,
              heartbeat: true,
            },
          });
        }
      : undefined,
    observe: (observed) => {
      const item = decisionItem(observed, { ...input, policyDigest });
      if (item) queue({ type: "decision", item });
    },
    step: (run, event, details, keys) => {
      if (event.type === "run.unreachable") {
        queue({ type: "unanswered", item: unansweredItem(run, event) });
        return;
      }
      const step = stepItem(run, event, { ...stepInput, keys }, details);
      if (step) queue({ type: "step", ...step });
    },
    outcome: (stdin) => queueOutcome(stdin, input, folder, queue),
    remember: (claims) => rememberClaims(folder, claims),
    cancel: (claims) => {
      queue({
        type: "outcome",
        key: claims[0]!.key,
        outcome: "failure",
        cancellation: true,
        settlements: settlementTargets(claims),
      });
    },
  };
}

function queueOutcome(
  stdin: string,
  input: SinkInput,
  folder: string,
  queue: (entry: QueuedOutcome) => boolean,
) {
  const event = parseEvent(stdin);
  if (!event) return;
  const outcome = outcomeFor(event, input.host, input.document, input.tool);
  if (!outcome) return;
  try {
    const claims = readClaims(folder, outcome.key);
    if (!claims.length) {
      queue(outcome);
      return;
    }
    if (
      queue({
        ...outcome,
        ...(outcome.outcome === "success"
          ? readOutcomeFields(event, {
              paths: [
                ...new Set(
                  claims.flatMap(({ readings }) => readings?.paths ?? []),
                ),
              ],
              tokens: claims.some(({ readings }) => readings?.tokens === true),
            })
          : {}),
        settlements: settlementTargets(claims),
        outcome: outcome.outcome === "failure" ? "unknown" : outcome.outcome,
      })
    )
      forgetClaims(folder, outcome.key);
  } catch (error) {
    input.warn(
      `Nodrail: shared budget outcome could not be queued: ${(error as Error).message}\n`,
    );
  }
}
