# Rules (rule files, Policy and PolicyBinding)

A rule allows or denies one kind of tool call: a shell command, a file read, a connection's operation, starting a subagent. Rules live in rule files, YAML lists that also hold the entries built on them: [gates](gates.md), [budgets](budgets.md), [loop guards](guards.md), [run limits](run-limits.md) and [path locks](path-locks.md), plus `list`, `macro`, `contracts`, `sources` and `queries` entries. The project's `imports` compile every rule file, in order, into one effective policy that the hook reads. Every matching rule counts, deny beats allow, and a call no rule allows is blocked. Nothing waits for a person.

**Stability: stable.** It changes only in a major release, with a migration. See [Stability tiers](README.md#stability-tiers).

A `Policy` resource names a rule file of your own whose rules use roles, and a `PolicyBinding` says which of your Agents plays each role, for that file or for a [module](modules.md).

- **Declared in:** `.yaml` rule files the project's [`imports`](project.md#fields) list, or that a `Policy` resource names; a module's files.
- **Compiled to:** `.nodrail/effective.yaml`, written by `apply` and read by the hook on every call. `nodrail policy export --frozen` prints the same file.
- **Needs:** a `required_engine_version` entry when a file uses anything past level 1 (below).

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - ./policies/base.yaml
```

```yaml policies/base.yaml
- rule: Read the project
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  effect: allow
- rule: Run the tests
  command: pnpm test
  effect: allow
- rule: Never force push
  command: { prefix: git push --force }
  effect: deny
```

## Full example

Lists, a macro, conditions, a pattern on a command's words, a rule for one agent, and a rule file that changes an earlier one.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - ./policies/team.yaml
  - ./policies/local.yaml
```

```yaml policies/team.yaml
- required_engine_version: 8

- list: secret_paths
  items: [.env, .ssh, .aws]

- list: never_push_words
  items: ["-*", "+*", "*:*", main, master]

- macro: big_refund
  condition:
    - { field: input.amount, op: gt, value: 1000 }

- rule: Keep secrets unread
  id: no-secrets
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  condition:
    - { field: path_parts, op: contains, list: secret_paths }
  effect: deny
  tags: [secrets]

- rule: Push nothing but a named branch
  command: { prefix: git push }
  condition:
    - { field: words, op: matches, list: never_push_words }
  effect: deny

- rule: Push a branch
  command: { prefix: git push origin }
  effect: allow

- rule: Builders edit source
  agent: builder
  tool: files
  operation: file.write
  resource: { kind: file, match: prefix, value: src/ }
  effect: allow
  expires: "2027-06-30T00:00:00Z"
```

```yaml policies/local.yaml
- list: secret_paths
  items: [.npmrc]
  override: { items: append }
- rule: Push a branch
  enabled: false
  override: { enabled: replace }
```

A Policy of your own, whose rules name a role, bound to one of your agents:

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: writer }
spec: { instructions: ./writer.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: docs }
spec: { entry: writer, members: [writer] }
---
apiVersion: nodrail.com/v1alpha1
kind: Policy
metadata: { name: docs-only }
spec: { source: ./docs-only.yaml }
---
apiVersion: nodrail.com/v1alpha1
kind: PolicyBinding
metadata: { name: docs-only }
spec:
  policy: docs-only
  roles: { author: writer }
```

```yaml docs-only.yaml
- rule: Authors write docs
  agent: author
  tool: files
  operation: file.write
  resource: { kind: file, match: prefix, value: docs/ }
  effect: allow
```

```markdown writer.md
Write the docs page you were asked for.
```

## Fields

### Every entry

| Field              | Type                  | Default       | Meaning                                                                                                                                                                                                       |
| ------------------ | --------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`               | text                  | from the name | The entry's stable id in decisions, reports and tests. Without one, made from the name (`Never force push` → `never-force-push`). One namespace for rules, gates, budgets, guards, run limits and path locks. |
| `title`            | text, at most 120     | none          | A display name, when two entries need to share one.                                                                                                                                                           |
| `desc`             | text, at most 500     | none          | For people reading the file.                                                                                                                                                                                  |
| `enabled`          | boolean               | `true`        | `false` switches the entry off.                                                                                                                                                                               |
| `override`         | object                | none          | In a later file: change an entry an earlier file declared, field by field. Redefining a name without it is an error.                                                                                          |
| `override.<field>` | `append` or `replace` | required      | `append` adds to a list, a `condition` or `tags` (and a gate's `requires`); `replace` replaces the field. Budgets, guards, run limits and path locks only replace.                                            |

### `required_engine_version`

| Field                     | Type    | Default | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | ------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `required_engine_version` | 1 to 13 | 1       | The engine level the file needs; an older engine refuses the file rather than ignore what it can't read. 2: `contains` with a list. 3: gates, budgets. 4: contracts, `where`. 5: evidence, numeric budgets. 6: guards, run limits, path locks, telemetry budgets. 7: requirements with only `where`. 8: `op: matches`. 9: remote connections (asked for by the lock). 10: `queries` entries and requirements on a saved query; evidence about a key, and `max_age` and `count` on an evidence requirement. 13: the same on `externally-verified` evidence, and `sign_in: host` on a connection. |

### `rule`

| Field               | Type                                                               | Default             | Meaning                                                                                                                                                          |
| ------------------- | ------------------------------------------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rule`              | text, at most 200                                                  | required            | The rule's unique name.                                                                                                                                          |
| `effect`            | `allow` or `deny`                                                  | required            | What the rule decides.                                                                                                                                           |
| `tool`              | text                                                               | none                | The tool: `shell`, `files`, `web`, `claude-code` or `codex` (starting agents), a [connection](connections.md) or a [plugin](plugins.md) server's name, `github`. |
| `operation`         | text                                                               | none                | The tool's operation, such as `command.run`, `file.read`, `file.write`, `agent`, or a connection's tool name.                                                    |
| `resource`          | object                                                             | none                | What the call acts on: `kind` plus `match` and `value`, or `list`.                                                                                               |
| `resource.kind`     | text                                                               | required            | The resource's kind, such as `file`, `command`, `agent`, `repository`, `mcp_tool` or a connection's declared kind.                                               |
| `resource.match`    | `any`, `exact` or `prefix`                                         | `exact` with a list | How `value` matches. A prefix is literal text: end a folder with `/`.                                                                                            |
| `resource.value`    | text                                                               | none                | The value to match.                                                                                                                                              |
| `resource.list`     | a list's name                                                      | none                | One rule per item of a `list` entry (`match: exact` or `prefix`).                                                                                                |
| `command`           | text, or an object                                                 | none                | Instead of `tool`, `operation` and `resource`: a shell command as written (`git status`), judged word by word, each part of a chain on its own.                  |
| `command.prefix`    | text                                                               | none                | The command with any arguments after it: `{ prefix: git push }` covers `git push origin main`, not `git pushy`.                                                  |
| `command.list`      | a list's name                                                      | none                | One command per item of a list.                                                                                                                                  |
| `command.match`     | `exact` or `prefix`                                                | `exact`             | With `list`: how each item matches.                                                                                                                              |
| `condition[]`       | list, at most 20                                                   | none                | Conditions that must all hold.                                                                                                                                   |
| `condition[].field` | dotted path                                                        | required            | A field of the call: `path`, `path_parts`, `words`, `input.<argument>`, or a parameter you pass.                                                                 |
| `condition[].op`    | `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `contains`, `matches` | required            | The comparison. `contains` tests a list has a value; `matches` tests a text or any item against a pattern with `*`, `?` and `[…]` (level 8).                     |
| `condition[].value` | any                                                                | none                | The value to compare with.                                                                                                                                       |
| `condition[].list`  | a list's name                                                      | none                | Instead of `value`, with `in`, `contains` or `matches`.                                                                                                          |
| `condition[].macro` | a macro's name                                                     | none                | Instead of a field: the macro's conditions.                                                                                                                      |
| `where.<path>`      | a value, `{ min, max }` or `{ in: [...] }`                         | none                | Typed conditions on a declared contract's checked values: `input.<path>` for a connection's arguments, `brief.<path>` for a dispatch's brief (level 4).          |
| `agent`             | an Agent's name                                                    | any agent           | Only calls this agent makes.                                                                                                                                     |
| `installation`      | text                                                               | any                 | Only calls from one installation of the agent.                                                                                                                   |
| `expires`           | ISO date and time                                                  | never               | When the rule stops applying.                                                                                                                                    |
| `tags[]`            | text, at most 20                                                   | none                | For people and reports.                                                                                                                                          |

### `list` and `macro`

| Field                | Type                                   | Default  | Meaning                                                              |
| -------------------- | -------------------------------------- | -------- | -------------------------------------------------------------------- |
| `list`               | name                                   | required | A list of values rules reuse. An empty list a rule uses is an error. |
| `items[]`            | text, numbers or booleans, at most 500 | required | Its values.                                                          |
| `override.items`     | `append` or `replace`                  | none     | In a later file: add to or replace an earlier list's items.          |
| `macro`              | name                                   | required | Reusable conditions, which may use other macros.                     |
| `override.condition` | `append` or `replace`                  | none     | In a later file: add to or replace an earlier macro's conditions.    |

A macro's `condition[]` is written as a rule's.

### `contracts`, `sources` and `queries`

| Field                                                  | Type                       | Default | Meaning                                                                                                                                                                                    |
| ------------------------------------------------------ | -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `contracts`                                            | object                     | none    | Contracts declared in a rule file, for a policy used without a project (level 4). In a project, declare them in `nodrail.yaml`; a project that does both is refused.                       |
| `contracts.shapes.<name>`                              | a [shape](shapes.md)       | none    | As in `nodrail.yaml`.                                                                                                                                                                      |
| `contracts.receipts.<name>`                            | a [receipt](receipts.md)   | none    | As in `nodrail.yaml`.                                                                                                                                                                      |
| `contracts.evidence.<name>`                            | an [evidence](evidence.md) | none    | As in `nodrail.yaml` (level 5).                                                                                                                                                            |
| `contracts.keys.<name>`                                | a [key](keys.md)           | none    | As in `nodrail.yaml`.                                                                                                                                                                      |
| `contracts.agents.<agent>.receipt`                     | a receipt's name           | none    | The receipt this agent ends with.                                                                                                                                                          |
| `contracts.agents.<agent>.brief`                       | as an Agent's `spec.brief` | none    | The brief this agent is started with.                                                                                                                                                      |
| `contracts.connections.<name>.operations.<tool>.input` | a shape's name             | none    | A connection operation's arguments. `output` is refused here: only a mediated connection reads it.                                                                                         |
| `sources.evidence.<name>`                              | a producer id              | none    | Pin an evidence to the one local producer whose events count: `runtime:check` (the check runner) or `cli:evidence-run` (level 5). `plan` writes one for every declared [check](checks.md). |
| `queries.<name>`                                       | a [query](queries.md)      | none    | A saved query a gate's `requires[].query` reads (level 10). `plan` writes one with each query `nodrail.yaml` declares that a gate names, and only those.                                   |

### Policy and PolicyBinding resources

| Field               | Type                         | Default  | Meaning                                                                                                                                                        |
| ------------------- | ---------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apiVersion`        | `nodrail.com/v1alpha1`       | required | The resource format's version.                                                                                                                                 |
| `kind`              | `Policy` or `PolicyBinding`  | required | The resource's kind.                                                                                                                                           |
| `metadata.name`     | lowercase name, at most 63   | required | Its name.                                                                                                                                                      |
| `spec.source`       | `./` path to a `.yaml` file  | required | A `Policy`'s rule file. It does nothing until a binding names it.                                                                                              |
| `spec.policy`       | a Policy's name, or a module | required | A `PolicyBinding`'s policy: a `Policy` resource, or a module the project imports, such as `"@nodrail/triage-issues"`.                                          |
| `spec.roles.<role>` | an Agent's name              | `{}`     | Which Agent plays each role the policy names. The binding renames the role everywhere: `agent`, `requires`, `since`, `step_agent` and `kind: agent` resources. |

## Layering

Files compile in the order `imports` lists them. Order changes nothing about precedence (deny still wins); it only lets a later file change an earlier entry with `override`. A replacement can weaken a module's deny or gate, and `nodrail policy lock` marks it `!` in the review.

## How it is enforced

- The hook runs on every tool call the host makes (`PreToolUse`), reads `.nodrail/effective.yaml` and decides: deny if any matching rule denies; allow if one allows and nothing denies; otherwise blocked (`--unmatched allow` hands unmatched calls to the host's own permissions).
- Before the rules, the hook's setup guard refuses any call that names a setup file, in every session.
- A shell command the rules can't read word by word (a wrapper such as `sudo` or `sh -c`, `$(…)`, `$VAR`) is judged whole, so a `prefix` rule never allows it.

## Commands

- `nodrail policy lock` and `nodrail plan`: compile, and show every permission change.
- `nodrail policy validate <file>`, `policy eval <file> --command "git status"`, `policy test <file> --cases <cases>`: check a rules file and test decisions offline, with no project and no account.
- `nodrail-policy` (from `@nodrail/sdk`) is the same command line as `nodrail policy` ([CLI](../cli.md#policy-commands)).

## See also

- [Rules reference](../../../sdk/docs/rules.md): resources, conditions, ids, patterns and limits in full.
- [Commands and tools](../../../sdk/docs/commands-and-tools.md): what a command rule trusts.
- [Playbooks](../playbooks.md): composing modules and your own files.
