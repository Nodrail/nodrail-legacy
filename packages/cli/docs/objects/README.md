# Objects you can declare

Everything Nodrail does comes from objects your team declares in files it commits: who the agents are and how they hand work to each other, what data they exchange, what they may do, what must happen first, how much they may spend, and what starts them. `nodrail policy lock` pins them, `nodrail plan` shows what they would change, `nodrail apply` sets them up on Claude Code, Codex and Copilot (preview), and the hook enforces them on every tool call. Nothing is built in: Nodrail gives no field, verdict, key or query a meaning of its own.

Each page below has a paragraph on what the object is, a minimal and a full example (each checked against the real schema by this repository's tests), every field, how it is enforced, its commands and the how-to docs. [How Nodrail works](../concepts.md) explains the components that read them.

## The objects

| Object                           | What it is                                                       | Declared in                              | Stability         |
| -------------------------------- | ---------------------------------------------------------------- | ---------------------------------------- | ----------------- |
| [Project](project.md)            | The project itself: imports, hosts, resources, the lock          | `nodrail.yaml`                           | stable            |
| [Module](modules.md)             | A reusable bundle of rules, skills and roles, imported by name   | `module.yaml`; the catalog               | stable            |
| [Agent](agent.md)                | One agent: instructions, model, tools, skills, brief and receipt | resources file, `kind: Agent`            | preview           |
| [Team](team.md)                  | Who starts, who may hand work to whom                            | resources file, `kind: Team`             | preview           |
| [Skill](skill.md)                | Instructions an agent loads when needed                          | an Agent's `skills`, a module's `skills` | preview           |
| [Connection](connections.md)     | An MCP tool server, its operations and secrets                   | `nodrail.yaml` `connections`             | preview           |
| [Plugin](plugins.md)             | A host plugin folder with its servers                            | `nodrail.yaml` `plugins`                 | preview           |
| [Shape](shapes.md)               | The type of a piece of your data                                 | `nodrail.yaml` `shapes`                  | preview           |
| [Receipt](receipts.md)           | What an agent ends its work with                                 | `nodrail.yaml` `receipts`                | preview           |
| [Evidence](evidence.md)          | A check's result about one exact revision                        | `nodrail.yaml` `evidence`                | preview           |
| [Check](checks.md)               | A declared command that records evidence                         | `nodrail.yaml` `checks`                  | preview           |
| [Key](keys.md)                   | A value runs are grouped and limited by, such as an issue        | `nodrail.yaml` `keys`                    | preview           |
| [Rule](rules.md)                 | Allow or deny a tool call (rules and policies are one object)    | rule files imported by the project       | stable            |
| [Gate](gates.md)                 | Hold a call until a receipt or evidence says so                  | rule files                               | stable (receipts) |
| [Budget](budgets.md)             | A count or sum per step, run or day                              | rule files                               | preview           |
| [Guard](guards.md)               | Stop a run that loops or fails over and over                     | rule files                               | preview           |
| [Run limit](run-limits.md)       | How many sessions may work at once, per key                      | rule files                               | preview           |
| [Path lock](path-locks.md)       | One session at a time on matching files                          | rule files                               | preview           |
| [Job](jobs.md)                   | Work started on a trigger: manual, GitHub event, schedule        | `nodrail.yaml` `jobs`                    | preview           |
| [Notification](notifications.md) | A webhook when something happens                                 | `nodrail.yaml` `notifications`           | preview           |
| [Query](queries.md)              | A saved read of your runs' steps                                 | `nodrail.yaml` `queries`                 | preview           |
| [Telemetry](telemetry.md)        | Decision and run spans to an OpenTelemetry receiver              | `nodrail.yaml` `telemetry`               | preview           |
| [Observe](observe.md)            | What each session starts with, next to what `apply` set up       | `nodrail.yaml` `observe`                 | preview           |
| [Connect](connect.md)            | The Nodrail server the project uses                              | `nodrail.yaml` `connect`                 | preview           |
| [Memory](memory.md)              | Typed records kept through a connection (engine grammar only)    | contract grammar                         | grammar only      |
| [Files](files.md)                | Typed Markdown files in the repository (engine grammar only)     | contract grammar                         | grammar only      |
| [Inventory](inventory.md)        | Labels that describe the project (engine grammar only)           | contract grammar                         | grammar only      |
| [View](views.md)                 | A table of a binding's records (engine grammar only)             | contract grammar                         | grammar only      |
| [Insight](insights.md)           | A measure over a binding's records (engine grammar only)         | contract grammar                         | grammar only      |

## Stability tiers

Each object, command and host hook is in one of three tiers:

- **Stable.** Changes only in a major release, with a migration. Stable today: [rules](rules.md) (with [modules](modules.md), which package them), [gates](gates.md) on receipts, the [project](project.md) and its lock (`nodrail policy lock`), `nodrail plan`, `apply` and `destroy`, and the Claude Code hook.
- **Preview.** Works and is tested, and may change in a minor release; the changelog says how. Everything else, including the Codex and Copilot hooks. `nodrail plan` names each preview object the project uses, and the host when its hook is preview.
- **Grammar only.** The engine's contract compiler reads and checks it, but `nodrail plan` refuses it in `nodrail.yaml`: nothing enforces it yet.

## Authoring with an AI

Start with a pinned CLI version and a small working project. The [guided workflow](https://nodrail.com/docs/build-a-workflow) shows a complete example and how an operator verifies it. Use the field references below to edit the smallest relevant part of a project. Hand the operator the proposed diff, expected outcomes and the lock and plan commands before any apply or live run.

### File layout

```text
nodrail.yaml          # the project: imports, hosts, resources, data, jobs, connect
nodrail.lock.yaml     # written by `nodrail policy lock`; never edited by hand
resources.yaml        # Agent and Team resources (any name; `resources:` points at it)
agents/<name>.md      # each agent's instructions
policies/<name>.yaml  # your rule files: rules, gates, budgets, guards, run limits, path locks
skills/<name>/SKILL.md
```

### JSON Schemas for editors and agents

`@nodrail/cli` ships a JSON Schema for each file, generated from the schemas `nodrail` validates with, so an editor or an agent catches a wrong key or value as it writes:

| File                                                          | Schema                          |
| ------------------------------------------------------------- | ------------------------------- |
| `nodrail.yaml`                                                | `schemas/nodrail.schema.json`   |
| A resources file (`Agent`, `Team`, `Policy`, `PolicyBinding`) | `schemas/resources.schema.json` |
| A rules file                                                  | `schemas/rules.schema.json`     |
| A module's `module.yaml`                                      | `schemas/module.schema.json`    |

Put the schema on the first line of the file, for the YAML language server (VS Code's YAML extension, and editors and agents that use it):

```text
# yaml-language-server: $schema=https://unpkg.com/@nodrail/cli@0.13.2/schemas/nodrail.schema.json
```

Replace the version in the URL with the CLI you use. Or point at the installed package, `./node_modules/@nodrail/cli/schemas/nodrail.schema.json`, to match the `nodrail` you run. A schema checks each file alone; `nodrail policy lock` and `nodrail plan` still check what spans files, such as a receipt that names a shape, or an agent a rule names.

### The order to declare things

1. **The project** (`kind`, `runtime` or `runtimes`, `imports`): start from a catalog [module](modules.md) such as `@nodrail/read-only`, so there are rules from the first lock.
2. **Agents and the team** in the resources file: one [Agent](agent.md) per role, a [Team](team.md) with an `entry` and its handoffs.
3. **Shapes, then what uses them:** a [shape](shapes.md) for each piece of data, then [receipts](receipts.md), briefs, [evidence](evidence.md) and [checks](checks.md), and [keys](keys.md).
4. **Tools:** [connections](connections.md) and [plugins](plugins.md), with every operation agents may call.
5. **Rules** in `policies/*.yaml`: [rules](rules.md) that allow what each agent needs, then [gates](gates.md), [budgets](budgets.md), [guards](guards.md), [run limits](run-limits.md) and [path locks](path-locks.md). Start the file with the `required_engine_version` its entries need.
6. **Automation and reporting:** [jobs](jobs.md), [queries](queries.md), [notifications](notifications.md), [telemetry](telemetry.md), and [connect](connect.md) last.

### One complete project

A team of three on Claude Code: the lead hands work to a developer, QA tests it, and nothing is pushed until QA passed after the last change and the tests passed on that exact commit. Every run is grouped by its issue key, and the developer's step is capped.

```yaml nodrail.yaml
kind: nodrail.project/v1 # always this
runtime: claude-code # or runtimes: [claude-code, codex]
resources: ./resources.yaml # the Agent and Team resources
imports:
  - "@nodrail/read-only" # a catalog module: look around, never read secrets
  - ./policies/delivery.yaml # this team's own rules
shapes: # the data, typed once
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict } # gates read the verdict role
      failing: { type: integer, min: 0, optional: true, report: true }
  check-run:
    properties:
      exit_code: { type: integer }
receipts:
  qa: { shape: qa-result } # the Agent named qa ends with this
evidence:
  tests: # recorded by the check of the same name
    shape: check-run
    producers: [{ class: runtime-observed }]
    subject: revision
checks:
  tests:
    command: [pnpm, test]
    subject: commit
keys:
  issue: # group and limit runs by issue
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
queries:
  qa-card: { agent: qa, group_by: key.issue, measures: [count, first_pass] }
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./agents/lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: dev }
spec: { instructions: ./agents/dev.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: qa }
spec: { instructions: ./agents/qa.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: delivery }
spec:
  entry: lead # the session starts as the lead
  members: [lead, dev, qa]
  handoffs:
    - { from: lead, to: dev }
    - { from: lead, to: qa }
```

```markdown agents/lead.md
Have dev make the change, then QA test it. Push once QA passes.
```

```markdown agents/dev.md
Make the change in your brief, with tests.
```

```markdown agents/qa.md
Run the tests and report pass or fail.
```

```yaml policies/delivery.yaml
- required_engine_version: 5 # evidence requirements need level 5
- rule: Developers edit the code
  agent: dev
  tool: files
  operation: file.write
  resource: { kind: file, match: prefix, value: src/ }
  effect: allow
- rule: Push feature branches
  command: { prefix: git push origin }
  effect: allow
- gate: Tested and passed QA before a push
  command: { prefix: git push }
  requires:
    - { agent: qa, verdict: pass, since: [dev] }
    - {
        evidence: tests,
        authority: runtime-observed,
        subject: revision,
        where: { exit_code: 0 },
      }
- budget: Developer step
  step_agent: dev
  per: step
  tool_calls: 80
```

### Validate it

Run these in the project folder, in this order; each names the file, the field and the fix when something is wrong:

1. `nodrail policy validate policies/delivery.yaml`: a rule file alone.
2. `nodrail policy lock`: the whole project, its imports and contracts; it writes `nodrail.lock.yaml` and shows every permission change.
3. `nodrail plan`: what `apply` would write for each host, and anything that blocks it.
4. `nodrail policy eval <rules> --command "git push origin main"` and `nodrail policy test <rules> --cases <file>`: what the rules decide for a call, or for recorded cases.
5. `nodrail contracts validate receipt:qa <message.md>`: a sample receipt, as the hook reads it.

Then `nodrail apply` sets it up. The engine's grammar has a few objects `plan` doesn't accept yet ([memory](memory.md), [files](files.md), [inventory](inventory.md), [views](views.md), [insights](insights.md)); leave them out of `nodrail.yaml` until their pages say otherwise.
