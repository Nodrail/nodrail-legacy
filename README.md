# Nodrail

**Define your coding-agent setup in Git.** Import your existing agents, skills and tool connections, review the plan, and apply the same locked configuration on supported hosts. Declare the evidence your team needs and use it to hold covered actions until it matches. Run locally or connect the open-source control plane to share run history.

| I want to… | Start here |
| --- | --- |
| Set up a coding-agent host | [Install the CLI and try the example](https://nodrail.com/docs/get-started) or [import an existing setup](packages/cli/docs/import.md) |
| Build a governed workflow | [Build a workflow](https://nodrail.com/docs/build-a-workflow) and [check host coverage](https://nodrail.com/docs/compatibility) |
| Integrate my own tools or harness | [TypeScript SDK](packages/sdk/README.md) |
| Connect a standalone Claude Code or Codex host | [Plugin marketplace](https://github.com/Nodrail/agent-plugins) |
| Share run history and operate the server | [Connect a project](https://nodrail.com/docs/get-started#connect) or [self-host](https://nodrail.com/docs/self-hosting) |

This is the source repository for all of it: the `nodrail` CLI, the `@nodrail/sdk` engine and hook, the server and console, and the Claude Code and Codex plugins. Development, issues, pull requests, CI and releases live here.

[![CI](https://github.com/Nodrail/nodrail/actions/workflows/ci.yml/badge.svg)](https://github.com/Nodrail/nodrail/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Nodrail/nodrail/badge)](https://scorecard.dev/viewer/?uri=github.com/Nodrail/nodrail)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/16692/badge)](https://www.bestpractices.dev/projects/16692)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

## What you can declare

Each object has a reference page with every field and examples checked against the real schema: [all objects](packages/cli/docs/objects/README.md), and [Authoring with an AI](packages/cli/docs/objects/README.md#authoring-with-an-ai) for writing a whole setup.

| Object                                                                                                                                                                                                                                                    | What it is                                                                       | Declared in                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------- |
| [Project](packages/cli/docs/objects/project.md) and [modules](packages/cli/docs/objects/modules.md)                                                                                                                                                       | Imports, hosts, resource files; reusable bundles from the catalog                | `nodrail.yaml`, `module.yaml`                |
| [Agent](packages/cli/docs/objects/agent.md), [Team](packages/cli/docs/objects/team.md), [Skill](packages/cli/docs/objects/skill.md)                                                                                                                       | Who the agents are, who starts, who hands work to whom, what they load           | resources file (`kind: Agent`, `kind: Team`) |
| [Connections](packages/cli/docs/objects/connections.md) and [plugins](packages/cli/docs/objects/plugins.md)                                                                                                                                               | The MCP tool servers agents call, with every operation they may call             | `nodrail.yaml`                               |
| [Shapes](packages/cli/docs/objects/shapes.md), [receipts](packages/cli/docs/objects/receipts.md), [evidence](packages/cli/docs/objects/evidence.md), [checks](packages/cli/docs/objects/checks.md), [keys](packages/cli/docs/objects/keys.md)             | Your own data: what agents end with, what checks prove, what runs are grouped by | `nodrail.yaml`                               |
| [Rules](packages/cli/docs/objects/rules.md)                                                                                                                                                                                                               | What each agent may do, call by call; a rules file is a policy                   | rule files the project imports               |
| [Gates](packages/cli/docs/objects/gates.md), [budgets](packages/cli/docs/objects/budgets.md), [guards](packages/cli/docs/objects/guards.md), [run limits](packages/cli/docs/objects/run-limits.md), [path locks](packages/cli/docs/objects/path-locks.md) | What must happen first, how much, how often, how many at once                    | rule files                                   |
| [Jobs](packages/cli/docs/objects/jobs.md), [queries](packages/cli/docs/objects/queries.md), [notifications](packages/cli/docs/objects/notifications.md)                                                                                                   | Work that starts on a trigger, saved reads of runs, webhooks                     | `nodrail.yaml`                               |
| [Telemetry](packages/cli/docs/objects/telemetry.md), [observe](packages/cli/docs/objects/observe.md), [connect](packages/cli/docs/objects/connect.md)                                                                                                     | Where spans go, what is observed, which Nodrail server                           | `nodrail.yaml`                               |

[How Nodrail works](packages/cli/docs/concepts.md) says what runs where: the CLI, the engine and hook, the plugins, `nodrail mcp` and the server, and what works offline.

## What it does

You name the data and the rules; Nodrail is the engine that enforces them and the adapters that connect your hosts and tools. Nothing waits for a person: when something isn't allowed yet, the agent is told why, changes course and retries.

- **Declare your own data.** Receipt and brief shapes with your own fields and values, keys such as a ticket read from the branch, an environment variable or a brief, and checks whose results your own contract maps. Each declared field says whether it may leave the machine (`share: cloud`), and no undeclared receipt or brief field leaves it.
- **Gates, limits and budgets on that data.** A gate opens only on a valid, current receipt or check result that matches your `where`. A run limit counts sessions per value of any key, or subagent dispatches per brief field (Claude Code only; on Codex such a limit can only warn). Budgets count calls or sum a field of their input or result, per step or run. Loop guards deny the same call made again and again and can stop the run, and a person stops or resumes any run in the console or with `nodrail stop` and `nodrail resume`.
- **One setup for every host.** Agents, skills, MCP connections and the hook that enforces the rules go to Claude Code, Codex and Copilot (preview) from the same file, and `nodrail import` brings an existing setup in.
- **Every run, read your way.** Each run shows its steps, receipts, decisions and measured cost: for Claude Code, `nodrail apply` asks once before it turns on the agent's own usage telemetry, and prompts, responses and tool content stay off. Saved queries group steps by any field or key, the same on the machine, in the console and over MCP (`nodrail mcp`); a scorecard is one of them.
- **Work that starts on its own (preview).** Jobs say what starts an agent (a GitHub event, a schedule, a person), with what brief, where it runs (this machine, a GitHub Actions workflow `nodrail apply` writes, or your own launcher) and for how long. Nodrail schedules no compute and waits for nobody: local and GitHub Actions jobs require an active project hook, and an external launcher owns remote setup and lifecycle. A connected project can report attempt outcomes to the control plane. A learnings job, for one, proposes a change to a Skill from your runs as a pull request people review.
- **Parallel agents and real spend.** Path locks let one run at a time change matching files, and the console's Live view shows overlaps and a merge order; only sha256 digests of paths leave the machine. Telemetry budgets limit measured spend or tokens. A GitHub Actions job reports which merged pull requests survive, as counts only, for cost per surviving PR.

[Recipes](packages/cli/docs/recipes.md) show common team needs as configuration: grouping runs by a ticket, one session per ticket, a scorecard, opt-in sharing of reasons, gates backed by evidence or by your own receipt fields, and [learnings](packages/cli/docs/learnings.md), a job that improves a Skill from your runs.

Run limits per key or brief field keep their leases on the machine; connected to a control plane they count across machines. Run limits across a whole project or environment, path locks and telemetry budgets need a connected project: without one, the hook denies what they cover and `nodrail plan` refuses to activate them.

## Set up a project

Install the CLI with Node.js 22 or later, copy the example team and set it up on Claude Code.

```sh
npm install -g @nodrail/cli
nodrail example support-desk ./desk
nodrail plan ./desk --runtime claude-code    # what apply would set up, starting nothing
nodrail apply ./desk --runtime claude-code   # set it up, after showing the plan
```

Read the [CLI README](packages/cli/README.md) for `nodrail.yaml`, the catalog and the lock.

## Try a rules file

Install the engine with Node.js 22 or later.

```sh
npm install -g @nodrail/sdk
```

In an empty directory, save this as `rules.yaml`.

```yaml
- required_engine_version: 2
- rule: Inspect the working tree
  command: git status
  effect: allow
- rule: Protect untracked files
  command: git clean -fd
  effect: deny
```

```sh
nodrail-policy validate rules.yaml
nodrail-policy eval rules.yaml --command "git status"
nodrail-policy eval rules.yaml --command "git clean -fd"
```

The two evaluations print `allow` and `deny`. Both commands inside the quotes are input to the evaluator. Neither runs. Read `outcome` to inspect a decision. For a script that uses an exit code to gate a command, use `nodrail-policy check`.

## Use the same policy in your harness

The Claude Code local hook reads your rules before covered tools run. You can also compile the file in your own harness, map proposed calls to action descriptors and invoke the tool only after a matching allow. Portability depends on the actions and facts the integration supplies.

- [Connect the local Claude Code hook](packages/sdk/docs/getting-started.md).
- [Embed the evaluator](packages/sdk/docs/library.md) or use the [published test cases](packages/sdk/tests/fixtures/conformance-v1.json) when building a compatible evaluator.
- [Check integration coverage](https://nodrail.com/integrations), including the Codex plugin.

## GitHub merge check (pilot)

We used the engine in a local adapter to evaluate QA evidence for a pull request. The adapter matched the receipt to the revision under review and posted a status to that commit. GitHub required the status on the pilot branch. A formatting-only push needed a fresh receipt before the PR was eligible to merge again. [Read the pilot case study](https://nodrail.com/guides/github-merge-check-ai-agent-qa) · [Inspect PR #11](https://github.com/Nodrail/agent-plugins/pull/11).

## Packages

| Package                                            | Its role                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`@nodrail/cli`](packages/cli)                     | The `nodrail` command. Plans and applies `nodrail.yaml` on Claude Code, Codex and Copilot (preview), imports an existing setup, runs declared checks, queries runs on the machine or in your control plane, stops and resumes runs, sends PR outcomes from CI and serves your workspace to MCP clients (`nodrail mcp`).              |
| [`@nodrail/sdk`](packages/sdk)                     | Build on or embed Nodrail from your own code: the engine that compiles and enforces declared shapes, keys, gates, limits and budgets, the hook the hosts run, guards for your own agents' tools (Vercel AI SDK, LangChain, OpenAI Agents, MCP) against your control plane, and `nodrail-policy` to test rules in CI with no account. |
| [`@nodrail/agent-plugins`](packages/agent-plugins) | Connect Claude Code and Codex to your control plane without a repository setup, through the [generated marketplace](https://github.com/Nodrail/agent-plugins).                                                                                                                                                                       |

## Connect a team workspace

The control plane is the open Nodrail server, self-hosted or Nodrail Cloud. It keeps the published policy, runs, receipts, decisions, shared budgets and evidence, the agents' measured usage, run stops, active sessions and PR outcomes. Run the server and console yourself with Docker Compose or Kubernetes.

In the directory with your connected `nodrail.yaml`, log in to your control plane
and apply the project. Replace the Cloud URL below with your server’s origin
if you self-host.

```sh
nodrail login --url https://app.nodrail.com
nodrail apply
```

Apply publishes the project's locked policy, registers its agents and enrolls
this machine for the declared workspace and environment.

## SDK and CI integrations

Create a Nodrail credential in **Agents → Connect an agent**. Configure it as an environment secret on the server or CI runner where the tools run. Pass the guarded tools to your agent.

```ts
import { guard } from "@nodrail/sdk";

const agent = createAgent({ model, tools: guard(tools) });
```

This excerpt assumes your framework already supplies `createAgent`, `model` and `tools`. Read the [client quickstart](packages/sdk/README.md) for installation, credentials and supported tool shapes. For an existing coding agent, see the [Claude Code and Codex plugins](https://github.com/Nodrail/agent-plugins).

## Self-host the server

The [self-hosting guide](https://nodrail.com/docs/self-hosting) covers
installation, upgrades and verification of released images. To build the server
and migration images locally from a checkout, run these from the repository root.

```sh
docker build -f apps/web/Dockerfile -t nodrail-local/server:dev .
docker build -f apps/web/Dockerfile --target server-migrate -t nodrail-local/server-migrate:dev .
```

Use [the Compose template](apps/web/deploy/.env.example) with
`NODRAIL_REGISTRY=nodrail-local` and `NODRAIL_VERSION=dev`, or see the
[Helm chart](apps/web/deploy/helm/nodrail/README.md) for Kubernetes.

For Compose, after the migration service completes, choose and securely save
a password of 12 to 256 characters. Replace the example email with yours and
enter the password at the hidden prompt.

```sh
printf 'First account password: ' >&2
IFS= read -rs NODRAIL_BOOTSTRAP_PASSWORD
printf '\n' >&2
printf '%s' "$NODRAIL_BOOTSTRAP_PASSWORD" |
  docker compose run --rm -T --entrypoint pnpm migrate admin:create --email you@example.com
unset NODRAIL_BOOTSTRAP_PASSWORD
```

Open `APP_ORIGIN`, sign in and create a workspace. Follow the
[first protected call walkthrough](https://nodrail.com/docs/self-hosting#make-a-protected-call)
to connect a repository and verify an allow and a deny. Set `SMTP_URL` and
`NOTIFICATIONS_FROM` to enable sign-in links, verified signup and password
reset email.

Upgrades run their migrations in the migration image before the server starts; back up the database first. The server takes agent usage telemetry at `POST /api/v1/otlp/v1/metrics` and `POST /api/v1/otlp/v1/logs` (next to `/api/v1/otlp/v1/traces`), up to 512 KiB per export: let your reverse proxy pass bodies that large on those paths. Keep the scheduler running (the Compose `scheduler` service, or the Helm chart's CronJob): besides delivery and retention, it ends sessions whose lease ran out, gives back their run slots and records idle sessions. No new setting is needed. See the [Helm chart](apps/web/deploy/helm/nodrail/README.md#agent-telemetry-runs-and-the-scheduler) for details.

## Enforcement and failure behavior

The engine returns a decision. The harness controls execution. Code with a direct route to a tool can bypass the check. The client blocks a wrapped call when authorization fails or times out. Each plugin documents the behavior of its runtime when the hook itself cannot start. [Security model](packages/sdk/docs/security-model.md).

## Status

Developer preview. The API may change before 1.0, following semantic versioning
and the [changelogs](packages/sdk/CHANGELOG.md).

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately,
as [SECURITY.md](SECURITY.md) describes.

## License

[Apache-2.0](LICENSE)
