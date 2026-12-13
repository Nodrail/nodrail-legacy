// Engine level 10 for evidence read by history: an evidence about a key
// (`subject: key.<name>`), and a requirement with `max_age`, `count` or a
// key subject. An older engine refuses the file instead of reading them as
// "the latest result about this revision".
import type { Compiling } from "./compile-runs.ts";
import { levelOf } from "./compile-queries.ts";
import { SHARED_ENGINE_LEVEL } from "./level-13/level.ts";
import { pick } from "./positions.ts";
import { QUERY_ENGINE_LEVEL } from "./query-entry.ts";
import type { RequirementEntry } from "./run-entries.ts";
import { ACCOUNTABLE_ENGINE_LEVEL } from "./shapes/limits.ts";

export { historyOf } from "./shapes/subjects.ts";

/** A `sources` entry needs engine level 5 in its own file. */
export function checkSourceLevels(compiling: Compiling, tooLow: string) {
  for (const place of compiling.state.sources?.values() ?? [])
    if (levelOf(compiling, place.file) < ACCOUNTABLE_ENGINE_LEVEL)
      compiling.collector.error(place, tooLow);
}

/** The same level as saved queries: one engine release brought both. */
export const HISTORY_ENGINE_LEVEL = QUERY_ENGINE_LEVEL;

const tooLow = (what: string, level: number) =>
  `${what} needs required_engine_version: ${level} in this file, so older engines refuse it.`;

/** Evidence read by key, age or count. */
const byHistory = (need: RequirementEntry) =>
  need.evidence !== undefined &&
  (need.count !== undefined ||
    need.max_age !== undefined ||
    need.subject?.startsWith("key.") === true);

/** An evidence as written, before its contract compiles. */
type Declared = { subject?: unknown; producers?: unknown } | undefined;

/** Each declared evidence about a key, and whether only a verifier sends it. */
function keyedEvidence(contracts: Record<string, unknown> | undefined) {
  return Object.entries(contracts ?? {}).flatMap(([name, raw]) => {
    const declared = raw as Declared;
    if (!String(declared?.subject).startsWith("key.")) return [];
    const producers = Array.isArray(declared?.producers)
      ? (declared.producers as { class?: unknown }[])
      : [];
    const verifiedOnly =
      producers.length > 0 &&
      producers.every((each) => each?.class === "externally-verified");
    return [{ name, verifiedOnly }];
  });
}

/**
 * Each place that reads evidence by history in a file below the level that
 * reads it: 10 on this machine, 13 when the control plane answers.
 */
export function checkHistoryLevels(compiling: Compiling) {
  const { contracts } = compiling.state;
  const keyed = keyedEvidence(contracts?.contracts.evidence);
  if (contracts && keyed.length) {
    const needed = keyed.some(({ verifiedOnly }) => verifiedOnly)
      ? SHARED_ENGINE_LEVEL
      : HISTORY_ENGINE_LEVEL;
    if (levelOf(compiling, contracts.file) < needed)
      compiling.collector.error(
        pick(contracts, [["contracts", "evidence"]], "key"),
        tooLow("Evidence about a key", needed),
      );
  }
  // One producer, pinned, records it here: an agent can't forge a result.
  for (const { name, verifiedOnly } of keyed)
    if (!verifiedOnly && !compiling.state.sources?.has(name))
      compiling.collector.error(
        pick(contracts!, [["contracts", "evidence", name]], "key"),
        `Evidence about a key counts only from one pinned producer: declare a check named ${name} in nodrail.yaml, or pin it with a sources entry (evidence: { ${name}: cli:evidence-run }).`,
      );
  for (const gate of compiling.state.gates.values())
    (gate.requires ?? []).forEach((need, index) => {
      if (!byHistory(need)) return;
      const verified = need.authority === "externally-verified";
      const needed = verified ? SHARED_ENGINE_LEVEL : HISTORY_ENGINE_LEVEL;
      if (levelOf(compiling, gate.file) < needed)
        compiling.collector.error(
          pick(gate, [["requires", index]]),
          tooLow(
            verified
              ? "Externally verified evidence by key, age or count"
              : "Evidence by key, age or count",
            needed,
          ),
        );
    });
}
