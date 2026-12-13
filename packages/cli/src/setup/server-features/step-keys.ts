import { isAccountable } from "@nodrail/sdk";
import { STEP_KEYS_FEATURE } from "@nodrail/sdk/protocol";
import type { NeededFeature } from "./needed-feature.ts";

/** A gate on a query per key counts each step by the key it was made under. */
export const stepKeys: NeededFeature = {
  feature: STEP_KEYS_FEATURE,
  needs: (document) =>
    isAccountable(document) &&
    document.gates.some((gate) =>
      (gate.queries ?? []).some(
        ({ per, read }) =>
          per !== null || Object.keys(read.keys ?? {}).length > 0,
      ),
    ),
  refusal: `A gate here counts a saved query's steps by key, which this control plane doesn't do for each step: it doesn't list ${STEP_KEYS_FEATURE}. Upgrade the control plane, or keep the gate out of the policy you publish.`,
};
