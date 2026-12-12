import type { PolicyDocument } from "@nodrail/sdk";
import { evidenceKeyed } from "./evidence-keyed.ts";
import { gateQuery } from "./gate-query.ts";
import { limitCalls } from "./limit-calls.ts";
import { limitRetryAfter } from "./limit-retry-after.ts";
import type { NeededFeature } from "./needed-feature.ts";
import { stepKeys } from "./step-keys.ts";

/** Each thing a policy may need of a server, the first said first. */
export const NEEDED_FEATURES: readonly NeededFeature[] = [
  gateQuery,
  stepKeys,
  limitCalls,
  evidenceKeyed,
  limitRetryAfter,
];

/** What the policy needs of the server it is published to. */
export const neededFeatures = (
  document: PolicyDocument,
  known = NEEDED_FEATURES,
) => known.filter((each) => each.needs(document));
