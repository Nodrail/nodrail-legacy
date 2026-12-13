import { createHash } from "node:crypto";
import canonicalize from "canonicalize";
import type { JsonValue } from "./json.ts";

export { isPlainJson, type JsonValue } from "./json.ts";

export const SCHEMA_VERSION = 1;
export const CANONICALIZER_VERSION = 1;

/**
 * What a control plane may read beyond the requests every server since
 * `@nodrail/sdk` 0.12.0 reads, each named by the field it adds: a run's
 * shared `keys`, a declared receipt sent `checked`, and a job's attempt
 * starting and ending (`lifecycle`, at `POST /runtime/runs/lifecycle`),
 * a published revision's webhook `notifications`, and a call that is only
 * counted in a run (`count_only`, at `POST /runtime/actions`). A server answers the
 * ones it reads at `GET /api/v1/runtime/capabilities` (and, for a person's
 * publish, as `features` of `GET /api/v1/rules/live`); one without that
 * route reads none of them. Senders leave out what the server doesn't read.
 */
export const CONTROL_PLANE_FEATURES = [
  "run.keys",
  "receipt.checked",
  "decision.recorded",
  "run.lifecycle",
  "notifications.webhook",
  "step.revision",
  "run.inputs",
  "action.count_only",
] as const;
export type ControlPlaneFeature = (typeof CONTROL_PLANE_FEATURES)[number];

/*
 * The names below are what a control plane lists in `features` once it does
 * the thing itself, and only then: a name here is no claim that any server
 * does. `apply` refuses to publish a policy that needs one to a server that
 * doesn't list it.
 */

/**
 * Counts the saved queries a connected project's gates require (engine
 * level 10). A hook that finds it missing holds such a gate: its own
 * ledger never stands in for the count.
 */
export const GATE_QUERY_FEATURE = "gate.query";

/**
 * The most seconds ago a finished step is said to have finished: past the
 * longest window a query has (90 days), so a step this old, or one whose age
 * isn't known, counts in none.
 */
export const MAX_STEP_AGE = 91 * 24 * 60 * 60;

/**
 * Takes a finished step's own key values (`step_keys`) and counts the step
 * for them, not for its run's; a count for a key's value says how many of
 * that value's runs' steps count for none (`uncounted`). Without it a hook
 * holds a gate on a query per key.
 */
export const STEP_KEYS_FEATURE = "step.keys";

/** Counts run limits that count calls (engine level 12). */
export const LIMIT_CALLS_FEATURE = "limit.calls";

export { EVIDENCE_KEYED_FEATURE } from "./evidence-feature.ts";

/** Says, refusing a call for a full run limit, when to try again. */
export const LIMIT_RETRY_AFTER_FEATURE = "limit.retry_after";

/** Takes the calls a hook let by while the server couldn't answer. */
export const RUN_UNANSWERED_FEATURE = "run.unanswered";

/** Signs its "neither stopped nor paused" answers. */
export const ACCESS_SIGNED_FEATURE = "access.signed";

/**
 * How a hand-back is named to the rules: `claude-code subagenthandback`.
 * It delivers the subagent's final report to its caller, as a stop does,
 * and acts on nothing else, so when no rule covers it it goes ahead: a rule
 * may still deny it or send it to a person, and a receipt contract refuses
 * an invalid receipt. Blocking it by default would strand every subagent
 * that ends this way.
 */
export const HANDBACK_ACTION = {
  tool: "claude-code",
  operation: "subagenthandback",
} as const;

export type ActionDescriptor = {
  tool: string;
  operation: string;
  resource: { kind: string; id: string };
  params: Record<string, JsonValue>;
};

/**
 * The resource id a call is described with when its arguments aren't sent:
 * its kind stays, its value doesn't.
 */
export const REDACTED_RESOURCE = "redacted";

/** The descriptor visible in a pause denial. */
export function redactPausedAction(
  descriptor: ActionDescriptor,
): ActionDescriptor {
  return {
    tool: descriptor.tool,
    operation: descriptor.operation,
    resource: { kind: descriptor.resource.kind, id: REDACTED_RESOURCE },
    params: {},
  };
}

const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** The fingerprint of any JSON value, using the same canonical form as digests. */
export function fingerprint(value: unknown) {
  const canonical =
    typeof value === "string" ? value : canonicalize(value ?? null);
  if (canonical === undefined) throw new Error("Value is not serialisable");
  return sha256(canonical);
}

export function descriptorDigest(
  installationId: string,
  descriptor: ActionDescriptor,
) {
  const canonical = canonicalize({
    canonicalizer: CANONICALIZER_VERSION,
    installation: installationId,
    operation: descriptor.operation,
    params: descriptor.params,
    resource: descriptor.resource,
    schema: SCHEMA_VERSION,
    tool: descriptor.tool,
  });
  if (canonical === undefined)
    throw new Error("Descriptor is not serialisable");
  return sha256(canonical);
}

export const actionDigest = (actionId: string, digest: string) =>
  sha256(`nodrail:action:v1\n${actionId}\n${digest}`);

export const nonceDigest = (nonce: string) =>
  sha256(`nodrail:nonce:v1\n${nonce}`);

export type ActionCode =
  "READY" | "DENIED" | "EXPIRED" | "INVALIDATED" | "PERMIT_ISSUED";

export type ActionStatus = {
  code: ActionCode;
  action_id: string;
  installation_id: string;
  permit_id: string | null;
  descriptor_digest: string;
  action_digest: string;
  reference: string;
  reason: string | null;
  expires_at: string;
};

export type PermitAllow = {
  code: "ALLOW";
  permit_id: string;
  action_id: string;
  action_digest: string;
  installation_id: string;
  claim_nonce: string;
  policy_version_id: string;
  access_epoch: number;
  issued_at: string;
  expires_at: string;
};

export type PermitBlocked = {
  code: Exclude<ActionCode, "READY" | "PERMIT_ISSUED">;
  action_id: string;
  reason: string | null;
};

export type PermitResponse = PermitAllow | PermitBlocked;
export type ReportOutcome = "success" | "failure" | "unknown";
