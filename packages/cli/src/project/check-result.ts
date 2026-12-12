// What a declared check's run offers the team's evidence contract, shared by
// the MCP check tool and by `plan`, which reads the same contracts. The
// runner observes; it never says whether a run passed. The contract decides
// what is valid evidence, and a gate's `where` decides what counts.
import { createHash } from "node:crypto";
import type { EvidenceContract } from "@nodrail/sdk";
import { checkValue, PAYLOAD_BYTES } from "@nodrail/sdk/contracts";
import { CHECK_OBSERVATION, declaredChecks } from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import type { z } from "zod";

export type CheckConfig = z.infer<typeof declaredChecks>[string];

/** The checks nodrail.yaml declares, or none when it can't be read. */
export function manifestChecks(
  manifest: string | null,
): Map<string, CheckConfig> {
  try {
    const checks = declaredChecks.safeParse(
      (parse(manifest ?? "") as { checks?: unknown } | null)?.checks ?? {},
    );
    return new Map(checks.success ? Object.entries(checks.data) : []);
  } catch {
    return new Map();
  }
}

/** What the check runner observed of one run. */
export type CheckObservation = {
  exit_code: number;
  started_at: string;
  finished_at: string;
  /** The digest of the check's definition as it ran: see definitionOf. */
  definition: string;
};

/** JSON with each object's keys in order, so equal values read the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * `sha256:` over the check's name and its definition as nodrail.yaml
 * resolves it (defaults filled in), so a changed command, setup, subject,
 * timeout or mapping is visible in every event it records.
 */
export const definitionOf = (name: string, check: CheckConfig) =>
  `sha256:${createHash("sha256").update(canonical({ name, check })).digest("hex")}`;

/**
 * The value a run offers the contract: each observed field the contract's
 * shape declares, and each field the check's `record` derives from the
 * observation. Nothing else, and no status of Nodrail's own.
 */
export function checkResult(
  contract: EvidenceContract,
  check: CheckConfig,
  observation: CheckObservation,
): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  for (const field of CHECK_OBSERVATION)
    if (Object.hasOwn(contract.shape.properties, field))
      value[field] = observation[field];
  for (const [field, { from, map }] of Object.entries(check.record ?? {})) {
    const seen = String(observation[from]);
    const key = Object.hasOwn(map, seen) ? seen : "*";
    if (Object.hasOwn(map, key)) value[field] = map[key];
  }
  return value;
}

/** A run of the check that exited with this code, as `plan` imagines it. */
const imagined = (check: CheckConfig, code: number): CheckObservation => ({
  exit_code: code,
  started_at: "2000-01-01T00:00:00.000Z",
  finished_at: "2000-01-01T00:00:01.000Z",
  definition: definitionOf("check", check),
});

/** The contract's verdict on a run that exited with this code. */
export function judgeRun(
  contract: EvidenceContract,
  check: CheckConfig,
  code: number,
) {
  return checkValue(
    contract.shape,
    checkResult(contract, check, imagined(check, code)),
    PAYLOAD_BYTES.evidence,
  );
}

/** Whether a run that exited non-zero is valid evidence under the contract. */
export const acceptsNonZero = (
  contract: EvidenceContract,
  check: CheckConfig,
) => judgeRun(contract, check, 1).state === "valid";
