import { isAccountable } from "./document-kinds.ts";
import { keyedRemotely } from "./level-13/verified-history.ts";
import type { PolicyDocument } from "./policies.ts";
import { byHistory, localOnly } from "./run-evidence.ts";
import { sinceMs } from "./step-query.ts";

/**
 * The evidence bindings and addresses a connected hook will query. What this
 * machine alone answers for is never sent: evidence about a key that it
 * records, and a requirement that reads it by key, age or count (the other
 * requirements keep the gate's own indexes). The age goes as seconds.
 */
export function evidencePins(document: PolicyDocument) {
  if (!isAccountable(document)) return undefined;
  const bindings = Object.entries(document.evidence).flatMap(
    ([evidence, contract]) => {
      const subject = contract.subject;
      return subject === "revision" ||
        subject === "none" ||
        keyedRemotely(document, evidence)
        ? [
            {
              evidence,
              contract_digest: contract.contract,
              verifiers: [
                ...new Set(
                  contract.producers.flatMap(({ verifier }) =>
                    verifier ? [verifier] : [],
                  ),
                ),
              ].sort(),
              subject,
            },
          ]
        : [];
    },
  );
  const requirements = document.gates.flatMap((gate) =>
    (gate.evidence ?? []).flatMap((need, index) =>
      localOnly(need)
        ? []
        : [
            {
              gate: gate.id,
              index,
              evidence: need.evidence,
              authority: need.authority,
              subject: need.subject,
              where: need.where,
              ...(need.max_age === undefined
                ? {}
                : { max_age_seconds: sinceMs(need.max_age) / 1000 }),
              ...(need.count === undefined ? {} : { count: need.count }),
            },
          ],
    ),
  );
  return bindings.length || requirements.length
    ? { bindings, requirements }
    : undefined;
}

/**
 * Whether a document reads evidence by history (engine level 10): evidence
 * about a key, or a requirement with a key subject, `max_age` or `count`.
 */
export function readsHistory(document: PolicyDocument) {
  if (!isAccountable(document)) return false;
  return (
    Object.values(document.evidence).some(
      (contract) =>
        contract.subject !== "revision" && contract.subject !== "none",
    ) || document.gates.some((gate) => (gate.evidence ?? []).some(byHistory))
  );
}
