import type { PolicyDocument } from "@nodrail/sdk";

/**
 * Something a policy asks of the control plane it is published to: one that
 * doesn't list `feature` isn't given the policy, and `refusal` says why.
 */
export type NeededFeature = {
  feature: string;
  needs(document: PolicyDocument): boolean;
  refusal: string;
  /** Why even a server that lists `feature` can't do it for this policy, or null. */
  problem?(document: PolicyDocument): string | null;
};
