// What the hook reports besides decisions (reporting contract v2): a run's
// steps and actions, as the run ledger records them, and the machine they
// come from. Counts and names only: never a finding's text, an argument or
// anything a person or agent wrote.
import { createHash, randomBytes } from "node:crypto";
import type { SpanRecord } from "./otlp.ts";
import { sessionRef } from "./session-ref.ts";
import { keyAttributes, type KeyValues } from "./keys.ts";
import { isAgentEvent, MAIN_AGENT, type RunEvent } from "./runs.ts";
import {
  CONTRACT_DIALECT,
  checkedReceipt,
  cloudValue,
  projectShape,
  projectValue,
  sharedRoles,
  type ResolvedShape,
} from "./shapes/index.ts";
import type { ReceiptContract } from "./shapes/receipt.ts";
import { readRegularBytes } from "./regular-file.ts";

/** The policy file's full SHA-256, the same digest the lock records. */
export function policyRevision(paths: readonly string[]) {
  if (paths.length !== 1) return null;
  try {
    return createHash("sha256")
      .update(readRegularBytes(paths[0]!))
      .digest("hex");
  } catch {
    // A folder of rules: no single file to name.
    return null;
  }
}

/** A run as reports name it: a hash of the ledger's key. */
export const runRef = (run: string) =>
  createHash("sha256").update(run).digest("hex").slice(0, 32);

const nanos = (iso: string) =>
  (BigInt(Date.parse(iso)) * 1_000_000n).toString();

type Attributes = Record<string, string>;

type Finished = Extract<RunEvent, { type: "step.finished" }>;

/**
 * What a finished step's roles say as they may leave: a declared receipt's
 * read from only what its contract shares (`sharedRoles`), as the control
 * plane reads them; a fixed one's as read.
 */
function rolesLeaving(event: Finished, shape: ResolvedShape | null) {
  if (!shape || !event.receipt)
    return {
      verdict: event.verdict,
      findings: event.receipt?.findings ?? event.findings.length,
      usage: event.usage,
    };
  const { value, state } = event.receipt;
  return state === "valid" && value
    ? sharedRoles(shape, value)
    : { verdict: null, findings: null, usage: {} };
}

/** A finished step: its verdict and counts; a receipt's state and digest. */
function finishedAttributes(
  event: Finished,
  shape: ResolvedShape | null,
): Attributes {
  const attributes: Attributes = {};
  const { verdict, findings, usage } = rolesLeaving(event, shape);
  if (verdict) attributes["nodrail.verdict"] = verdict;
  // A contract's count is the runtime's; past what Cloud takes, it is left out, not clamped.
  if (findings !== null && findings <= 1000)
    attributes["nodrail.findings"] = String(findings);
  // A contract receipt's state and digest; its values never leave here.
  if (event.receipt) {
    attributes["nodrail.receipt.state"] = event.receipt.state;
    attributes["nodrail.receipt.contract"] = event.receipt.contract;
  }
  if (usage.tokens !== undefined)
    attributes["nodrail.usage.tokens"] = String(usage.tokens);
  if (usage.usd !== undefined)
    attributes["nodrail.usage.usd"] = String(usage.usd);
  // The agent's definition digest; a control plane that doesn't read it drops it.
  if (event.revision) attributes["nodrail.agent.revision"] = event.revision;
  return attributes;
}

/** A mediated call: states, digests and the execution only, never a value. */
function mediatedAttributes(
  event: Extract<RunEvent, { type: "connection.call" }>,
): Attributes {
  const { call } = event;
  const attributes: Attributes = {
    "nodrail.tool": call.connection,
    "nodrail.operation": call.operation,
    "nodrail.execution": call.execution,
    "nodrail.delivered": String(call.delivered),
  };
  for (const [side, check] of [
    ["input", call.input],
    ["result", call.result],
  ] as const)
    if (check) {
      attributes[`nodrail.${side}.state`] = check.state;
      attributes[`nodrail.${side}.contract`] = check.contract;
    }
  return attributes;
}

/** What each kind of event adds to the attributes every one carries. */
function eventAttributes(
  event: RunEvent,
  shape: ResolvedShape | null,
): Attributes {
  switch (event.type) {
    case "step.finished":
      return finishedAttributes(event, shape);
    case "action":
      return {
        "nodrail.tool": event.tool,
        "nodrail.operation": event.operation,
        "nodrail.outcome": event.outcome,
        "nodrail.change": String(event.change === true),
        // The input's digest, which loop guards compare; never the input.
        ...(event.input_sha256
          ? { "nodrail.input_sha256": event.input_sha256 }
          : {}),
      };
    case "action.result":
      return { "nodrail.execution": event.execution };
    // Who stopped or resumed the run, and which guard; a stop's reason stays here.
    case "run.stopped":
      return {
        "nodrail.stop.by": event.by,
        ...(event.guard ? { "nodrail.stop.guard": event.guard } : {}),
      };
    // A guard stop handed over to the control plane is never reported.
    case "run.resumed":
      return event.by === "person" ? { "nodrail.stop.by": event.by } : {};
    case "connection.call":
      return mediatedAttributes(event);
    default:
      return {};
  }
}

/** A run's step or action, as the ledger recorded it. */
export function runEventSpan(input: {
  run: string;
  event: RunEvent;
  host: string;
  machine: string;
  /** The host's session id; only its hash leaves, as `nodrail.session`. */
  session?: string | null;
  /**
   * The run's keys declared `share: cloud`: identifiers, so they leave as
   * they are (`nodrail.key.<name>`), for cost and outcomes to add up by.
   */
  keys?: Readonly<KeyValues> | null;
  /** The receipt contract's shape for a finished step: what its roles share. */
  shape?: ResolvedShape | null;
}): SpanRecord {
  const { event } = input;
  const attributes: Attributes = {
    "nodrail.machine": input.machine,
    "nodrail.host": input.host,
    // The ledger's key can name a repository and branch: only its hash leaves.
    "nodrail.run": runRef(input.run),
    "nodrail.run.event": event.type,
    // Stopping or resuming the run is no agent's: it is the run's, as main.
    "nodrail.agent": isAgentEvent(event) ? event.agent : MAIN_AGENT,
    ...(isAgentEvent(event) && event.step
      ? { "nodrail.step": event.step }
      : {}),
    ...eventAttributes(event, input.shape ?? null),
  };
  if (input.session) attributes["nodrail.session"] = sessionRef(input.session);
  Object.assign(attributes, keyAttributes(input.keys));
  Object.assign(attributes, budgetAttributes(event));
  const at = nanos(event.at);
  return {
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    name: "nodrail.run.event",
    start: at,
    end: at,
    attributes,
  };
}

/**
 * A report-only receipt event. It carries the pinned contract identity and
 * only the declared reporting projection, without what the contract keeps
 * local and without any free text (`cloudValue`).
 */
export function receiptContractSpan(input: {
  run: string;
  event: Extract<RunEvent, { type: "step.finished" }>;
  contract: ReceiptContract;
  host: string;
  machine: string;
}): SpanRecord | null {
  const { event, contract } = input;
  const receipt = event.receipt;
  if (!receipt || receipt.contract !== contract.contract) return null;
  const projection = projectShape(contract.shape);
  const at = nanos(event.at);
  const attributes: Attributes = {
    "nodrail.machine": input.machine,
    "nodrail.host": input.host,
    "nodrail.agent": event.agent,
    "nodrail.run": runRef(input.run),
    "nodrail.step": event.step,
    "nodrail.contract.surface": "receipt",
    "nodrail.contract.name": contract.name,
    "nodrail.contract.digest": contract.contract,
    "nodrail.contract.dialect": String(CONTRACT_DIALECT),
    "nodrail.contract.producer": "agent-reported",
  };
  if (receipt.state === "missing") {
    attributes["nodrail.contract.capture"] = "missing";
  } else if (receipt.state === "invalid") {
    const checked = checkedReceipt(receipt, contract.shape);
    if (checked.issues.length === 0) return null;
    attributes["nodrail.contract.capture"] = "captured";
    attributes["nodrail.contract.validation"] = "invalid";
    attributes["nodrail.contract.projection"] = projection.digest;
    attributes["nodrail.contract.issue_count"] = String(receipt.issues.length);
    attributes["nodrail.contract.issues"] = JSON.stringify(checked.issues);
  } else {
    if (!receipt.value) return null;
    const projected = projectValue(projection, receipt.value);
    // No free text, even text the contract shares: an OTLP endpoint may be
    // anyone's, and `share: cloud` names Nodrail's control plane.
    const payload = cloudValue(projection.shape, projected, { text: false });
    attributes["nodrail.contract.capture"] = "captured";
    attributes["nodrail.contract.validation"] = "valid";
    attributes["nodrail.contract.projection"] = projection.digest;
    attributes["nodrail.contract.payload"] = JSON.stringify(payload);
  }
  return {
    traceId: randomBytes(16).toString("hex"),
    spanId: randomBytes(8).toString("hex"),
    name: "nodrail.contract.event",
    start: at,
    end: at,
    attributes,
  };
}

/**
 * A budget event's attributes: the budget, the amount and its unit, how the
 * reservation settled and what path was measured. The call's budget key is
 * hashed (`nodrail.call`), never the raw tool_use_id, and a person's note
 * stays on the machine.
 */
function budgetAttributes(event: RunEvent): Record<string, string> {
  if (
    event.type !== "budget.reserved" &&
    event.type !== "budget.settled" &&
    event.type !== "budget.measured"
  )
    return {};
  const attributes: Record<string, string> = {
    "nodrail.call": runRef(event.key),
  };
  if (event.type === "budget.reserved") {
    attributes["nodrail.budget"] = event.budget;
    attributes["nodrail.amount"] = String(event.amount);
    attributes["nodrail.unit"] = event.unit;
  }
  if (event.type === "budget.settled")
    attributes["nodrail.state"] = event.state;
  if (event.type === "budget.measured") {
    attributes["nodrail.measured.path"] = event.path;
    if (event.amount !== null)
      attributes["nodrail.amount"] = String(event.amount);
  }
  if (event.type !== "budget.settled") {
    attributes["nodrail.tool"] = event.tool;
    attributes["nodrail.operation"] = event.operation;
  }
  return attributes;
}
