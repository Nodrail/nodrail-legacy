import { LIMIT_CALLS_FEATURE } from "@nodrail/sdk/protocol";
import type { PendingFeature } from "./pending-feature";

export const limitCalls: PendingFeature = {
  name: LIMIT_CALLS_FEATURE,
  served: true,
};
