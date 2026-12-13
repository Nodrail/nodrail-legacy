import { GATE_QUERY_FEATURE } from "@nodrail/sdk/protocol";
import { readsQueries, unsharedQueryReads } from "@nodrail/sdk/yaml";
import type { NeededFeature } from "./needed-feature.ts";

export const gateQuery: NeededFeature = {
  feature: GATE_QUERY_FEATURE,
  needs: readsQueries,
  refusal: `A gate here requires a saved query (requires[].query), which this control plane can't count: it doesn't list ${GATE_QUERY_FEATURE}. Upgrade the control plane, or keep the gate out of the policy you publish.`,
  problem: (document) => unsharedQueryReads(document)[0] ?? null,
};
