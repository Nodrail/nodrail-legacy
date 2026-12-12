import { reviewableLine } from "./terminal-text.ts";
import { issueText, unknownKeyFix, type SchemaIssue } from "./issue-text.ts";
import { z } from "zod";
import { agentConnectionsField, connectionsField } from "./connections.ts";
import { agentPluginsField, pluginsField } from "./plugins.ts";
import { connectField } from "./connect-schema.ts";
import { telemetryField } from "./telemetry-schema.ts";
import { queriesField } from "./step-query.ts";
import { JOB_NAME, placeholders, type JobTriggerKind } from "./job-brief.ts";
import { KEY_NAME, MAX_KEYS } from "./keys.ts";
import { briefIssues, jobInputs } from "./job-inputs.ts";
import { githubTrigger, outsiderProblems } from "./job-triggers.ts";
import { jobChanges } from "./job-changes.ts";

/** A project's composition: what it imports, in order, and with what. */
export const PROJECT_KIND = "nodrail.project/v1";
/** A packaged module's composition, inside a catalog. */
export const MODULE_KIND = "nodrail.module/v1";

/** `owner/name`, as GitHub spells it. Never a pattern or a path. */
const repository = z
  .string()
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/,
    "Expected an exact repository, like acme/widgets",
  );

/** The types a binding can have, each with the check its values pass. */
export const parameterTypes = { repository } as const;
export type ParameterType = keyof typeof parameterTypes;

/**
 * A valid value of each type that names nothing real. It fills a missing
 * value only to check that the rest of a project compiles around it.
 */
export const standIns: Record<ParameterType, string> = {
  repository: "configuration-required/repository",
};

const bindingValue = z.string().max(200);

const importEntry = z.union([
  z.string().min(1).max(300),
  z
    .object({
      ref: z.string().min(1).max(300),
      with: z.record(z.string(), bindingValue).optional(),
    })
    .strict(),
]);

/** The hosts `nodrail plan` and `nodrail apply` can set up. */
export const RUNTIMES = ["claude-code", "codex", "copilot"] as const;
export type Runtime = (typeof RUNTIMES)[number];

/**
 * A resource's name: the agent name hosts and runs use, already in the form
 * `agentName` gives, so a rule, a gate and the host all spell it one way.
 */
export const resourceName = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,62}$/,
    "Lowercase letters, digits, - and _, starting with a letter or digit",
  );

/** What the check runner observes of one run; the team's contract decides what counts. */
export const CHECK_OBSERVATION = [
  "exit_code",
  "started_at",
  "finished_at",
  "definition",
] as const;

const argv = z.array(z.string().min(1).max(2048)).min(1).max(64);
const recordedScalar = z.union([z.string().max(200), z.number(), z.boolean()]);

/**
 * A field the check records besides what it observes, derived by the
 * team's mapping: `from` an observed field, its value as text (`"0"`) to
 * the recorded value, and `"*"` for any other. A value with no entry and no
 * `"*"` records nothing.
 */
const recordedField = z.strictObject({
  from: z.enum(["exit_code"]),
  map: z
    .record(z.string().min(1).max(64), recordedScalar)
    .refine((map) => Object.keys(map).length >= 1, "Map at least one value")
    .refine((map) => Object.keys(map).length <= 50, "Map at most 50 values"),
});

export const declaredChecks = z
  .record(
    z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
    z.strictObject({
      command: argv,
      timeout_seconds: z.number().int().min(1).max(900).default(120),
      /**
       * Run in the clean copy before the command, to get what it needs
       * that git doesn't track (dependencies, generated files), such as
       * `[pnpm, install, --frozen-lockfile, --offline]`.
       */
      setup: z
        .strictObject({
          command: argv,
          timeout_seconds: z.number().int().min(1).max(1800).default(300),
        })
        .optional(),
      /**
       * What the result is about: `work`, the commit plus its tracked and
       * untracked, not-ignored changes (the default); `commit`, the commit
       * alone, so the check runs only on a clean tree; `none` (engine level
       * 10), not the code: its evidence is about a key (`subject:
       * key.<name>`), and the check reads this run's value from
       * NODRAIL_KEY_<NAME>, such as an approval service's answer.
       */
      subject: z.enum(["work", "commit", "none"]).default("work"),
      /** Fields derived from the observation, for contracts that ask for them. */
      record: z
        .record(
          z
            .string()
            .regex(/^[a-z][a-z0-9_]{0,62}$/)
            .refine(
              (name) =>
                !(CHECK_OBSERVATION as readonly string[]).includes(name),
              "An observed field is recorded as observed; name the derived field otherwise",
            ),
          recordedField,
        )
        .refine((fields) => Object.keys(fields).length <= 20, {
          message: "Record at most 20 derived fields",
        })
        .optional(),
    }),
  )
  .refine(
    (checks) => Object.keys(checks).length <= 50,
    "Declare at most 50 checks",
  );

/** A file or folder in the project, written from the file that names it. */
export const localRef = z
  .string()
  .max(300)
  .regex(/^\.\.?\/[A-Za-z0-9._/-]*$/, "A path that starts with ./");

const exactVersion = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, "An exact version, such as 2.1.328");

/**
 * The exact versions the workspace was tested with. `plan` compares them
 * with what runs here and calls any other version unverified, not wrong.
 */
export const testedField = z
  .object({
    nodrail: exactVersion.optional(),
    node: exactVersion.optional(),
    "claude-code": exactVersion.optional(),
    codex: exactVersion.optional(),
    copilot: exactVersion.optional(),
  })
  .strict();
export type Tested = z.infer<typeof testedField>;

/**
 * Observation: by default, at each session start, counts only. `names`
 * also records the names of what nodrail doesn't manage, which says what
 * tools a person uses: so it's the project's choice to make.
 */
export const observeField = z
  .object({
    names: z.boolean().optional(),
    sessionStart: z.boolean().optional(),
  })
  .strict();

/** Where a job runs: this machine, a GitHub Actions workflow, or the team's own launcher. */
export const JOB_RUNNERS = ["local", "github-actions", "command"] as const;
/** The hosts a job can start headless. */
export const JOB_HOSTS = ["claude-code", "codex"] as const;
/** What a job's retry may answer. */
export const JOB_RETRIED = ["failed", "timed_out"] as const;
/** Retries a job may ask for, at most. */
export const MAX_JOB_RETRIES = 3;

const unique = <T>(items: readonly T[]) => new Set(items).size === items.length;

/** A template whose placeholders are paths a job can fill. */
const template = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .superRefine((text, context) => {
      const found = placeholders(text);
      if ("problem" in found)
        context.addIssue({ code: "custom", message: found.problem });
    });

/** The GitHub permissions a job's workflow can ask for, beyond reading the code. */
export const JOB_GITHUB_PERMISSIONS = [
  "contents",
  "issues",
  "pull-requests",
] as const;

/** GitHub-hosted runners end a job at this many minutes. */
export const GITHUB_HOSTED_MINUTES = 360;
/** What a job's workflow gives setting the host up, beyond its attempts. */
export const WORKFLOW_SETUP_MINUTES = 15;

/** A job's workflow's `timeout-minutes`: every attempt, and setting up. */
export const workflowMinutes = (job: {
  timeout_minutes: number;
  retry?: { max: number };
}) =>
  job.timeout_minutes * (1 + (job.retry?.max ?? 0)) + WORKFLOW_SETUP_MINUTES;

/** Five cron fields, as GitHub's `schedule` reads them (UTC). */
const cron = z
  .string()
  .max(100)
  .regex(
    /^\s*(?:[0-9*,/A-Za-z-]+\s+){4}[0-9*,/A-Za-z-]+\s*$/,
    "Five cron fields, such as 0 6 * * 1",
  );

/** What starts a job: one of a person (`manual`), a GitHub event, or a schedule. */
const trigger = z
  .strictObject({
    manual: z.strictObject({}).optional(),
    github: githubTrigger.optional(),
    schedule: z.strictObject({ cron }).optional(),
  })
  .refine(
    (each) => Object.keys(each).length === 1,
    "One trigger per entry: manual, github or schedule",
  );
export type JobTrigger = z.infer<typeof trigger>;
/** A trigger's kind, as `job.trigger` and the run's events name it. */
export const triggerKind = (each: JobTrigger) =>
  Object.keys(each)[0] as JobTriggerKind;

/**
 * What's wrong with where a job runs, given what starts it, by field:
 * GitHub runs `github` and `schedule` triggers, so only a workflow's job
 * has them; a launcher is a `command` job's alone; and a workflow's job
 * fits in a GitHub-hosted runner's time, on a host that enforces the
 * policy there without a person.
 */
function runnerIssues(job: {
  on: JobTrigger[];
  runs_on: (typeof JOB_RUNNERS)[number];
  host: (typeof JOB_HOSTS)[number];
  command?: string[];
  github?: object;
  timeout_minutes: number;
  retry?: { max: number };
}): [string, string][] {
  const issues: [string, string][] = [];
  const github = job.runs_on === "github-actions";
  const remote = [
    ...new Set(job.on.map(triggerKind).filter((kind) => kind !== "manual")),
  ];
  if (!github && remote.length)
    issues.push([
      "on",
      `A ${remote.join(" or ")} trigger starts only a runs_on: github-actions job, whose workflow GitHub runs; here only nodrail job run starts it, with - manual: {}`,
    ]);
  if (job.runs_on === "command" && !job.command)
    issues.push([
      "command",
      "A runs_on: command job names its launcher: command: [./launch.sh]",
    ]);
  if (job.runs_on !== "command" && job.command)
    issues.push([
      "command",
      "command is the launcher of a runs_on: command job",
    ]);
  if (!github && job.github)
    issues.push(["github", "github sets up a runs_on: github-actions job"]);
  if (github && job.host === "codex")
    issues.push([
      "host",
      "Codex runs a project's hooks only once a person trusts them, which nobody has on a fresh GitHub Actions runner, so the policy wouldn't hold there: use host: claude-code, or runs_on: command",
    ]);
  if (github && workflowMinutes(job) > GITHUB_HOSTED_MINUTES)
    issues.push([
      "timeout_minutes",
      `Its attempts and ${WORKFLOW_SETUP_MINUTES} minutes of setup come to ${workflowMinutes(job)} minutes; GitHub-hosted runners end a job at ${GITHUB_HOSTED_MINUTES}`,
    ]);
  return issues;
}

/** One job: when it starts, who works, with what brief, where, and within what bounds. */
export const jobSpec = z
  .strictObject({
    on: z.array(trigger).min(1).max(10),
    runs_on: z.enum(JOB_RUNNERS),
    agent: resourceName.optional(),
    team: resourceName.optional(),
    host: z.enum(JOB_HOSTS),
    brief: z.strictObject({
      template: template(20_000),
      /**
       * Values for declared keys, each a template: `issue: "{{
       * event.issue.number }}"` sets key issue, so its run limits apply.
       */
      fields: z
        .record(
          z.string().regex(KEY_NAME, "A declared key's name"),
          template(200),
        )
        .refine(
          (fields) => Object.keys(fields).length <= MAX_KEYS,
          `At most ${MAX_KEYS} fields, one per declared key`,
        )
        .optional(),
      /**
       * Saved queries read before the brief is filled, by the name
       * `{{ inputs.<name> }}` places them with.
       */
      inputs: jobInputs.optional(),
    }),
    /** Environment variables the job needs, by name only, never a value. */
    secrets: z
      .array(
        z
          .string()
          .regex(
            /^[A-Za-z_][A-Za-z0-9_]{0,63}$/,
            "An environment variable's name",
          ),
      )
      .max(20)
      .refine(unique, "Lists a secret twice")
      .optional(),
    /**
     * `runs_on: command`: the team's own launcher, as an argument list
     * (no shell reads it). It gets the brief on stdin.
     */
    command: z
      .array(
        z
          .string()
          .min(1)
          .max(4096)
          // eslint-disable-next-line no-control-regex
          .regex(/^[^\u0000]*$/, "No NUL characters"),
      )
      .min(1)
      .max(64)
      .optional(),
    /**
     * `runs_on: github-actions`: what its workflow's token may write,
     * beyond reading; and `outsiders: true`, that people the repository
     * doesn't trust may start it with an event (see `outsiderProblems`).
     */
    github: z
      .strictObject({
        permissions: z
          .partialRecord(
            z.enum(JOB_GITHUB_PERMISSIONS),
            z.enum(["read", "write"]),
          )
          .optional(),
        outsiders: z.boolean().optional(),
      })
      .optional(),
    /**
     * Setup files the job's session may change, which the hook otherwise
     * keeps from every agent: Skill files, by their project paths. Only in
     * the job's own verified session; the rules still decide each call.
     */
    changes: jobChanges.optional(),
    timeout_minutes: z.number().int().min(1).max(1440).default(60),
    retry: z
      .strictObject({
        max: z.number().int().min(0).max(MAX_JOB_RETRIES),
        on: z
          .array(z.enum(JOB_RETRIED))
          .min(1)
          .refine(unique, "Lists an outcome twice"),
      })
      .optional(),
  })
  .superRefine((job, context) => {
    runnerIssues(job).forEach(([path, message]) =>
      context.addIssue({ code: "custom", path: [path], message }),
    );
    if (job.runs_on === "github-actions" && job.github?.outsiders !== true)
      job.on.forEach((each, index) => {
        for (const message of each.github ? outsiderProblems(each.github) : [])
          context.addIssue({
            code: "custom",
            path: ["on", index, "github"],
            message,
          });
      });
    if (job.changes && job.runs_on === "command")
      context.addIssue({
        code: "custom",
        path: ["changes"],
        message:
          "changes applies in a job's own session, which a runs_on: command job's launcher never has: run it local or on github-actions",
      });
    briefIssues(job.brief).forEach(([path, message]) =>
      context.addIssue({ code: "custom", path: ["brief", ...path], message }),
    );
    if ((job.agent === undefined) === (job.team === undefined))
      context.addIssue({
        code: "custom",
        path: ["agent"],
        message:
          job.agent === undefined
            ? "Name the agent or the team that does the work"
            : "Name an agent or a team, not both",
      });
  });
export type JobSpec = z.infer<typeof jobSpec>;

/** The project's jobs, by name. */
export const jobsField = z
  .record(
    z
      .string()
      .regex(
        JOB_NAME,
        "Lowercase letters, digits and -, starting with a letter or digit",
      ),
    jobSpec,
  )
  .refine((jobs) => Object.keys(jobs).length <= 50, "Declare at most 50 jobs");

/** What nodrail.yaml alone may say: the setup `plan` and `apply` make. */
export const setupFields = {
  /**
   * The project's stable id for reports: the same in every clone and after
   * a rename, different for an unrelated project of the same name. Make one
   * once (`uuidgen`) and commit it; a fork that is its own project gets a
   * new one.
   */
  id: z.uuid().optional(),
  runtime: z.enum(RUNTIMES).optional(),
  /** Hosts one file can set up; `--runtime` picks one when there are two. */
  runtimes: z.array(z.enum(RUNTIMES)).min(1).max(RUNTIMES.length).optional(),
  /** The Team to start; optional when the resources hold one. */
  team: resourceName.optional(),
  /** Resource files, or folders whose .yaml files are all resources. */
  resources: z.union([localRef, z.array(localRef).max(50)]).optional(),
  start: z.boolean().optional(),
  /** MCP servers the host starts, and how the hook reads their calls. */
  connections: connectionsField.optional(),
  /** Which agents may use which connections; without it, every member. */
  agentConnections: agentConnectionsField.optional(),
  /** Plugins in the project each host loads, and their servers' operations. */
  plugins: pluginsField.optional(),
  /** Which agents may use which plugins; without it, every member. */
  agentPlugins: agentPluginsField.optional(),
  /** Where Nodrail sends each decision, over OpenTelemetry. */
  telemetry: telemetryField.optional(),
  /** The exact versions this workspace was tested with (proposed). */
  tested: testedField.optional(),
  /** What `nodrail observe` records, and when it runs (preview). */
  observe: observeField.optional(),
  /** The Nodrail this project is connected to, and who decides. */
  connect: connectField.optional(),
  /**
   * What apply does with a host file `nodrail import` took over as a link:
   * `replace` (the default) puts its own file where the link is, and
   * destroy puts the link back; `write-through` writes through the link to
   * the file it led to at import, and destroy puts that file's content back.
   */
  links: z.enum(["replace", "write-through"]).optional(),
  /**
   * Reads the team saves by name, such as a scorecard: each a step query
   * (filters, `group_by` and measures) that `nodrail runs query <name>`
   * and MCP `query_steps` run, locally or against Cloud.
   */
  queries: queriesField.optional(),
  /**
   * Work that starts on its own: each job says when (`on`), who (an agent
   * or the team), with what brief, where it runs (`runs_on`) and its
   * bounds. `nodrail job run <name>` runs one here.
   */
  jobs: jobsField.optional(),
};

/** nodrail.yaml, or a local manifest it imports. */
export const projectManifest = z
  .object({
    kind: z.literal(PROJECT_KIND),
    imports: z.array(importEntry).max(200).default([]),
    checks: declaredChecks.optional(),
    ...setupFields,
  })
  .strict();
export type ProjectManifest = z.infer<typeof projectManifest>;

const parameter = z
  .object({
    type: z.enum(Object.keys(parameterTypes) as [ParameterType]),
    description: z.string().max(500).optional(),
  })
  .strict();

const fileRef = z.string().regex(/^[A-Za-z0-9._/-]+\.ya?ml$/);
const markdownRef = z.string().regex(/^[A-Za-z0-9._/-]+\.md$/);

/** A catalog module's own manifest, or one nested inside the module. */
export const moduleManifest = z
  .object({
    kind: z.literal(MODULE_KIND),
    name: z.string().max(120).optional(),
    version: z.string().max(40).optional(),
    description: z.string().max(1000).optional(),
    parameters: z.record(z.string(), parameter).optional(),
    imports: z.array(fileRef).max(100).default([]),
    /** Stable role ids the policy names, with what each one does. */
    roles: z.record(z.string(), z.string().max(500)).optional(),
    /** Guidance shipped with the module. Installing it grants nothing. */
    skills: z.array(markdownRef).max(20).optional(),
  })
  .strict();

export type ProjectImport = { ref: string; with?: Record<string, string> };
export type ModuleManifest = z.infer<typeof moduleManifest>;

/** One import entry, written either way, as an object. */
export const importOf = (entry: z.infer<typeof importEntry>): ProjectImport =>
  typeof entry === "string" ? { ref: entry } : entry;

/** Why a binding's value can't be used, or null. */
export function bindingProblem(type: ParameterType, value: string) {
  const checked = parameterTypes[type].safeParse(value);
  return checked.success ? null : (checked.error.issues[0]?.message ?? "");
}

/** The first field a manifest gets wrong, and why. */
export function invalidField(issues: SchemaIssue[]) {
  const issue = issues[0];
  // A key the manifest doesn't know: name it where it is.
  if (issue?.code === "unrecognized_keys" && issue.keys?.length) {
    const named = issue.keys.map((key) =>
      reviewableLine([...issue.path.map(String), key].join(".")),
    );
    return `The manifest's fields are not valid: ${named.join(", ")}: unknown key${named.length > 1 ? "s" : ""}: ${unknownKeyFix(named.length)}`;
  }
  const at = reviewableLine(issue?.path.map(String).join(".") ?? "");
  return issue && at
    ? `The manifest's fields are not valid: ${at}: ${issueText(issue)}`
    : "The manifest's fields are not valid";
}
