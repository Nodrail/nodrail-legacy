import { GATE_QUERY_FEATURE } from "@nodrail/sdk/protocol";
import type { PendingFeature } from "./pending-feature";

export const gateQuery: PendingFeature = {
  name: GATE_QUERY_FEATURE,
  served: true,
};
