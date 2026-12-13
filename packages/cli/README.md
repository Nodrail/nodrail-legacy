# @nodrail/cli

Install `nodrail` to reproduce a team's coding-agent setup from Git. Review
and apply the locked configuration to a supported host. The project hook
checks covered tool calls before execution. An optional control plane shares
run history across machines.

```sh
npm install -g @nodrail/cli
nodrail example support-desk ./desk
nodrail plan ./desk --runtime claude-code
nodrail apply ./desk --runtime claude-code
```

Requires Node.js 22 or later and Claude Code. Follow
[Get started](https://nodrail.com/docs/get-started#install) to install the published
CLI. On macOS or Linux you can also select
`--runtime codex` or `--runtime copilot`.
On Windows, `PATH` can point to a directory containing the Claude Code
`.cmd` launcher. Windows system directories can be omitted from that `PATH`.

Follow [Build a workflow](https://nodrail.com/docs/build-a-workflow) for a complete example using a pinned release, or see [Recipes](docs/recipes.md) for team needs written as
configuration: runs grouped by a ticket, one session per ticket, a scorecard,
opt-in sharing of reasons, gates backed by evidence or by your own receipt
fields, and more.

A rule only allows or denies. Gates, budgets and evidence say when a call is
allowed; until they are met, the call is denied with what is missing, so the
agent fixes it and tries again. Nothing waits for a person, and what can't be
undone (a production deploy, a merge to main, deleting data) stays with
people, outside the agents.

## What you can declare

Every object has a reference page with each field, a minimal and a full
example checked against the real schema, how it is enforced and its commands:
[Objects](docs/objects/README.md). [Authoring with an AI](docs/objects/README.md#authoring-with-an-ai)
gives the file layout, the order to declare things, a complete annotated
project and the commands that validate it. JSON Schemas for `nodrail.yaml`, resources, rules files and
modules ship in `schemas/`, for editors and agents
([how to use them](docs/objects/README.md#json-schemas-for-editors-and-agents)).

| Object                                                                                                                                                                                   | What it is                                                                       | Declared in                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------- |
| [Project](docs/objects/project.md), [modules](docs/objects/modules.md)                                                                                                                   | Imports, hosts, resource files; reusable bundles from the catalog                | `nodrail.yaml`, `module.yaml` |
| [Agent](docs/objects/agent.md), [Team](docs/objects/team.md), [Skill](docs/objects/skill.md)                                                                                             | Who the agents are, who starts, who hands work to whom, what they load           | resources file                |
| [Connections](docs/objects/connections.md), [plugins](docs/objects/plugins.md)                                                                                                           | MCP tool servers and every operation agents may call                             | `nodrail.yaml`                |
| [Shapes](docs/objects/shapes.md), [receipts](docs/objects/receipts.md), [evidence](docs/objects/evidence.md), [checks](docs/objects/checks.md), [keys](docs/objects/keys.md)             | Your own data: what agents end with, what checks prove, what runs are grouped by | `nodrail.yaml`                |
| [Rules](docs/objects/rules.md)                                                                                                                                                           | What each agent may do, call by call; a rules file is a policy                   | rule files                    |
| [Gates](docs/objects/gates.md), [budgets](docs/objects/budgets.md), [guards](docs/objects/guards.md), [run limits](docs/objects/run-limits.md), [path locks](docs/objects/path-locks.md) | What must happen first, how much, how often, how many at once                    | rule files                    |
| [Jobs](docs/objects/jobs.md), [queries](docs/objects/queries.md), [notifications](docs/objects/notifications.md)                                                                         | Work started on a trigger, saved reads of runs, webhooks                         | `nodrail.yaml`                |
| [Telemetry](docs/objects/telemetry.md), [observe](docs/objects/observe.md), [connect](docs/objects/connect.md)                                                                           | Where spans go, what is observed, which Nodrail server                           | `nodrail.yaml`                |

[How Nodrail works](docs/concepts.md) says what runs where: this CLI, the
`@nodrail/sdk` engine and the hook `apply` installs, the agent plugins,
`nodrail mcp` and the server, and what works offline.

## Jobs: work that starts on its own

A job (preview) says what starts an agent, with what brief, where it runs and
for how long: `nodrail job run` on this machine, a GitHub Actions workflow
that `nodrail apply` writes from the job's `github` events or `schedule`, or
your own launcher. Local and GitHub Actions jobs require an active project
hook. A command launcher prepares the remote host and owns cancellation there.
A connected project can report attempt outcomes to your control plane and, if
declared, to a [webhook](docs/webhooks.md). What you can build:

- an issue runner that starts on a labelled issue, one run per issue;
- nightly maintenance on a `schedule`;
- [learnings](docs/learnings.md): a weekly job that proposes one change to a
  Skill from your runs' lessons, as a pull request gated on your checks.

See [Jobs](docs/jobs.md#what-you-can-build).

## Connect a control plane

Run `nodrail connect <url> --workspace <slug> --environment <slug>` in the
project folder. It sets the destination and project ID, signs in through the
browser if needed, updates the lock for the connection change and shows the plan. If the project has unlocked edits, run `nodrail policy lock` to review them before connecting. Review the plan before
running `nodrail apply`. Apply publishes policy changes, enrolls this machine
and installs the engine hook on Claude Code, Codex or Copilot (preview). The hook
verifies the policy against the lock and decides on the host. Use the console's
generated check command and its Activity link to find the first decision by its
check token. For Claude Code, `plan --require-active` checks that the current
enforcement hook is configured in settings. The matching first-check decision
in Activity confirms that the hook ran and reported. Open **Activity → Runs** to review decisions by run.

`plan` reports hook activation and a pending policy revision separately. Read
the machine setup total in the same units in `plan` and `apply`.

If the control plane is unreachable, the hook uses its last verified
copy when the digest matches the lock. Without a matching copy, enforcement
mode denies the call with a reason. A run limit or shared budget marked
`unreachable: allow` lets a call go ahead uncounted, briefly, while the
control plane can't answer; stops, pauses and path locks always block. Watch mode records policy verdicts and
evaluation failures while leaving ordinary calls to the host's permissions.
The setup guard stays active in watch mode.

Use `decide: local` for repository policy with a local record in watch
mode. See [Connect to Nodrail](docs/playbooks.md#connect-to-nodrail) for the
manual manifest setup, automatic machine enrollment and CI configuration.

## Cost, loops and parallel agents

A connected project can also send Claude Code's own usage telemetry (cost and
tokens, never prompts or tool content), so each run shows what it really
cost. It is opt-in: Claude Code reads these switches only from your own user
settings, so `nodrail apply` asks once before it writes them to
`~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`), and
`--usage-telemetry` or `--no-usage-telemetry` answer for it. `nodrail destroy`
takes them out again. See [Agent usage telemetry](docs/telemetry.md), which
also gives the managed settings for a company-wide setup. A GitHub Actions job can
then send what happened to each merged PR (merged unmodified, reverted, lines
changed again soon after; counts only), for the cost of each PR that survives.
See [PR outcomes](docs/outcomes.md).

Rules files at engine level 6 add four entries, each of which only denies,
with a reason the agent can act on:

| Entry                             | What it does                                                                                                                                                                                                                             | Guide                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `guard` (`repeats`, `failures`)   | Denies the same call repeated with the same input, or one that keeps failing; `then: stop_run` stops the run too                                                                                                                         | [Loop guards](../sdk/docs/rules.md#loop-guards)                             |
| `run_limit` (`max_active_runs`)   | Caps the runs active at once in the project or environment, or the sessions per value of a declared key or the subagent dispatches per brief field (`per:`; dispatches on Claude Code only, warn-only on Codex); `mode: warn` only warns | [Run limits and path locks](../sdk/docs/rules.md#run-limits-and-path-locks) |
| `path_lock` (`exclusive_paths`)   | Lets one active run at a time change matching files                                                                                                                                                                                      | [Run limits and path locks](../sdk/docs/rules.md#run-limits-and-path-locks) |
| `budget` with `source: telemetry` | Limits measured spend or tokens per run or day, for a run, the environment or a person                                                                                                                                                   | [Telemetry budgets](docs/budgets.md#telemetry-budgets)                      |

A run limit `per:` a key or brief field keeps its leases in the clone
without a control plane ([run limit leases](docs/cli.md#run-limit-leases)).
Other run limits, path locks and telemetry budgets need a connected project
(`decide: cloud`): without one the hook denies the calls they cover and
`plan` refuses to activate them. The console's **Overview** shows spend
today, cost per surviving PR and the active, stuck and stopped runs;
**Activity → Live** the active runs, idle sessions, conflicts and a merge
order; each run's page everything about it in one place.

## Rules (offline, no account)

A repository's rules (its policy) come from `nodrail.yaml`: catalog modules
and its own rules files, in the order they apply. Each entry's fields are in
[Rules](docs/objects/rules.md). The catalog ships inside this
package, so nothing is downloaded.

```sh
nodrail add @nodrail/open-reviewed-pr   # or its other name, @nodrail/pr_policy.yaml
# Give the module your repository in nodrail.yaml:
#   with: { repository: acme/widgets }
nodrail policy lock                     # shows who gains or loses what, records it
nodrail policy export --frozen > effective.yaml
```

Commit `nodrail.yaml` and `nodrail.lock.yaml` together with the project sources
they reference. The support-desk example includes a `.gitignore` for host
files and machine state generated by apply. The lock records the
exact version and file hashes of every module and file, and the reviewed
policy. `policy export --frozen` checks all of it, offline, and prints one
ordinary policy file only when everything matches. In CI, export to a
temporary file and replace the deployed one only on success: a shell redirect
empties the old file before nodrail runs.

The catalog:

| Module                        | Needs        | What it lets an agent do                                                                                                                                                                                                                                                                                                 |
| ----------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `@nodrail/read-only`          | nothing      | Every agent reads, searches and runs commands that only look; credentials stay out of reach. The `read-only` starter pack.                                                                                                                                                                                               |
| `@nodrail/open-reviewed-pr`   | `repository` | `github` opens draft pull requests after QA, checks and review pass on the current candidate. Never merges or starts its own checkers.                                                                                                                                                                                   |
| `@nodrail/merge-reviewed-pr`  | `repository` | `merger` merges only after QA, checks and review pass on the head. Never pushes, changes files, uses the shell or starts its own checkers.                                                                                                                                                                               |
| `@nodrail/triage-issues`      | `repository` | `triage` reads, comments on and labels issues. Changes nothing else and uses no shell.                                                                                                                                                                                                                                   |
| `@nodrail/learnings`          | nothing      | `curator` edits only `SKILL.md` files in place, commits and pushes its own branch: a push with any option, refspec, `main` or `HEAD` is denied. Never writes new files, merges, approves, runs `gh auth` or `gh api`, or starts agents. Your rules name the Skill and gate the pull request; protect main on GitHub too. |
| `@nodrail/dependency-updates` | `repository` | `deps` writes lockfiles (matched by file name), refreshes them with scripts off, commits and pushes its own branch: a push with any option, refspec, `main` or `HEAD` is denied. Never changes package.json. Opens a draft once the checks pass.                                                                         |

File and command rules apply wherever the Claude Code hook runs. GitHub rules
(`tool: github`, operations such as `pr.open` and `issues.comment` on a
`repository`) take effect only where an adapter maps GitHub calls to those
names and supplies the run's evidence; their guarantee covers the calls that
adapter mediates. Adding a module installs no hook and runs nothing; agents
follow a policy once you activate an export for them.

### Test a rules file

`nodrail policy` is
[`nodrail-policy`](https://www.npmjs.com/package/@nodrail/sdk), the
policy engine's command: the same commands, flags, output and exit codes,
with no token and nothing sent anywhere.

```sh
nodrail policy init repo-work > rules.yaml
nodrail policy validate rules.yaml
nodrail policy eval rules.yaml --command 'git status'
nodrail policy check rules.yaml -- git status
nodrail policy --help               # every command and flag
```

For `nodrail policy test rules.yaml --cases cases.yaml`, use both files from
[Policies](https://nodrail.com/docs/policies), then run the command from their folder.

Hooks and plugins that already run `nodrail-policy` keep working; both
answer Claude Code byte for byte alike.

### Stop a run

To stop a run on this machine, so every call in it is denied until you
resume it (a person runs these, never an agent):

```sh
nodrail stop --reason "it keeps rerunning the same failing test"
nodrail resume
```

See [Stopping a run](docs/cli.md#stopping-a-run).

## Your control plane

The control plane is the open Nodrail server, self-hosted or Nodrail Cloud. It
keeps the published policy, runs, receipts, decisions, shared budgets and
evidence. With a personal API token, the command uses its management API to
read your workspace's Activity, runs and Insights, and to pull or publish its
rules file.

> **Never give a token that can publish to an agent Nodrail governs.** One
> holding `rules:write` could rewrite the rules that hold it back. Agents and
> assistants get `read` tokens.

### Log in

Run `nodrail login` for Nodrail Cloud or give your server's address. Confirm
the sign-in in the browser using your console account.

```sh
nodrail login --url https://nodrail.example.com
nodrail whoami
nodrail logout
```

Bare commands use the last signed-in server outside a project. The project's
`connect:` selects its workspace and environment. Use `--workspace <slug>` for
management commands outside a project if you belong to multiple workspaces.

For automation, use a personal API token from **your account → API tokens**.
Pipe an `ndp_` token to `nodrail login --token-stdin` or set `NODRAIL_TOKEN`
and `NODRAIL_URL`. Publishing needs `rules:write`. A supplied token travels
only to its configured server, over HTTPS or loopback HTTP.

The CLI saves login credentials in `~/.nodrail/cli.json`. It protects sessions,
machine credentials, and pending enrollment records with per-user DPAPI on
Windows and with `0600` files in `0700` directories on POSIX. Older files are
upgraded when read. On Windows, the CLI and hook must run under the account
that saved the credential.
`nodrail logout` revokes a browser CLI session. Personal API tokens can be
revoked in the console.

After connecting a project, run `nodrail policy lock`, `nodrail plan`, then
`nodrail apply`. Select `--runtime` if the project declares multiple runtimes.
Connected apply registers agents and publishes both the policy and intended
revision. It stores this machine's project credential outside the repository
under `~/.nodrail/hosts/`. Use a policy manager or admin account for a first
apply or a change to the published lock.

### Activity, runs and Insights

```sh
nodrail activity --outcome denied --range 24h
nodrail activity --q acme/app --kind decisions --json
nodrail runs --agent dev-bot
nodrail runs --key issue=ENG-123   # a key declared under keys: in nodrail.yaml
nodrail run 7e2d3a1b-…
nodrail insights --days 7
```

`activity` takes the Activity page's filters: `--q`, `--agent`, `--outcome`
(`allowed`, `denied`), `--kind` (`decisions`, `reports`, `changes`),
`--range` (`24h`, `7d`, `30d`) and `--run`. Lists show 50 items; `--limit`
(up to 100) and `--cursor` page through more.

### Pull and push the published rules

```sh
nodrail rules pull rules.yaml       # or to stdout without a file
nodrail rules push rules.yaml
```

`nodrail destroy` removes generated host setup and disconnects the machine enrolled by `nodrail apply`. Published policy, history, the manifest's `connect:` block, and your login stay. Use `nodrail logout --url <url>` to end your CLI session. If apply stopped before recording its result, destroy uses your personal sign-in to reconcile that generation. When the server cannot confirm the result, destroy keeps the local record and exits with code 1 so you can retry. For older enrollments whose generated connection file was lost or edited, restore the original file and credential before running `nodrail destroy --yes`, or revoke the machine in the console.

`push` needs a token with `rules:write`. It previews the file, shows the
difference from the active rules and what would be added, changed or removed,
asks, and publishes exactly what it previewed. If someone changed the rules in
between, it refuses: pull again, merge, and push again.

### Project hook and standalone plugin

For Claude Code, `apply` records the installed project hook in the user's private Nodrail directory. The standalone plugin steps aside when the installed files still match. Start a new Claude Code session after apply to load its settings. A credential explicitly referenced by `connect.credential` needs `NODRAIL_URL` set to the issuing origin.

## Options

| Option                 | Meaning                                                             |
| ---------------------- | ------------------------------------------------------------------- |
| `--json`               | Machine-readable output on stdout; notes and questions go to stderr |
| `-e`, `--environment`  | An environment's slug; the workspace's default otherwise            |
| `--url`, `NODRAIL_URL` | Nodrail's address, for self-hosting                                 |
| `-y`, `--yes`          | Don't ask before publishing                                         |

Exit codes: `0` done, `1` failed (the error's code and request ID are
printed), `2` the command line was wrong.

## MCP server

`nodrail mcp` serves the same reads to Claude Code or any MCP client over
stdio, read-only unless you opt in. Besides Activity, runs, rules and
Insights, it reads a run's whole overview, measured spend, active runs,
PR outcomes and the overview dashboard. No tool stops, resumes or pauses
anything:

```sh
claude mcp add nodrail --env NODRAIL_TOKEN=ndp_… -- npx -y @nodrail/cli mcp
```

See [docs/mcp.md](docs/mcp.md) for other clients, the tools and why a
publishing token never belongs to an agent Nodrail governs.

## Library

`@nodrail/cli/api` is the typed client the command uses:

```ts
import { NodrailApi } from "@nodrail/cli/api";

const api = new NodrailApi({ token: process.env.NODRAIL_TOKEN! });
const { items } = await api.runs();
```

The management API is documented at
[nodrail.com/docs/api](https://nodrail.com/docs/api).

## Documentation

| Guide                                       |                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| [How Nodrail works](docs/concepts.md)       | The components, what runs where, what works offline                       |
| [Objects](docs/objects/README.md)           | Every object you can declare, each field, with examples                   |
| [CLI reference](docs/cli.md)                | Every `nodrail` command, including `stop`, `resume` and `otel-headers`    |
| [Recipes](docs/recipes.md)                  | Common team needs as `nodrail.yaml`, each one compiled by the tests       |
| [Bring your existing setup](docs/import.md) | `nodrail import`: your agents, skills and MCP servers into `nodrail.yaml` |
| [Playbooks](docs/playbooks.md)              | `nodrail.yaml`, the catalog, the lock and connecting a control plane      |
| [Agent usage telemetry](docs/telemetry.md)  | The opt-in, what is written where, what is sent and what Nodrail keeps    |
| [Budgets](docs/budgets.md)                  | Numeric budgets and telemetry budgets                                     |
| [Evidence](docs/evidence.md)                | CI results that gates read                                                |
| [PR outcomes](docs/outcomes.md)             | `nodrail outcome submit` and cost per surviving PR                        |
| [MCP server](docs/mcp.md)                   | `nodrail mcp`, its tools and which token to give it                       |
| [Compatibility](docs/compatibility.md)      | What each host supports                                                   |
| [Contracts](docs/contracts.md)              | Declared receipts, briefs and inputs                                      |
| [Connectors](docs/connectors.md)            | Nodrail's built-in tool connections                                       |
| [Jobs](docs/jobs.md)                        | `jobs:` and `nodrail job run`: declared work started here, headless       |
| [Webhooks](docs/webhooks.md)                | `notifications:` to your own HTTPS endpoint, signed                       |
| [Learnings](docs/learnings.md)              | A job that improves a Skill from your runs, as a pull request             |

## License

Apache-2.0

## Connected Inventory

Enrollment and telemetry share `~/.nodrail/machine-id`. Upgrading keeps an
existing legacy hex or UUID file intact. If the CLI reports an invalid machine
ID, remove the damaged file with `rm ~/.nodrail/machine-id` (PowerShell:
`Remove-Item ~/.nodrail/machine-id`) and run `nodrail apply` again.

Connected projects send host observations to the enrolled environment using their machine credential. `nodrail apply` sends the first setup report. Session-start observation and `nodrail observe` refresh activation, revision and count data. Use `observe: { names: true }` to include names. Optional OTLP export can use a separate `NODRAIL_INVENTORY_TOKEN` when sending to the legacy Nodrail OTLP endpoint.
