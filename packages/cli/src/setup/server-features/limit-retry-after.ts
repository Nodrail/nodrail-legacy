import { countedByServer, runLimitsOf } from "@nodrail/sdk";
import { LIMIT_RETRY_AFTER_FEATURE } from "@nodrail/sdk/protocol";
import type { NeededFeature } from "./needed-feature.ts";

export const limitRetryAfter: NeededFeature = {
  feature: LIMIT_RETRY_AFTER_FEATURE,
  // From engine level 12 on, too: what matters is who counts it here.
  needs: (document) =>
    runLimitsOf(document).some(
      (limit) => limit.wait !== undefined && countedByServer(limit),
    ),
  refusal: `A run limit here waits for a slot the control plane counts (wait), which this one can't say when to ask for again: it doesn't list ${LIMIT_RETRY_AFTER_FEATURE}. To publish it, upgrade the control plane once it does, or take wait off the limit.`,
};
