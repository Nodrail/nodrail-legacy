// `nodrail job run <name>`: runs a declared job, as a person or CI starts
// it (an agent never may: the setup guard refuses nodrail to every agent).
// Only from the locked setup. It fills the brief from the event, names the
// run and gives the job's keys their values, so the keys' run limits apply;
// then, for a `local` job and in a `github-actions` job's workflow, starts
// the host headless where it enforces the locked policy, or, for a
// `command` job, hands the brief to the team's own launcher. It ends what
// it started at the timeout, retries as declared, and records each
// attempt's start and outcome in the run's ledger.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  keysOf,
  type KeyDeclarations,
  type PolicyDocument,
} from "@nodrail/sdk";
import {
  attemptGuard,
  latestStop,
  ledgerDirectory,
  pinKey,
  readRun,
  record,
  releaseAttempt,
  sameAttempt,
  startRefusal,
  withRunLock,
  type Environment,
} from "@nodrail/sdk/ledger";
import {
  JOB_MARKER,
  JOB_TOKEN,
  JOB_NAME,
  type InputProvenance,
  type JobOutcome,
  type JobRun,
  type JobTriggerKind,
  type SetupJob,
} from "@nodrail/sdk/yaml";
import type { Command } from "../context.ts";
import { CliError, ExitStatus, UsageError } from "../io.ts";
import { launch } from "../jobs/launch.ts";
import { readJobInputs } from "../jobs/inputs.ts";
import {
  lockedJob,
  notStarted,
  OUTCOME_EXIT,
  prepare,
  type Prepared,
} from "../jobs/locked.ts";
import {
  jobReport,
  jobReporter,
  REPORT_USAGE,
  workflowOutputs,
  type JobReporter,
  type LifecycleEvent,
} from "../jobs/report.ts";
import {
  JOB_INFO,
  jobInfo,
  outcomeOf,
  starter,
  whyOf,
  withoutToken,
} from "../jobs/runner.ts";
import { hostNotEnforced } from "../setup/enforced.ts";

export { OUTCOME_EXIT } from "../jobs/locked.ts";

export const JOB_USAGE = `Usage: nodrail job run <name> [--event <file.json>] [--github-event <name>] [--dry-run]
       ${REPORT_USAGE.replace("Usage: ", "")}`;

/** A started attempt's deadline: its timeout, the kill's grace and drain, and room. */
const DEADLINE_MARGIN_MS = 60_000;

/** How long a minute of `timeout_minutes` is: tests shorten it, nothing else. */
export const jobClock = { minuteMs: 60_000 };

export function checkJobArgs({ args }: { args: string[] }) {
  if (args[0] === "report") return;
  const [action, name, ...rest] = args;
  if (action !== "run" || name === undefined || rest.length > 0)
    throw new UsageError(JOB_USAGE);
  if (!JOB_NAME.test(name))
    throw new UsageError(`${JSON.stringify(name)} isn't a job's name.`);
}

type Here = { cwd: string; env: Environment; run: string };

/** One line in the run's ledger, under its lock. */
function note(here: Here, event: Parameters<typeof record>[2]) {
  const directory = ledgerDirectory(here.cwd, here.env);
  withRunLock(directory, here.run, () => record(directory, here.run, event));
}

/**
 * The job's key values pinned in its run before its host starts, from the
 * `env:` source each key reads first: the run shows them even when the
 * host makes no call, and the hook finds them already pinned.
 */
function pinJobKeys(here: Here, prepared: JobRun, keys: KeyDeclarations) {
  const directory = ledgerDirectory(here.cwd, here.env);
  withRunLock(directory, here.run, () => {
    let events = readRun(directory, here.run);
    for (const [name, value] of Object.entries(prepared.keys)) {
      const entry = pinKey(
        events,
        name,
        { value, source: prepared.sources[name]! },
        new Date().toISOString(),
      );
      if (!entry) continue;
      record(directory, here.run, entry);
      events = [...events, entry];
    }
  });
}

/** Whether the hook refused a call of this attempt for a full run limit. */
function limitedIn(here: Here, of: { invocation: string; attempt: number }) {
  return readRun(ledgerDirectory(here.cwd, here.env), here.run).some(
    (event) => event.type === "run.limited" && sameAttempt(event, of),
  );
}

/** What to say of a run's end. */
function ending(name: string, run: string, outcome: JobOutcome, why: string) {
  const said = outcome.replace("_", " ");
  return `Job ${name} ${said} (run ${run})${why ? `: ${why}` : "."}`;
}

/**
 * Why the job can't start here, or null: a missing secret, or a host that
 * doesn't enforce the policy here. A `command` job's host runs on the
 * launcher's side, which nodrail can't check from here.
 */
async function blocker(command: Command, job: SetupJob) {
  const { io } = command;
  const missing = (job.secrets ?? []).filter((secret) => !io.env[secret]);
  if (missing.length)
    return `it needs ${missing.join(", ")}, which ${missing.length > 1 ? "aren't" : "isn't"} set here.`;
  if (job.runs_on === "command") return null;
  return hostNotEnforced(command, io.cwd, job.host);
}

/** What `--dry-run` shows: the run, its command line and env, and the brief. */
function dryRun(
  command: Command,
  job: SetupJob,
  prepared: Prepared & {
    inputs: InputProvenance[];
    launched: ReturnType<typeof starter>;
  },
  env: Record<string, string>,
) {
  const { inputs, launched } = prepared;
  const line = [launched.command, ...launched.args];
  const what = job.runs_on === "command" ? "its command" : `${job.host}`;
  command.print(
    {
      job: job.name,
      run: prepared.run,
      trigger: prepared.trigger,
      runs_on: job.runs_on,
      host: job.host,
      command: line,
      env,
      secrets: job.secrets ?? [],
      inputs,
      brief: prepared.brief,
    },
    () =>
      [
        `Job ${job.name} would run ${what} as run ${prepared.run}, the brief on stdin:`,
        `  ${line.join(" ")}`,
        ...Object.entries(env).map(([name, value]) => `  ${name}=${value}`),
        ...(job.secrets?.length
          ? [`  secrets passed by name: ${job.secrets.join(", ")}`]
          : []),
        ...inputs.map(
          (input) =>
            `  input ${input.name}: ${input.count} step${input.count === 1 ? "" : "s"} from query ${input.query} (${input.source})`,
        ),
        "",
        prepared.brief,
      ].join("\n"),
  );
}

/**
 * One invocation's lifecycle lines, and its result. Each goes to this
 * machine's ledger, and, in a project connected with `decide: cloud`, to
 * the control plane (`reporter`, jobs/report.ts).
 */
function lifecycle(
  here: Here,
  job: SetupJob,
  attempted: { trigger: JobTriggerKind; inputs: InputProvenance[] },
  reporter: JobReporter | null,
) {
  const { trigger, inputs } = attempted;
  const invocation = randomUUID().slice(0, 8);
  // Its session carries it; the run holds only its digest. A launcher's
  // run records none: the token proves a session only to a hook that
  // reads this ledger, and a launcher's host may be anywhere, so it isn't
  // passed on, and no session is the job's (see jobs.md).
  const token = randomBytes(32).toString("hex");
  const digest = createHash("sha256").update(token, "utf8").digest("hex");
  const handsOff = job.runs_on === "command";
  const at = () => new Date().toISOString();
  const noted = (event: LifecycleEvent) => {
    note(here, event);
    reporter?.report(event);
  };
  return {
    invocation,
    token: handsOff ? null : token,
    started: (attempt: number, timeoutMs: number, guarded: string | null) =>
      noted({
        type: "run.started",
        at: at(),
        job: job.name,
        trigger,
        invocation,
        attempt,
        ...(handsOff ? {} : { token: digest }),
        // Past this, nothing runs it: the runner was killed if it didn't end it.
        deadline: new Date(
          Date.now() + timeoutMs + DEADLINE_MARGIN_MS,
        ).toISOString(),
        // What its inputs read: ids and counts, never a value.
        ...(inputs.length ? { inputs } : {}),
        // The setup files its session may change, for the hook to read
        // here, where agents can't write. A launcher's run has no session.
        ...(job.changes && !handsOff ? { changes: [...job.changes] } : {}),
        // And the protected files as it starts, which they must still match.
        ...(job.changes && !handsOff && guarded ? { guarded } : {}),
      }),
    finished: (
      attempt: number,
      outcome: JobOutcome,
      exitCode: number | null,
      why: string,
    ) => {
      noted({
        type: "run.finished",
        at: at(),
        job: job.name,
        invocation,
        attempt,
        outcome,
        exit_code: exitCode,
      });
      return { outcome, attempts: attempt, exit_code: exitCode, why };
    },
  };
}

type Result = ReturnType<ReturnType<typeof lifecycle>["finished"]>;

/** The host's environment: this one's, without what it never gets, and the run's. */
const hostEnv = (
  here: Environment,
  job: SetupJob,
  set: Record<string, string | undefined>,
) => ({ ...withoutToken(here, process.platform, job), ...set });

/** The job's inputs, read before its brief; one that can't be read starts nothing. */
async function inputsOf(
  command: Command,
  job: SetupJob,
  locked: Parameters<typeof readJobInputs>[2],
) {
  try {
    return await readJobInputs(command, job, locked);
  } catch (error) {
    if (error instanceof CliError) throw notStarted(job.name, error.message);
    throw error;
  }
}

async function runJob(command: Command, name: string) {
  const { io, values } = command;
  let locked;
  try {
    locked = lockedJob(command, name);
  } catch (error) {
    if (error instanceof CliError) throw notStarted(name, error.message);
    throw error;
  }
  const { job, setup, document } = locked;
  const keys = keysOf(document);
  const inputs = await inputsOf(command, job, locked);
  const prepared = prepare(command, job, keys, inputs?.scope);
  const provenance = inputs?.provenance ?? [];
  const launched = starter(command, job, locked);
  const env = {
    ...prepared.env,
    NODRAIL_RUN: prepared.run,
    [JOB_MARKER]: job.name,
  };
  const handsOff = job.runs_on === "command";
  if (values["dry-run"])
    return dryRun(
      command,
      job,
      { ...prepared, inputs: provenance, launched },
      handsOff
        ? { ...env, [JOB_INFO]: jobInfo(job, prepared, "<per invocation>") }
        : { ...env, [JOB_TOKEN]: "<random, per invocation>" },
    );
  const here: Here = { cwd: io.cwd, env: io.env, run: prepared.run };
  const reporter = await jobReporter(command, setup, {
    job,
    run: prepared.run,
    trigger: prepared.trigger,
    document,
  });
  const runs = lifecycle(
    here,
    job,
    { trigger: prepared.trigger, inputs: provenance },
    reporter,
  );
  const passed = runs.token
    ? { [JOB_TOKEN]: runs.token }
    : { [JOB_INFO]: jobInfo(job, prepared, runs.invocation) };
  const blocked = await blocker(command, job);
  const result: Result = blocked
    ? runs.finished(1, "not_started", null, blocked)
    : (pinJobKeys(here, prepared, keys),
      await attempts(command, job, {
        here,
        runs,
        document,
        prepared,
        connected: setup.connect?.decide === "cloud",
        launch: {
          ...launched,
          cwd: io.cwd,
          // A token the session's environment carries from elsewhere
          // isn't this run's: only the one set here is passed on.
          env: hostEnv(io.env, job, { ...env, ...passed }),
          stdin: prepared.brief,
          timeoutMs: job.timeout_minutes * jobClock.minuteMs,
          // Machine output keeps stdout to itself: the host's goes to stderr.
          out: (text) => (values.json ? io.writeErr(text) : io.write(text)),
          err: (text) => io.writeErr(text),
        },
      }));
  // What is being sent goes before the command ends; it never changes it.
  await reporter?.settled();
  workflowOutputs(io, job, result);
  if (values.json)
    io.out(
      JSON.stringify({ job: name, run: prepared.run, ...result }, null, 2),
    );
  if (result.outcome === "succeeded")
    return command.say(ending(name, prepared.run, "succeeded", ""));
  throw new ExitStatus(
    ending(name, prepared.run, result.outcome, result.why),
    OUTCOME_EXIT[result.outcome],
  );
}

/**
 * A job that changes setup files: the protected files as its attempt
 * starts, which they must still match when its host exits (job-guard.ts).
 * With no digest (the list can't be read, or is too long to compare), its
 * session lifts nothing, and the person is told why.
 */
function setupWatch(command: Command, job: SetupJob, here: Here) {
  const changes = job.runs_on === "command" ? undefined : job.changes;
  if (!changes) return { guarded: null, changed: () => false };
  const { guarded, why } = attemptGuard(here.cwd, changes, here.env);
  if (why)
    command.say(
      `Job ${job.name} may change none of ${changes.join(", ")} this attempt: ${why}.`,
    );
  return {
    guarded,
    changed: () =>
      guarded !== null &&
      attemptGuard(here.cwd, changes, here.env).guarded !== guarded,
  };
}

/** Why an attempt whose protected files changed ends failed. */
const TAMPERED =
  "a protected file changed while it ran, or a file it may change is no longer a plain file, so nothing it did can be trusted (see jobs.md#changing-a-skill-changes)";

/** Each attempt, until one ends in an outcome the job doesn't retry. */
async function attempts(
  command: Command,
  job: SetupJob,
  input: {
    here: Here;
    runs: ReturnType<typeof lifecycle>;
    document: PolicyDocument;
    prepared: Prepared;
    connected: boolean;
    launch: Omit<Parameters<typeof launch>[0], "command" | "args"> &
      ReturnType<typeof starter>;
  },
): Promise<Result> {
  const { here, runs } = input;
  const ledger = ledgerDirectory(here.cwd, here.env);
  const last = 1 + (job.retry?.max ?? 0);
  for (let attempt = 1; ; attempt += 1) {
    const stop = latestStop(readRun(ledger, here.run));
    if (stop)
      return runs.finished(
        attempt,
        "stopped",
        null,
        `the run is stopped (${stop.by}): ${stop.reason}. \`nodrail resume ${here.run}\` resumes it`,
      );
    // Connected, the control plane counts the limits; the hook asks it.
    const full = input.connected
      ? null
      : startRefusal(
          input.document,
          { run: here.run, keys: input.prepared.keys },
          { ...here, now: new Date() },
        );
    if (full) return runs.finished(attempt, "refused", null, full);
    const watch = setupWatch(command, job, here);
    runs.started(attempt, input.launch.timeoutMs, watch.guarded);
    const ended = await launch(input.launch);
    const tampered = watch.changed();
    // It wasn't stopped as it started: a stop now came while it ran.
    const outcome = outcomeOf(ended, {
      stopped: latestStop(readRun(ledger, here.run)) !== null,
      limited: limitedIn(here, { invocation: runs.invocation, attempt }),
      launcher: job.runs_on === "command",
      tampered,
    });
    const why = tampered ? TAMPERED : whyOf(ended, outcome, job);
    const result = runs.finished(attempt, outcome, ended.exitCode, why);
    // A changed setup is never tried again: a retry would start from it.
    const again =
      !tampered &&
      attempt < last &&
      (job.retry?.on as readonly string[] | undefined)?.includes(outcome);
    if (!again) return result;
    // The ended attempt's sessions hold no place the retry needs.
    releaseAttempt(
      here.run,
      { invocation: runs.invocation, attempt },
      { ...here, now: new Date() },
    );
    command.say(
      `Job ${job.name} ${outcome.replace("_", " ")} (attempt ${attempt} of ${last}): ${why}. Trying again.`,
    );
  }
}

export async function jobCommand(command: Command) {
  checkJobArgs(command);
  if (command.args[0] === "report") return jobReport(command);
  await runJob(command, command.args[1]!);
}
