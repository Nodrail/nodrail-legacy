// A run's steps as decision reporting sends them to `POST /runtime/steps`:
// what the hook read, never what the agent wrote. A finished step carries
// its receipt's reading, with only what `checkedReceipt` allows.
import type { QueuedStep } from "./decision-report.ts";
import type { StepReport } from "./local-hook.ts";
import { hasContracts, type PolicyDocument } from "./policies.ts";
import { withKeys, type KeyValues } from "./keys.ts";
import { MAX_STEP_AGE } from "./protocol.ts";
import type { RunEvent } from "./runs.ts";
import { storable } from "./storable.ts";
import { checkedReceipt, sharedRoles } from "./shapes/receipt.ts";
import type { ResolvedShape } from "./shapes/types.ts";

type Finished = Extract<RunEvent, { type: "step.finished" }>;

/**
 * A finish as a fixed receipt is sent: verdict, findings and usage. For a
 * declared receipt, read from only what its contract shares (`sharedRoles`),
 * as the control plane reads it.
 */
function readingOf(event: Finished, shape?: ResolvedShape) {
  if (!shape) return pick(event);
  const value = event.receipt?.state === "valid" ? event.receipt.value : null;
  const roles = value ? sharedRoles(shape, value) : null;
  return {
    verdict: roles?.verdict ?? null,
    findings: [],
    usage: roles?.usage ?? {},
  };
}

const pick = (event: Finished) => ({
  verdict: event.verdict,
  findings: event.findings,
  usage: event.usage,
});

/**
 * What a finished step's receipt sends, read here and never as written: a
 * declared receipt as the hook checked it, with only what its contract
 * shares (`checkedReceipt`); a fixed one as its verdict, findings and
 * usage. Nothing when the step ended without a receipt.
 */
function sentReceipt(event: Finished, document: PolicyDocument) {
  const contract = hasContracts(document)
    ? document.receipts[event.agent]
    : undefined;
  if (event.receipt && contract)
    return { checked: checkedReceipt(event.receipt, contract.shape) };
  const said =
    event.verdict !== null ||
    event.findings.length > 0 ||
    Object.keys(event.usage).length > 0;
  return said ? readingOf(event) : null;
}

/**
 * A step starting or finishing, as `/runtime/steps` takes it, with a
 * checked receipt's reading for a control plane without `receipt.checked`;
 * null for any other event.
 */
export function stepItem(
  run: string,
  event: RunEvent,
  input: {
    policyDigest: string | null;
    document: PolicyDocument;
    /** The run's keys that may leave the machine. */
    keys?: Readonly<KeyValues> | null;
  },
  details?: StepReport,
): Omit<QueuedStep, "type"> | null {
  if (event.type !== "step.started" && event.type !== "step.finished")
    return null;
  const item = storable({
    run: withKeys({ key: run }, input.keys),
    agent: event.agent,
    ...(input.policyDigest ? { policy_digest: input.policyDigest } : {}),
    step: { id: event.step, agent: event.agent },
  });
  if (event.type === "step.started")
    return { item: { ...item, event: "started" } };
  const receipt = storable(sentReceipt(event, input.document));
  const shape = hasContracts(input.document)
    ? input.document.receipts[event.agent]?.shape
    : undefined;
  return {
    finished: event.at,
    item: {
      ...item,
      event: "finished",
      via: details?.via,
      ...(receipt ? { receipt } : {}),
      // Sent even when empty: it counts for no value, which isn't unknown.
      step_keys: details?.counts ?? {},
      // A digest of the agent's definition: no value of the work in it.
      ...(event.revision ? { revision: event.revision } : {}),
    },
    ...(receipt && "checked" in receipt
      ? { reading: readingOf(event, shape) }
      : {}),
  };
}

/** How far this machine's clock may be set back before an age isn't known. */
const CLOCK_SLACK_MS = 60_000;

/**
 * How many seconds ago a queued step finished, for a server that counts
 * steps for gates (`gate.query`): the queue may have waited for days.
 * Rounded up, and the most there is when it isn't known, so it never makes
 * a step newer: a step queued without its time (by an older hook), or one
 * from the future, since this machine's clock was set back.
 */
export function stepAge({ finished }: QueuedStep, now: number) {
  const age = now - Date.parse(finished ?? "");
  if (!(age >= -CLOCK_SLACK_MS)) return MAX_STEP_AGE;
  return Math.min(Math.ceil(Math.max(age, 0) / 1000), MAX_STEP_AGE);
}
