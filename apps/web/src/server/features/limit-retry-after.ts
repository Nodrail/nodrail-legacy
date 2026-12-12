import { LIMIT_RETRY_AFTER_FEATURE } from "@nodrail/sdk/protocol";
import type { PendingFeature } from "./pending-feature";

export const limitRetryAfter: PendingFeature = {
  name: LIMIT_RETRY_AFTER_FEATURE,
  served: true,
};
