import { RUN_UNANSWERED_FEATURE } from "@nodrail/sdk/protocol";
import type { PendingFeature } from "./pending-feature";

export const runUnanswered: PendingFeature = {
  name: RUN_UNANSWERED_FEATURE,
  served: true,
};
