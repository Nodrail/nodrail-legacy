import { reviewable } from "@nodrail/sdk/ledger";
import { parseArgs } from "node:util";
import { hasLegacySetup, LEGACY_HINT } from "./setup/legacy.ts";
import {
  login,
  logout,
  noArgs,
  requireArg,
  showWhoami,
} from "./commands/auth.ts";
import { activity, insights, parseInsightDays, run } from "./commands/read.ts";
import { legacyConnect, parseLegacyConnectArgs } from "./commands/connect.ts";
import { runsEntry } from "./commands/query.ts";
import {
  checkConnectArgs,
  connectProject,
} from "./commands/connect-project.ts";
import { connection, parseConnectionArgs } from "./commands/connection.ts";
import { connector, parseConnectorArgs } from "./commands/connector.ts";
import { budgets, checkBudgetArgs } from "./commands/budgets.ts";
import { checkEvidenceArgs, evidence } from "./commands/evidence.ts";
import { checkOutcomeArgs, outcome } from "./commands/outcome.ts";
import { contracts } from "./commands/contracts.ts";
import { example } from "./commands/example.ts";
import { checkPolicyCommand, policy } from "./commands/policy.ts";
import { add, parseAddArgs } from "./commands/project.ts";
import { parseRulesArgs, rules } from "./commands/rules.ts";
import { apply, plan, usageFlag } from "./commands/setup.ts";
import { destroy } from "./commands/destroy.ts";
import { checkImportArgs, importSetup } from "./commands/import.ts";
import { checkEjectArgs, eject } from "./commands/eject.ts";
import { status } from "./commands/status.ts";
import { observe } from "./commands/observe.ts";
import { otelHeaders } from "./commands/otel-headers.ts";
import { plugin } from "./commands/plugin.ts";
import { workspace } from "./commands/workspace.ts";
import { stop } from "./commands/stop.ts";
import { resume } from "./commands/resume.ts";
import { leasesEntry } from "./commands/leases.ts";
import { checkJobArgs, jobCommand } from "./commands/job.ts";
import { commandFor, type Command, type Values } from "./context.ts";
import { checkMcpCommand } from "./mcp/flags.ts";
import { describeFailure, exitCodeOf, UsageError, type Io } from "./io.ts";

import { VERSION } from "./version.ts";
import { commandHelp, HELP } from "./help.ts";
import { options } from "./options.ts";

export { VERSION };

const global = ["json", "environment", "workspace", "url", "help", "version"];
const listing = ["q", "agent", "outcome", "range", "limit", "cursor"];

type Input = { args: string[]; values: Values };
type Entry = {
  run(command: Command): Promise<void>;
  options: string[];
  validate(input: Input): unknown;
};

const forwarded = new Map<
  string,
  {
    run(args: string[], io: Io): number | Promise<number>;
    validate(args: string[]): unknown;
  }
>([
  ["policy", { run: policy, validate: checkPolicyCommand }],
  ["connection", { run: connection, validate: parseConnectionArgs }],
  [
    "connector",
    {
      run: (args, io) => connector(args, io, VERSION),
      validate: parseConnectorArgs,
    },
  ],
  ["evidence", { run: evidence, validate: checkEvidenceArgs }],
  ["budgets", { run: budgets, validate: checkBudgetArgs }],
  ["outcome", { run: outcome, validate: checkOutcomeArgs }],
]);

function arity(min: number, max: number, usage: string) {
  return ({ args }: Input) => {
    if (args.length < min || args.length > max)
      throw new UsageError(`Usage: nodrail ${usage}`);
  };
}

const projectFolder = (verb: string) =>
  arity(
    0,
    1,
    `${verb} [<project folder>] [--runtime claude-code|codex|copilot]`,
  );

const confirmable = (verb: string) => (input: Input) => {
  projectFolder(verb)(input);
  if (input.values.json && !input.values.yes)
    throw new UsageError(
      `\`nodrail ${verb} --json\` needs --yes: it can't ask.`,
    );
};

function subcommand(
  usage: string,
  sizes: Record<string, number | readonly [number, number]>,
) {
  return ({ args: [name, ...args], values }: Input) => {
    if (!name || !Object.hasOwn(sizes, name))
      throw new UsageError(`Usage: nodrail ${usage}`);
    const size = sizes[name]!;
    const [min, max] = typeof size === "number" ? [size, size] : size;
    arity(min, max, usage)({ args, values });
  };
}

const commands: Record<string, Entry> = {
  login: { run: login, options: ["token-stdin"], validate: noArgs },
  logout: { run: logout, options: [], validate: noArgs },
  whoami: { run: showWhoami, options: [], validate: noArgs },
  activity: {
    run: activity,
    options: [...listing, "kind", "run"],
    validate: noArgs,
  },
  runs: runsEntry([...listing, "key", "job", "job-outcome"]),
  run: {
    run,
    options: [],
    validate: (input) => requireArg(input, "the run's ID"),
  },
  insights: {
    run: insights,
    options: ["days"],
    validate(input) {
      noArgs(input);
      parseInsightDays(input.values);
    },
  },
  rules: {
    run: rules,
    options: ["yes"],
    validate: ({ args }) => parseRulesArgs(args),
  },
  add: { run: add, options: [], validate: ({ args }) => parseAddArgs(args) },
  connect: {
    run: connectProject,
    options: ["runtime", "details", "local", "watch"],
    validate: checkConnectArgs,
  },
  plan: {
    run: plan,
    options: [
      "runtime",
      "require-active",
      "replace-live",
      "details",
      "usage-telemetry",
      "no-usage-telemetry",
      "strict",
    ],
    validate: (input) => {
      projectFolder("plan")(input);
      usageFlag(input.values);
    },
  },
  eject: {
    run: eject,
    options: ["all", "force"],
    validate: ({ args, values }) => checkEjectArgs(args, values),
  },
  import: {
    run: importSetup,
    options: [
      "yes",
      "agents",
      "skills",
      "mcp",
      "plugin",
      "into",
      "user",
      "prefer",
      "dry-run",
      "force",
      "strict",
      "copy",
      "follow-links",
      "allow-skill",
      "watch",
    ],
    validate: ({ values }) => checkImportArgs(values),
  },
  example: {
    run: example,
    options: [],
    validate: arity(0, 2, "example [<name> [<folder>]]"),
  },
  contracts: {
    run: contracts,
    options: ["cases"],
    validate: subcommand(
      "contracts render <agent> | validate <target> <file> | explain <binding|gate> | test --cases <file>",
      {
        render: 1,
        validate: 2,
        explain: 1,
        test: 0,
      },
    ),
  },
  apply: {
    run: apply,
    options: [
      "yes",
      "runtime",
      "replace-live",
      "details",
      "usage-telemetry",
      "no-usage-telemetry",
      "strict",
    ],
    validate: (input) => {
      confirmable("apply")(input);
      usageFlag(input.values);
    },
  },
  destroy: {
    run: destroy,
    options: ["yes", "runtime"],
    validate: confirmable("destroy"),
  },
  status: {
    run: status,
    options: ["runtime"],
    validate: projectFolder("status"),
  },
  observe: {
    run: observe,
    options: ["detach", "names"],
    validate: arity(1, 1, "observe <project folder> [--names] [--detach]"),
  },
  plugin: {
    run: plugin,
    options: ["yes", "check"],
    validate: subcommand("plugin fetch [<name>] [--check] [--yes]", {
      fetch: [0, 1],
    }),
  },
  workspace: {
    run: workspace,
    options: ["yes"],
    validate: subcommand("workspace publish [folder] | show [folder]", {
      publish: [0, 1],
      show: [0, 1],
    }),
  },
  "otel-headers": {
    run: otelHeaders,
    options: [],
    validate: arity(0, 1, "otel-headers [<project folder>]"),
  },
  stop: {
    run: stop,
    options: ["reason", "run"],
    validate: arity(0, 1, "stop [<run>] --reason <text>"),
  },
  resume: {
    run: resume,
    options: ["run"],
    validate: arity(0, 1, "resume [<run>]"),
  },
  leases: leasesEntry,
  job: {
    run: jobCommand,
    options: ["event", "github-event", "dry-run"],
    validate: checkJobArgs,
  },
};

export { HELP };

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      options,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

function checkOptions(name: string, entry: Entry, values: object) {
  const allowed = new Set([...global, ...entry.options]);
  for (const key of Object.keys(values))
    if (!allowed.has(key))
      throw new UsageError(`\`nodrail ${name}\` doesn't take --${key}.`);
}

function parseCommand(argv: string[]) {
  const {
    values,
    positionals: [name, ...args],
  } = parse(argv);
  const entry =
    name && Object.hasOwn(commands, name) ? commands[name] : undefined;
  if (name && !entry) throw new UsageError(`Unknown command "${name}".`);
  if (name && entry) {
    checkOptions(name, entry, values);
    if (!values.help && !values.version) entry.validate({ args, values });
  }
  return { entry, name, values, args };
}

/** Check documented commands without starting a process or contacting a server. */
export function checkDocumentedCommand(argv: string[]) {
  if (argv[0] === "connect" && argv[1] === "hook") {
    parseLegacyConnectArgs(argv.slice(1));
    return;
  }
  // bin.ts routes `nodrail mcp` to the MCP server before main.
  if (argv[0] === "mcp") return checkMcpCommand(argv.slice(1));
  const delegate = forwarded.get(argv[0] ?? "");
  if (delegate) {
    delegate.validate(argv.slice(1));
    return;
  }
  const { entry, values } = parseCommand(argv);
  if (!entry && !values.help && !values.version)
    throw new UsageError("Missing a nodrail command.");
}

/**
 * The exit code of a line answered without running a command: the
 * version, the help, one command's help, or every command for none.
 * Null when the command should run.
 */
function withoutRunning(
  { entry, name, values }: ReturnType<typeof parseCommand>,
  io: Io,
): number | null {
  if (values.version) {
    io.out(VERSION);
    return 0;
  }
  if (values.help && entry && name) {
    io.out(commandHelp(name, entry.options));
    return 0;
  }
  if (entry && !values.help) return null;
  io.out(HELP);
  if (!entry && hasLegacySetup(io.cwd, io.home, io.env)) io.out(LEGACY_HINT);
  return entry || values.help ? 0 : 2;
}

/** Runs one command line and answers its exit code: 0, 1 error, 2 usage. */
export async function main(argv: string[], io: Io): Promise<number> {
  try {
    if (argv[0] === "connect" && argv[1] === "hook")
      return await legacyConnect(argv.slice(1), io);
    // These commands parse their own flags and may own stdin and stdout.
    const delegate = forwarded.get(argv[0] ?? "");
    if (delegate) return await delegate.run(argv.slice(1), io);
    const parsed = parseCommand(argv);
    const { entry, name, values, args } = parsed;
    const answered = withoutRunning(parsed, io);
    if (answered !== null || !entry) return answered ?? 2;
    await entry.run(await commandFor(io, values as Values, args, name));
    return 0;
  } catch (error) {
    const failure = describeFailure(error);
    io.err(reviewable(`nodrail: ${failure}`));

    if (error instanceof UsageError) io.err("Run `nodrail --help` for usage.");
    return exitCodeOf(error);
  }
}
