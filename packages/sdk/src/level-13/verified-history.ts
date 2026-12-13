import { isAccountable } from "../document-kinds.ts";
import type { PolicyDocument } from "../policies.ts";
import { byHistory, localOnly } from "../run-evidence.ts";

/**
 * Whether the control plane holds an evidence about a key: a gate asks for
 * it as `externally-verified`, or only a verifier sends it.
 */
export const keyedRemotely = (
  document: PolicyDocument,
  evidence: string,
): boolean => {
  const contract = isAccountable(document) && document.evidence[evidence];
  if (!contract || !contract.subject.startsWith("key.")) return false;
  return (
    !contract.producers.some((p) => p.class === "runtime-observed") ||
    asksVerifiedHistory(document, evidence)
  );
};

/** Whether a gate asks for `externally-verified` evidence by key, age or count. */
const asksVerifiedHistory = (document: PolicyDocument, evidence?: string) =>
  isAccountable(document) &&
  document.gates.some((gate) =>
    (gate.evidence ?? []).some(
      (need) =>
        (evidence === undefined || need.evidence === evidence) &&
        byHistory(need) &&
        !localOnly(need),
    ),
  );

/**
 * Whether the control plane must hold or judge evidence by key, age or
 * count for this policy.
 */
export const usesVerifiedHistory = (document: PolicyDocument): boolean =>
  asksVerifiedHistory(document) ||
  (isAccountable(document) &&
    Object.keys(document.evidence).some((name) =>
      keyedRemotely(document, name),
    ));
