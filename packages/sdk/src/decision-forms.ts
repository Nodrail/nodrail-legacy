// The form each queued item is sent in: split into requests the control plane
// takes, without call arguments, and with only the fields it reads.
import { forServer, type Features } from "./capabilities.ts";
import type { QueuedDecision, QueuedStep } from "./decision-report.ts";
import { stepAge } from "./decision-steps.ts";
import { GATE_QUERY_FEATURE, REDACTED_RESOURCE } from "./protocol.ts";

/** What one request carries at most: the control plane's limits, with room. */
export const REQUEST_LIMITS = { items: 100, bytes: 60 * 1024 };

/** Decisions in requests under the control plane's limits, in order. */
export function chunks(decisions: QueuedDecision[], features: Features) {
  const out: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  let size = 0;
  for (const decision of decisions) {
    const item = forServer(decision.item, features);
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (
      current.length &&
      (current.length >= REQUEST_LIMITS.items ||
        size + bytes > REQUEST_LIMITS.bytes)
    ) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += bytes;
  }
  if (current.length) out.push(current);
  return out;
}

/** A decision as it is sent without call arguments: no resource, parameters or reason. */
export function redactDecision(item: QueuedDecision["item"]) {
  const { params: _params, resource, reason: _reason, ...safe } = item;
  const kind = (resource as { kind?: unknown } | null)?.kind;
  return { ...safe, params: {}, resource: { kind, id: REDACTED_RESOURCE } };
}

/**
 * A step as this server reads it. How long ago it finished is read as it is
 * sent, each time: the queue may have waited.
 */
export function sentStep(entry: QueuedStep, features: Features, now: number) {
  const item = forServer(entry.item, features, entry.reading);
  return item.event === "finished" && features.has(GATE_QUERY_FEATURE)
    ? { ...item, age: stepAge(entry, now) }
    : item;
}
