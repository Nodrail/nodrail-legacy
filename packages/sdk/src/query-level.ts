// Which hooks a gate on a saved query reaches in a connected project. The
// control plane counts it for engine level 13 and later; a hook before that
// reads its own machine's ledger instead and says nothing about it. Such a
// hook refuses a whole file that asks for a later level, so a file with the
// gate should ask for one. Pure.
import { parse } from "yaml";
import { declaredGates } from "./document-kinds.ts";
import { isAccountable, type PolicyDocument } from "./policies.ts";

/** The first engine whose connected hooks ask the control plane for the count. */
export const COUNTED_ENGINE_LEVEL = 13;

/** The highest engine level a rule file asks for; 0 when it names none. */
function askedLevel(text: string) {
  const items: unknown = parse(text);
  const levels = (Array.isArray(items) ? items : []).map((item) =>
    Number(
      (item as { required_engine_version?: unknown } | null)
        ?.required_engine_version ?? 0,
    ),
  );
  return Math.max(0, ...levels);
}

/**
 * The gates on a saved query that an older hook would decide by itself, each
 * with what to do; none when the file already keeps such hooks out.
 */
export function ownLedgerGates(
  text: string,
  document: PolicyDocument,
): { gate: string; message: string }[] {
  if (!isAccountable(document)) return [];
  const gates = declaredGates(document.gates).filter(
    (gate) => gate.queries?.length,
  );
  if (!gates.length || askedLevel(text) >= COUNTED_ENGINE_LEVEL) return [];
  return gates.map(({ name }) => ({
    gate: name,
    message: `Gate ${name} requires a saved query, which the control plane counts. A hook from @nodrail/sdk 0.17.0 or earlier would decide it from its own machine's runs instead, and not say so. Put required_engine_version: ${COUNTED_ENGINE_LEVEL} in the file with the gate: such a hook then blocks every call, not only the ones the gate covers, until it is updated.`,
  }));
}
