import { EVIDENCE_KEYED_FEATURE } from "@nodrail/sdk/protocol";
import { usesVerifiedHistory } from "@nodrail/sdk/yaml";
import type { NeededFeature } from "./needed-feature.ts";

export const evidenceKeyed: NeededFeature = {
  feature: EVIDENCE_KEYED_FEATURE,
  needs: usesVerifiedHistory,
  refusal: `A gate here requires externally-verified evidence by key, age or count, which this control plane can't answer for: it doesn't list ${EVIDENCE_KEYED_FEATURE}. To publish it, upgrade the control plane, or keep the gate out of the policy you publish.`,
};
