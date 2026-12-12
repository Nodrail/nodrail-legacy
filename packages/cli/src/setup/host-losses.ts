import { limitCount, runLimitsOf, type PolicyDocument } from "@nodrail/sdk";
import type { ProjectSetup } from "@nodrail/sdk/yaml";
import { effectiveDocument } from "./accountable.ts";
import { agentUsage, CODEX_USAGE_NOTE } from "./agent-usage.ts";
import { codexLosses } from "./codex.ts";
import { copilotLosses } from "./copilot.ts";
import { hostRunNotes, hostRunProblems } from "./host-run.ts";
import { HOST_NAMES, type Runtime } from "./state.ts";

/**
 * What the team's agents ask that this host can't set, each said, never
 * dropped quietly: the host offers them its defaults there instead. And
 * the run limits it can't count: dispatches, on a host other than Claude
 * Code; and the connections it runs itself, which Nodrail no longer holds to
 * their URL. A note, while another runtime of the project enforces them; a
 * problem, when none does.
 */
export function hostLosses(
  runtime: Runtime,
  setup: ProjectSetup,
  effective = "",
) {
  const members = setup.agents.filter((agent) =>
    setup.team!.members.includes(agent.name),
  );
  const document = effectiveDocument(effective);
  const limits = uncountedDispatches(document, runtime, setup.runtimes);
  const calls = runtime === "codex" ? codexCallNotes(document) : [];
  const agents =
    runtime === "codex"
      ? codexLosses(members)
      : runtime === "copilot"
        ? copilotLosses(members)
        : [];
  // Codex's usage telemetry isn't set up either: said where it would be on.
  const usage =
    runtime === "codex" && agentUsage(setup) ? [CODEX_USAGE_NOTE] : [];
  return {
    notes: [
      ...agents,
      ...limits.notes,
      ...calls,
      ...usage,
      ...hostRunNotes(runtime, setup.connections),
    ],
    problems: [
      ...limits.problems,
      ...hostRunProblems(runtime, setup.connections),
    ],
  };
}

/** The hosts whose hooks see a dispatch end, so a limit on dispatches is counted. */
const COUNTS_DISPATCHES: readonly Runtime[] = ["claude-code"];

/**
 * Dispatches are counted only where a synchronous dispatch ends in an
 * outcome the hook sees. On another host a limit that counts them only
 * warns, whatever its mode: said, when another runtime of the project keeps
 * denying with the same policy; refused, when none does, so a limit that
 * says deny never quietly denies nothing.
 */
export function uncountedDispatches(
  document: PolicyDocument | null,
  host: Runtime,
  runtimes: readonly Runtime[],
) {
  const none = { notes: [] as string[], problems: [] as string[] };
  if (!document) return none;
  const limits = runLimitsOf(document).filter(
    (limit) => limit.mode !== "warn" && limitCount(limit) === "dispatches",
  );
  const enforcing = runtimes.filter((each) => COUNTS_DISPATCHES.includes(each));
  const names = (hosts: readonly Runtime[]) =>
    hosts.map((each) => HOST_NAMES[each]).join(" and ");
  if (!enforcing.length)
    return {
      notes: [],
      problems: limits.map(
        ({ id }) =>
          `Run limit ${id} counts dispatches, and no runtime of this project reports when a dispatch ends: on ${names(runtimes)} it would only warn. Set mode: warn, count sessions, or add a runtime that counts dispatches (${names(COUNTS_DISPATCHES)}).`,
      ),
    };
  if (COUNTS_DISPATCHES.includes(host)) return none;
  return {
    notes: limits.map(
      ({ id }) =>
        `Run limit ${id} counts dispatches, and ${HOST_NAMES[host]} doesn't report when a dispatch ends: here it only warns at each dispatch and counts none. ${names(enforcing)} enforces it.`,
    ),
    problems: [],
  };
}

/**
 * Codex reports how a command exited, whatever the code, but nothing for a
 * call that was rejected, interrupted or couldn't start, or a command still
 * running when its turn ends (seen live on 0.174.0): its place is held until
 * its lease runs out (10 minutes). Said in advance, never found out.
 */
export function codexCallNotes(document: PolicyDocument | null) {
  if (!document) return [];
  return runLimitsOf(document)
    .filter((limit) => limitCount(limit) === "calls")
    .map(
      ({ id }) =>
        `Run limit ${id} counts calls. On Codex, a call that is rejected, interrupted or can't start, or a command still running when its turn ends, keeps its place for 10 minutes from its start, unless the agent waits for the command to finish.`,
    );
}
