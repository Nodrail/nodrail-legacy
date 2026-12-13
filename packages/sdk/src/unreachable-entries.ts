// Which entries of a policy go ahead when the control plane can't answer
// (`unreachable: allow`, engine level 11). Only what the control plane
// counts can say so: run limits, and budgets across the environment or
// measured by telemetry. Stops, pauses and path locks never can. Pure and
// free of Node APIs, so it runs in a browser too.
import { countedByServer, countsCalls } from "./coordination-rules.ts";
import { limitsOf, runLimitsOf, telemetryBudgetsOf } from "./document-kinds.ts";
import type { PolicyDocument } from "./policies.ts";

/** The ids of every entry marked `unreachable: allow`. */
export function unreachableAllowed(document: PolicyDocument): string[] {
  return [
    ...runLimitsOf(document),
    ...limitsOf(document),
    ...telemetryBudgetsOf(document),
  ]
    .filter((entry) => entry.unreachable === "allow")
    .map(({ id }) => id);
}

/** Whether any entry goes ahead when the control plane can't answer. */
export const usesUnreachable = (document: PolicyDocument) =>
  unreachableAllowed(document).length > 0;

/**
 * The run limits a call goes ahead past when the access check can't be
 * answered: every limit that can deny must say `unreachable: allow`, else
 * the first that doesn't holds the call. A `mode: warn` limit denies
 * nothing, so it never holds one; nor does a limit across this machine,
 * which the hook counts either way, nor one that counts calls and doesn't
 * match this one (`calls`: the ids of those that do).
 */
export function unansweredRunLimits(
  document: PolicyDocument,
  calls: readonly string[] = [],
): {
  allowed: string[];
  holding: string | null;
} {
  const denying = runLimitsOf(document).filter(
    (limit) =>
      limit.mode !== "warn" &&
      countedByServer(limit) &&
      (!countsCalls(limit) || calls.includes(limit.id)),
  );
  const holding = denying.find(({ unreachable }) => unreachable !== "allow");
  return {
    allowed: denying.map(({ id }) => id),
    holding: holding?.id ?? null,
  };
}

/** Of `ids`, the budgets that can't go ahead unanswered; none: every one can. */
export function holdingBudgets(
  document: PolicyDocument,
  ids: Iterable<string>,
): string[] {
  const allowed = new Set(unreachableAllowed(document));
  return [...ids].filter((id) => !allowed.has(id));
}
