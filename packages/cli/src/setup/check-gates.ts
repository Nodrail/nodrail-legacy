// What plan notes about gates on a declared check's evidence. A check
// records what it observed ({ exit_code, started_at, finished_at,
// definition }, and the fields its `record` derives); it gives a run no
// meaning of its own. So plan says, for information, where the team's
// declarations make a gate open on a run that exited non-zero, or never open.
import { isAccountable, type AccountableDocument } from "@nodrail/sdk";
import { parse } from "yaml";
import {
  acceptsNonZero,
  judgeRun,
  manifestChecks,
  type CheckConfig,
} from "../project/check-result.ts";
import { readProject, type ProposedProject } from "../project/project.ts";
import { keyCheckNotes } from "../contracts/check-subjects.ts";
import { effectiveDocument, evidenceNeeds } from "./accountable.ts";
import type { Runtime } from "./state.ts";

/** How a person adds an MCP server on each host, and where it then is. */
const ADD_SERVER: Record<Runtime, { command: string; where: string }> = {
  "claude-code": { command: "claude mcp add", where: "in this folder" },
  codex: { command: "codex mcp add", where: "once, for every folder" },
  copilot: { command: "copilot mcp add", where: "once, for every folder" },
};

/**
 * How to give the host the check tool, when a gate waits for a declared
 * check: apply never sets it up, as it runs commands on an agent's word.
 * Nothing when nodrail.yaml declares that server as a connection.
 */
function checkToolNotes(
  document: AccountableDocument,
  manifest: string | null,
  runtime: Runtime,
): string[] {
  const checks = manifestChecks(manifest);
  const names = [
    ...new Set(
      evidenceNeeds(document)
        .filter(
          ({ need }) =>
            checks.has(need.evidence) &&
            need.authority !== "externally-verified",
        )
        .map(({ need }) => need.evidence),
    ),
  ];
  const { connections } = (parse(manifest ?? "") ?? {}) as {
    connections?: unknown;
  };
  if (
    names.length === 0 ||
    JSON.stringify(connections ?? {}).includes('"--allow-checks"')
  )
    return [];
  const { command, where } = ADD_SERVER[runtime];
  const [subject, them] =
    names.length === 1
      ? [`Check ${names[0]} opens a gate`, "it"]
      : [`Checks ${names.join(", ")} open gates`, "them"];
  return [
    `${subject}. An agent runs ${them} with the MCP tool nodrail_run_check, which apply doesn't set up: run \`${command} checks -- npx -y @nodrail/cli mcp --allow-checks\` ${where}, unless you have already.`,
  ];
}

/** The notes on gate requirements that read a declared check's evidence. */
export function checkGateNotes(
  project: { root: string; proposed?: ProposedProject },
  effective: string,
  runtime: Runtime,
): string[] {
  const manifest = (project.proposed ?? readProject(project.root)).manifest;
  const checks = manifestChecks(manifest);
  if (checks.size === 0) return [];
  const notes = keyCheckNotes(manifest);
  const document = effectiveDocument(effective);
  if (!document || !isAccountable(document)) return notes;
  return [
    ...notes,
    ...gateNotes(document, checks),
    ...checkToolNotes(document, manifest, runtime),
  ];
}

function gateNotes(
  document: AccountableDocument,
  checks: Map<string, CheckConfig>,
) {
  return evidenceNeeds(document).flatMap(({ gateName, need }) => {
    const contract = document.evidence[need.evidence];
    const check = checks.get(need.evidence);
    if (!check || !contract) return [];
    const success = judgeRun(contract, check, 0);
    if (success.state !== "valid") {
      const issues = success.issues.map((i) => `${i.path}: ${i.code}`);
      return [
        `Gate "${gateName}" never opens on ${need.evidence}: its contract refuses even a run that exits 0 (${issues.join(", ")}). The check records exit_code, started_at, finished_at and definition where the contract declares them; derive any other field the contract requires with checks.${need.evidence}.record.`,
      ];
    }
    if (need.where.length === 0 && acceptsNonZero(contract, check))
      return [
        `Gate "${gateName}" opens on any valid ${need.evidence} result, a run that exits non-zero included: its contract accepts one and the requirement has no where. Add a where, such as where: { exit_code: 0 }, or let the contract accept only that (exit_code: { type: integer, min: 0, max: 0 }).`,
      ];
    return [];
  });
}
