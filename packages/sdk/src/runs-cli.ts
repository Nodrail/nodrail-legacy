// `nodrail-policy runs`: what the local ledger recorded, for people to read.
import {
  ledgerDirectory,
  readWholeRun,
  readRuns,
  type Environment,
} from "./ledger.ts";
import { pinnedKeys } from "./run-keys.ts";
import { visible } from "./terminal-text.ts";
import { isAgentEvent, jobState, type RunEvent } from "./runs.ts";

type Out = { log: (text: string) => void; error: (text: string) => void };

const time = (at: string) => at.slice(0, 16).replace("T", " ");

type Describers = {
  [Type in RunEvent["type"]]: (
    event: Extract<RunEvent, { type: Type }>,
  ) => string;
};

/** One line for each kind of event, as people read the ledger. */
const describers: Describers = {
  "step.started": (event) => `${event.agent} started`,
  "step.finished": (event) => {
    const findings = event.findings.length
      ? ` (${event.findings.join(", ")})`
      : "";
    const revision = event.revision
      ? ` [revision ${event.revision.slice(7, 19)}]`
      : "";
    return `${event.agent} finished: ${event.verdict ?? "no receipt"}${findings}${revision}`;
  },
  action: (event) =>
    `${event.agent} ${event.tool} ${event.operation}: ${event.outcome}`,
  "action.result": (event) =>
    `${event.agent} call ${event.key} ${event.execution}`,
  "run.watched": (event) =>
    `${event.agent} ${event.tool} ${event.operation}${event.call ? ` [${event.call}]` : ""}: would be denied (${event.reason}${event.rule ? ` ${event.rule}` : ""}), went ahead because the hook only watches`,
  "run.unreachable": (event) =>
    `${event.agent} ${event.tool} ${event.operation}: went ahead while the control plane couldn't answer${event.entries.length ? ` (past ${event.entries.join(", ")})` : ""}`,
  "run.waited": (event) =>
    `${event.agent} waited ${Math.round(event.waited_ms / 100) / 10} s for run limit ${event.limits.join(", ")}: ${event.outcome}`,
  "run.stopped": (event) =>
    `run stopped by ${event.guard ? `guard ${event.guard}` : "a person"}: ${event.reason}`,
  "run.resumed": (event) =>
    event.by === "person"
      ? "run resumed by a person"
      : "run stop handed to the control plane, which holds it now",
  "run.key": (event) =>
    event.ignored
      ? `key ${event.name} ${event.value} from ${event.source} ignored: the run has another`
      : `key ${event.name} is ${event.value} (from ${event.source})`,
  "run.unkeyed": (event) =>
    `step ${event.step} counts for no ${event.names.join(" or ")}: its folder gave another value, or none but a brief gave the run's`,
  "run.started": (event) =>
    `job ${event.job} started (${event.trigger}, invocation ${event.invocation ?? "unnamed"}, attempt ${event.attempt})${(
      event.inputs ?? []
    )
      .map(
        (input) =>
          `; read ${input.count} step${input.count === 1 ? "" : "s"} from query ${input.query} (input ${input.name}, ${input.source}${input.steps.length ? `: ${input.steps.map((step) => `${step.run}#${step.step}`).join(", ")}` : ""})`,
      )
      .join("")}`,
  "run.finished": (event) =>
    `job ${event.job} ${event.outcome.replace("_", " ")} (invocation ${event.invocation ?? "unnamed"}, attempt ${event.attempt}${event.exit_code === null ? "" : `, exit ${event.exit_code}`})`,
  "run.session": (event) =>
    `session ${event.session} joined the job's attempt ${event.attempt}`,
  "run.limited": (event) =>
    `a call${event.session ? ` of session ${event.session}` : ""} was refused by run limit ${event.limit}, so its attempt ends refused`,
  "connection.call": (event) => {
    const { connection, operation, execution, input, result } = event.call;
    const checks = [
      input ? `input ${input.state}` : null,
      result ? `result ${result.state}` : null,
    ].filter(Boolean);
    return `${event.agent} ${connection} ${operation} through its connector: ${execution}${checks.length ? ` (${checks.join(", ")})` : ""}`;
  },
  "budget.reserved": (event) =>
    `${event.agent} ${event.tool} ${event.operation}: budget ${event.budget} reserved ${event.amount} ${event.unit}`,
  "budget.settled": (event) =>
    `budget reservation ${event.key} ${event.state} (by ${event.by}${event.note ? `: ${event.note}` : ""})`,
  "budget.measured": (event) =>
    `${event.agent} ${event.tool} ${event.operation}: measured ${event.path} ${event.amount ?? "unknown"}`,
};

const describe = (event: RunEvent) =>
  (describers[event.type] as (event: RunEvent) => string)(event);

/** One line per step and per held action; allowed actions are only counted. */
function show(run: string, events: RunEvent[], out: Out) {
  out.log(`Run ${run}`);
  let allowed = 0;
  const flush = () => {
    if (allowed) out.log(`                   ${allowed} allowed actions`);
    allowed = 0;
  };
  for (const event of events) {
    if (event.type === "action" && event.outcome === "allow") {
      allowed += 1;
      continue;
    }
    flush();
    out.log(`  ${time(event.at)}  ${describe(event)}`);
  }
  flush();
}

type Tally = { steps: number; verdicts: Map<string, number>; held: number };

/** Per agent: steps, verdicts, and how many of its actions were held. */
function report(runs: { run: string; events: RunEvent[] }[], out: Out) {
  const agents = new Map<string, Tally>();
  const of = (agent: string) => {
    const tally = agents.get(agent) ?? {
      steps: 0,
      verdicts: new Map(),
      held: 0,
    };
    agents.set(agent, tally);
    return tally;
  };
  for (const { events } of runs)
    for (const event of events) {
      if (!isAgentEvent(event)) continue;
      const tally = of(event.agent);
      if (event.type === "step.finished") {
        tally.steps += 1;
        const verdict = event.verdict ?? "no receipt";
        tally.verdicts.set(verdict, (tally.verdicts.get(verdict) ?? 0) + 1);
      }
      if (event.type === "action" && event.outcome !== "allow") tally.held += 1;
    }
  out.log(`${runs.length} runs`);
  for (const [agent, { steps, verdicts, held }] of [...agents].sort(
    ([a], [b]) => a.localeCompare(b),
  )) {
    const said = [...verdicts].map(([verdict, count]) => `${verdict} ${count}`);
    out.log(
      `  ${agent}: ${steps} steps${said.length ? ` (${said.join(", ")})` : ""}, ${held} actions held`,
    );
  }
}

export function checkRunsArgs([what = "list", run, ...rest]: string[]) {
  if (
    rest.length > 0 ||
    !["list", "show", "report"].includes(what) ||
    (what === "show" ? !run : run !== undefined)
  )
    throw new Error("Usage: nodrail-policy runs [list | show <run> | report]");
  return { what, run };
}

export function runsCommand(
  args: string[],
  io: Out,
  env: Environment = process.env,
) {
  // Agents choose file, branch and step names: none reaches a terminal raw.
  const out: Out = {
    log: (text) => io.log(visible(text)),
    error: (text) => io.error(visible(text)),
  };
  const { what, run } = checkRunsArgs(args);
  const directory = ledgerDirectory(process.cwd(), env);
  if (what === "show" && run) {
    const events = readWholeRun(directory, run);
    if (!events.length) {
      out.error(`No run called "${run}" in ${directory}.`);
      return 1;
    }
    show(run, events, out);
    return 0;
  }
  const runs = readRuns(directory, (file, why) =>
    out.error(`Skipped ${file}: ${why}`),
  );
  if (what === "report") return (report(runs, out), 0);
  if (!runs.length) out.log(`No runs recorded in ${directory}.`);
  for (const { run: key, events } of runs) {
    const steps = events.filter(
      (event) => event.type === "step.finished",
    ).length;
    const last = events.at(-1)?.at;
    const keys = Object.entries(pinnedKeys(events))
      .map(([name, value]) => `${name} ${value}, `)
      .join("");
    const job = jobState(events);
    const ran = job ? `job ${job.job} ${job.outcome.replace("_", " ")}, ` : "";
    out.log(
      `${key}  ${ran}${keys}${steps} steps, ${events.length} events${last ? `, last ${time(last)}` : ""}`,
    );
  }
  return 0;
}
