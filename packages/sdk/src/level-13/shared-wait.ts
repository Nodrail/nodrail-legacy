import { countedLocally } from "../coordination-rules.ts";
import { runLimitsOf, type PolicyDocument } from "../policies.ts";

/**
 * Whether a run limit only a control plane counts holds a call for a slot
 * (`wait`): an older engine refuses the policy, which says so. A limit a
 * hook can count itself had its `wait` from engine level 12 on, and an
 * older hook in a connected project denies its calls without waiting.
 */
export const usesSharedWait = (document: PolicyDocument): boolean =>
  runLimitsOf(document).some(
    (limit) => limit.wait !== undefined && !countedLocally(limit),
  );
