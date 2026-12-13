// What plan says of a gate that reads a run's key: the key names the work,
// not the code, so on its own the gate doesn't ask that this code was
// reviewed. For information: some gates mean just that, such as an approval.
import {
  declaredGates,
  evidenceOf,
  isAccountable,
  type PolicyDocument,
} from "@nodrail/sdk";
import { subjectKey } from "./key-subject.ts";

type Gate = ReturnType<typeof declaredGates>[number];

/** The keys a gate's requirements read. */
function keysRead(gate: Gate): string[] {
  const queries = "queries" in gate && gate.queries ? gate.queries : [];
  const about = evidenceOf(gate).map(({ subject }) => subjectKey(subject));
  return [
    ...new Set(
      [...queries.map(({ per }) => per), ...about].filter(
        (key) => key !== null,
      ),
    ),
  ];
}

/** Whether a requirement is met only by a look at the code as it is now. */
const readsCode = (gate: Gate) =>
  evidenceOf(gate).some(({ subject }) => subject === "revision") ||
  gate.requires.some(
    (need) =>
      need.since.length > 0 ||
      ("subject" in need && need.subject === "revision"),
  );

/** Each gate on a key with no requirement on the code beside it. */
export const keyOnlyNotes = (document: PolicyDocument | null): string[] =>
  document && isAccountable(document)
    ? declaredGates(document.gates).flatMap((gate) => {
        const keys = keysRead(gate);
        return keys.length && !readsCode(gate)
          ? [
              `Gate "${gate.name}" reads this run's ${keys.join(" and ")}, not the code: it doesn't ask that the code as it is now was reviewed. To ask for that too, add a requirement with subject: revision, or a receipt with since.`,
            ]
          : [];
      })
    : [];
