// What a result about a key (`evidence.<name>.subject: key.<key>`, engine
// level 10) is about: this run's value of the key, as the hook pinned it,
// else as the environment or branch gives it, and only while they all agree:
// a check run on another issue's branch says nothing of this one. Never a
// tool's argument: an agent can't record a result for another issue than the
// one it works on.
import { keysOf, type PolicyDocument } from "@nodrail/sdk";
import { QUERY_ENGINE_LEVEL } from "@nodrail/sdk/yaml";
import { runKey } from "@nodrail/sdk/hook-runs";
import { currentBranch, currentPins, keyMismatch } from "@nodrail/sdk/ledger";
import { CliError } from "../io.ts";

/** The key an evidence's results are about, or null for a revision or none. */
export const subjectKey = (subject: string | undefined): string | null =>
  subject?.startsWith("key.") ? subject.slice("key.".length) : null;

/**
 * The run's value of `key`: the hook's pin for the run this folder joins
 * (NODRAIL_RUN, else its branch's), else what the environment or branch
 * gives. Refused, saying why, when there is none, or when the environment
 * or the branch gives another now.
 */
export function keySubject(
  place: { cwd: string; env: Record<string, string | undefined> },
  document: PolicyDocument,
  { evidence, key }: { evidence: string; key: string },
): { kind: "key"; key: string; value: string } {
  // The locked policy's declaration, as the hook reads it: never the
  // working tree's nodrail.yaml, which an agent can edit.
  const declaration = keysOf(document)[key];
  if (!declaration)
    throw new CliError(
      `${evidence} is about key ${key}, which the locked policy doesn't declare.`,
    );
  const run = runKey(place.cwd, null, place.env, { pin: false }) ?? "";
  // The MCP server outlives a switch of branch, so it is read again.
  const branch = currentBranch(place.cwd, { again: true }) || null;
  const found = currentPins(place.cwd, run, place.env, { [key]: declaration })[
    key
  ];
  if (!found)
    throw new CliError(
      `${evidence} is about this run's ${key}, and none is known here: ${key} comes from ${declaration.from.join(", ")}.`,
    );
  const problem = keyMismatch({ name: key, declaration }, found, {
    env: place.env,
    branch: () => branch,
  });
  if (problem) throw new CliError(`${evidence} can't be recorded: ${problem}.`);
  return { kind: "key", key, value: found.value };
}

/** Level 10 when nodrail.yaml declares evidence about a key, else null. */
export const keyedLevel = (evidence: Record<string, unknown>) =>
  Object.values(evidence).some(
    (declared) =>
      subjectKey(String((declared as { subject?: unknown })?.subject)) !== null,
  )
    ? QUERY_ENGINE_LEVEL
    : null;

/** The variable a check about a key reads its value from: NODRAIL_KEY_ISSUE. */
export const keyVariable = (key: string) => `NODRAIL_KEY_${key.toUpperCase()}`;
