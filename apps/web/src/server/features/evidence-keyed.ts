import { EVIDENCE_KEYED_FEATURE } from "@nodrail/sdk/protocol";
import type { PendingFeature } from "./pending-feature";

export const evidenceKeyed: PendingFeature = {
  name: EVIDENCE_KEYED_FEATURE,
  served: true,
};
