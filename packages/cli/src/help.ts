// What `nodrail --help` prints: every command, grouped, with its flags.
export const HELP = `nodrail — your Nodrail workspace from the terminal

Usage: nodrail <command> [options]

Stable: rules (policy …), policy lock, plan, apply, destroy and the Claude Code hook.
Everything else is preview and may change in a minor release; see docs/objects.

  login                  Sign in using your browser; --token-stdin for a personal token
  logout                 Forget the saved token
  whoami                 The person, workspace, role and scopes behind the token
  activity               Events; --q --agent --outcome --kind --range --run
  runs                   Runs; --q --agent --outcome --range --key name=value --job --job-outcome
  runs query [<name>]    Count finished steps by any field or key; --group-by --measure
  runs audit             What enforcement would have denied while the hook watched; --since 24h|7d|30d
  run <id>               One run and its timeline
  insights               Decision and rule numbers; --days 7|30|90
  rules pull [file]      The rules file (to stdout without a file)
  rules push <file>      Preview, show the diff, confirm and publish
  mcp                    Serve these reads to an MCP client over stdio; mcp --help

Project policy (offline, no account; run where nodrail.yaml is)
  add <module | ./file>  Add a catalog module (@nodrail/…) or a rules file
  policy lock            Review the permission changes and record them
  policy export --frozen The locked policy as one rules file, or an error
  import [<path>…]       Bring your agents, skills and MCP servers from Claude Code, Codex
                         and Copilot into nodrail.yaml; shows what it can't carry (preview)
                         --follow-links: also agent files linked from outside the project
                         --plugin <folder>: a Claude Code plugin's agents, skills and MCP servers
                         --watch: audit mode, no server: record what the policy would deny
  eject <agent> | --all  Write out an Agent read \`from\` a host file in full (preview)
  example [name] [dir]   Copy an example project, such as support-desk (preview)
  connect <url>          Connect this project, sign in if needed, then plan; --watch: audit mode
  connect --local        No server: the repository's policy decides; --watch: audit mode
  plan [folder]          What \`nodrail apply\` would set up for the team
  apply [folder]         Set up the team on its host, after showing the plan
  destroy [folder]       Remove generated setup and disconnect this machine
                         Published policy, history, connect: in nodrail.yaml and your
                         personal login stay. Use nodrail logout to end your login.
  status [folder]        Each host as apply set it up, next to what is there now (preview)
  observe <folder>       Record status in ~/.nodrail; the session-start hook runs it (preview)
  otel-headers           The header Claude Code's usage telemetry sends for the project it runs in; its otelHeadersHelper runs it (preview)
  plugin fetch [name]    Copy a plugin from git at its pinned commit; --check compares (preview)
  workspace publish      Make the lock here the revision your team should run (preview)
  workspace show         The team's intended revision next to the lock and each host (preview)
  contracts render <agent>      The receipt section for an agent's file (preview)
  contracts validate <t> <file> Check a sample against a contract, offline (preview)
  contracts explain <b|gate>    What a binding or gate asks for, and what satisfies it (preview)
  contracts test --cases <file> Run contract test cases against the project, offline (preview)

Policies (offline, no account), the same as nodrail-policy
  policy init <pack>     A starter rules file: read-only or repo-work
  policy validate <dir>  Check rule files; also compile, eval, test --cases
  policy check|exec      <dir> -- <program>: allowed? exec also runs it
  policy hook <dir>      Claude Code hook; reads the event from stdin
  policy runs            What the local run ledger recorded
  policy --help          Every policy command and its flags
  connection run <file> <name>  Start a tool connection; hosts run this
  connector <name>       Nodrail's connectors: http-search, files-search, outbox

Evidence and budgets (engine level 5; a person runs these, never an agent)
  evidence run <name> -- <cmd>   Run a check and record what it wrote to $NODRAIL_EVIDENCE_OUT
  evidence submit <name>         From GitHub Actions: send a result to the control plane with the job's OIDC token
  evidence show <name>           Evidence recorded here, and the gates reading it
  budgets status                 Numeric budgets as the local run ledger counts them
  budgets reconcile <key>        Settle an unknown reservation: --consumed|--released --note
  outcome submit                 From GitHub Actions: send merged PRs' outcomes (counts only) with the job's OIDC token

Runs on this machine (a person runs these, never an agent)
  job run <name>                 Run a job nodrail.yaml declares: the host headless here, or its
                                 command; the brief from --event <file.json>; in its GitHub
                                 workflow, --github-event names the event; --dry-run shows it (preview)
  job report started|finished <name>
                                 In a connected job's workflow, its reporting jobs send the
                                 attempt's start and end with their OIDC token (preview)
  stop [run] --reason <text>     Stop a local run: every call in it is denied until it is resumed
  resume [run]                   Resume a stopped local run
  leases list                    List the run limit leases held in this Git clone (--machine: on this machine)
  leases release <session>       Release a session's leases once it ended (--confirm-ended)

Options
  --json                 Machine-readable output on stdout
  -e, --environment      An environment's slug (default: the workspace's)
  --url                  Nodrail's address, for self-hosting (or NODRAIL_URL)
  --workspace <slug>     Select the workspace for a management command
  --runtime              connect, plan, apply, destroy, status: claude-code, codex or copilot
  --usage-telemetry      plan, apply: send this machine's Claude Code usage to the project's
                         Nodrail, set in your own Claude Code settings (--no-usage-telemetry: don't)
  -y, --yes              Don't ask before publishing
  --limit, --cursor      Page size (1–100) and the next page's cursor
  -h, --help, -v, --version

The token comes from NODRAIL_TOKEN when set, else from \`nodrail login\`.
Never give a token that can publish to an agent Nodrail governs.`;

/**
 * What `nodrail <command> --help` prints: that command's lines from HELP,
 * then the flags it takes, so a person doesn't read every command to find
 * one. A command HELP doesn't list gets its flags only.
 */
export function commandHelp(name: string, flags: readonly string[]): string {
  const lines = HELP.split("\n");
  const mine: string[] = [];
  let inside = false;
  for (const line of lines) {
    const command = /^ {2}(\S[^ ]*(?: [a-z][\w-]*)*)/.exec(line);
    if (command) inside = command[1]!.split(" ")[0] === name;
    else if (!/^ {3,}\S/.test(line)) inside = false;
    if (inside) mine.push(line);
  }
  const described = optionLines(lines);
  const own = [
    ...new Set(
      flags.map(
        (flag) =>
          described.get(flag) ??
          `  --${flag.padEnd(21)}${FLAG_HELP[flag] ?? ""}`.trimEnd(),
      ),
    ),
  ];
  return [
    `Usage: nodrail ${name} [options]`,
    "",
    ...(mine.length ? [...mine, ""] : []),
    ...(own.length ? ["Options", ...own, ""] : []),
    "Also: --json, -e/--environment, --workspace, --url, -h/--help.",
    "Every command: nodrail --help",
  ].join("\n");
}

/** Each flag's line from HELP's Options section, by flag name. */
function optionLines(lines: string[]) {
  const start = lines.indexOf("Options");
  const found = new Map<string, string>();
  if (start < 0) return found;
  let last: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) break;
    if (/^ {2}-/.test(line)) {
      last = [...line.matchAll(/--([a-z][\w-]*)/g)].map((m) => m[1]!);
      for (const flag of last) found.set(flag, line);
    } else
      for (const flag of last) found.set(flag, `${found.get(flag)}\n${line}`);
  }
  return found;
}

/** What a flag does, for the flags the Options section of HELP doesn't name. */
const FLAG_HELP: Record<string, string> = {
  "require-active": "Exit 1 unless every host enforces the lock (for CI)",
  "replace-live": "Take over an environment another project's lock serves",
  details: "Show every line of the plan, not a summary",
  strict: "Treat what can't carry over as a problem",
  yes: "Don't ask before changing anything",
  "token-stdin": "Read a personal token from stdin instead of the browser",
  q: "Search text",
  agent: "Only this agent",
  outcome: "Only this outcome",
  range: "all, 24h, 7d or 30d",
  kind: "Only this event kind",
  run: "A run's ID",
  key: "A key's value, name=value; repeat for more",
  job: "Only this declared job's runs",
  "job-outcome": "Only runs whose newest attempt ended so",
  days: "7, 30 or 90",
  "group-by": "A field or key to count by",
  measure:
    "count, first_pass, gate_fail_rate, sum(<path>) or per_merged(<path>); repeat for more",
  where: "Only steps whose field has this value, path=value; repeat for more",
  since: "30m, 24h, 7d, up to 90d (30d by default)",
  list: "Also the newest n matching steps (1 to 100)",
  source: "local (this clone's ledger) or cloud",
  reason: "Why, as the denied calls will say",
  "confirm-ended": "Confirm the session has ended",
  machine: "This machine's leases for the repository (limits across: machine)",
  agents: "Agent files or globs to read; repeat for more",
  skills: "Skill folders or globs to read; repeat for more",
  mcp: "MCP config files to read; repeat for more",
  into: "Write the imported files into this folder",
  user: "Also your own agents and skills in ~/.claude, ~/.codex, ~/.agents, ~/.copilot",
  prefer: "claude, codex or copilot: whose copy wins when two differ",
  "dry-run": "Show what would happen and change nothing",
  force: "Write over a file that is already there with other content",
  copy: "Copy every agent file in, instead of reading it with from",
  "allow-skill":
    "A skill to copy although it has hooks, allowed-tools or commands of its own",
  "follow-links": "Also agent files linked from outside the project",
  all: "Every Agent read from a host file",
  check: "Compare with the pinned commit and change nothing",
  detach: "Return at once and record in the background",
  names: "Also keep the names of what nodrail doesn't manage",
  event: "The event, as a JSON file, that fills the brief",
  "github-event": "In a job's GitHub workflow, the event's name",
  cases: "A YAML file of contract test cases",
  plugin: "A Claude Code plugin's folder to read; repeat for more",
  local: "No control plane: the repository's policy decides",
  watch: "Audit mode: record what the policy would deny, block nothing",
};
