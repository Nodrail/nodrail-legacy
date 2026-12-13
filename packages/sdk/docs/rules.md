# Rules

This page is the reference for rule files: every field a rule can have, how resources and conditions match, and how files layer.

> Every rule file entry and field, with examples: [Rules](../../cli/docs/objects/rules.md), [Gates](../../cli/docs/objects/gates.md), [Budgets](../../cli/docs/objects/budgets.md), [Guards](../../cli/docs/objects/guards.md), [Run limits](../../cli/docs/objects/run-limits.md), [Path locks](../../cli/docs/objects/path-locks.md).

A rules file is a YAML list of `rule`, `list` and `macro` entries, plus `gate` and `budget` entries, which are described in [Runs, gates and budgets (preview)](runs.md). A `required_engine_version` entry says which engine level the file needs. Several files can be loaded in order, and later ones can change earlier ones.

> **Level 3 preview.** Gates and budgets use run history supplied by the integration and need engine 0.2.0 or later. The local quickstart uses level-2 rules and works with any public release.

```yaml
- required_engine_version: 1

- list: production_repositories
  items: [acme/payments, acme/infra]

- macro: large_amount
  condition:
    - { field: amount, op: gt, value: 1000 }

- rule: Never write production repositories
  desc: People change production themselves; agents never do.
  tool: github
  operation: issues.update
  resource: { kind: repository, list: production_repositories }
  effect: deny
  tags: [write]

- rule: Never refund large amounts
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - macro: large_amount
  effect: deny
```

## How a decision is made

A rule only allows or denies. Every matching rule counts, in any order, and deny beats allow. If no rule matches, the outcome is `none`, and whatever calls the engine must treat that as blocked. Nothing waits for a person: a denied call comes back to the agent with its reason, so it can change course or, for a [gate or budget](runs.md), meet what is missing and try again. Irreversible actions, such as deploying to production, merging to main or deleting data, are for people to do themselves; write rules that deny them to agents.

The hook ([`--unmatched`](cli.md)) denies `none` by default. With `unmatched: allow`, a call no rule covers goes to the host's own permissions, and so does every shell command the rules can't judge word by word: one run through a wrapper (`sudo`, `env`, `xargs`, `sh -c`), `git -C <dir>`, or one holding shell syntax (`$(…)`, `` `…` ``, `$VAR`, braces, `\`) is judged whole (a chain or pipe of simple commands is judged part by part), so a rule's `prefix` never allows it. No `prefix` allows a command judged whole, but a deny, a gate, a budget, a run limit or a loop guard on how it starts still holds: for `git push`, also `git push -u origin main`, `FOO=1 git push`, `(git push)`, `git push > log`, `/usr/bin/git push` and one holding something that looks like a secret. A line too long to read through is denied wherever a rule denies a command or a gate covers one. It also holds for a command that another one on the line runs: in `sh -c 'git push'` or `eval`, inside `$(…)` or backticks, and behind `sudo`, `env`, `command`, `xargs`, `timeout` and the like. Such a rule reads what the line says, so it doesn't see a command whose name or first words are put together as it runs, one written with options before the words the rule names, or one that a script, an alias or another program runs. Keep the default if those calls must be refused, or allow the exact commands you want.

Apart from the rules, the hook refuses any call that names a setup file (the policy, `nodrail.yaml`, the lock, the hook's settings, a host's folders), in every session. A shell word with a wildcard that matches a setup path on disk counts as naming it: in the project folder, where `*` matches `nodrail.yaml`, `ls *` and `grep -r foo *` are refused. Search with `rg foo .`, list with `ls`, or name a folder that holds no setup file (`grep -r foo src/*`).

## Rule fields

| Field                   | Meaning                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `rule`                  | Unique name                                                                                    |
| `effect`                | `allow` or `deny`                                                                              |
| `tool`, `operation`     | The action, such as `github` and `issues.update`                                               |
| `resource`              | `kind` plus one of the forms below                                                             |
| `command`               | Instead of `tool`, `operation` and `resource`. See [Commands and tools](commands-and-tools.md) |
| `condition`             | Conditions that must all hold                                                                  |
| `agent`, `installation` | Limit the rule to one agent, or one installation of it                                         |
| `expires`               | ISO time when the rule stops applying                                                          |
| `enabled`               | `false` switches the rule off                                                                  |
| `id`                    | Keeps the rule's identity if it is renamed                                                     |
| `title`                 | A display name, when two rules need to share one                                               |
| `desc`, `tags`          | For people reading the file                                                                    |

### Resources

| Form                                                  | Matches                                                        |
| ----------------------------------------------------- | -------------------------------------------------------------- |
| `{ kind: repository, match: any }`                    | Anything of that kind                                          |
| `{ kind: repository, match: exact, value: acme/app }` | That value only                                                |
| `{ kind: repository, match: prefix, value: acme/ }`   | Values starting with that text                                 |
| `{ kind: repository, list: names }`                   | One exact rule per list item. Add `match: prefix` for prefixes |

A prefix is literal text, so `acme/support` also matches `acme/support-extra`. End it with `/` when you mean a folder. File paths are in the machine's own form, so on Windows a folder is `C:\repo\src\`.

### Conditions

```yaml
- rule: Small refunds
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - { field: amount, op: lte, value: 1000 }
    - { field: currency, op: in, value: [USD, EUR] }
  effect: allow
```

Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `contains` and `matches`. `contains` tests whether an array has a value. `matches` tests a text, or any text in an array, against a pattern or a list of patterns (see [patterns](#patterns-matches)). `field` can reach into objects with dots.

Where a field lives depends on how the call was described. With `nodrail.run()` or `check()` it is the `params` you pass. A tool wrapped by `guard()` in [`@nodrail/sdk`](https://github.com/Nodrail/nodrail/tree/main/packages/sdk), or an MCP tool, carries its arguments under `input`, so the condition above reads `{ field: input.amount, op: lte, value: 1000 }`. File calls carry `path` and `path_parts`; see [Commands and tools](commands-and-tools.md).

An entry can also be `{ macro: name }`, or `{ field: currency, op: in, list: name }`.

`{ field: path_parts, op: contains, list: name }` matches when the array holds any item of the list. It compiles to one rule per item, so a rule can use it once. It needs `required_engine_version: 2`:

```yaml
- required_engine_version: 2

- list: secret_places
  items: [.env, .ssh, .aws]

- rule: Never read secrets
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  condition:
    - { field: path_parts, op: contains, list: secret_places }
  effect: deny
```

Conditions compare what the caller declares. A parameter that is missing or of the wrong type never helps an allow rule, while deny rules still apply. So `"5"` can't pass a rule that wants a number under 1000.

### Ids

Decisions name the rule that won by its id: `matchedRuleId` in a result, and the reason Claude Code shows. Without an `id`, the id is made from the name: lowercased, with anything but letters, digits, `_` and `-` turned into `-`, so `Never force push` is `never-force-push`. One rule can compile to several, and those get a suffix:

- A `command: { prefix: … }` rule is two: the exact command keeps the id, and the command with arguments adds `-args` (`never-force-push-args`).
- A rule over a list, or a condition with `contains` and a list, adds a short hash of each item.

Set `id` when other things refer to the rule, such as dashboards, tests or a reviewer's notes, so renaming it keeps the same id. Gates and budgets take `id` the same way.

## Lists and macros

A list is reusable values. A macro is reusable conditions, and can use other macros. They can be defined after the rules that use them. An empty list used by a rule is an error, so a list can't quietly remove a deny.

## Layering files

Files load in the order given, and a folder loads its `.yaml` and `.yml` files by name. To change something from an earlier file, use `override` and say how each field changes:

```yaml fragment
- list: production_repositories
  items: [acme/billing]
  override: { items: append }

- rule: Never refund large amounts
  effect: allow
  override: { effect: replace }

- rule: Small refunds
  enabled: false
  override: { enabled: replace }
```

Lists, conditions and tags can be appended to. Everything else is replaced. Gates layer the same way; a budget's fields can only be replaced.

Unlike Falco, redefining a name without `override` is an error, so a later file can't silently weaken a rule.

Conditions are structured YAML rather than an expression language, which makes them simple to validate and leaves nothing to inject into. There is no general `or`: write two rules, or use `contains` with a list.

## Loop guards

An agent that is stuck often makes the same call again and again: the same command with the same arguments, or the same failing call. A loop guard notices and denies the repeat, with a reason that names it, so the agent changes course. Nothing waits for a person.

```yaml
- required_engine_version: 6
- rule: Run commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- guard: Same call again and again
  id: no-repeats
  repeats: 5 # allows 5 identical calls in a row, denies the 6th
  tool: shell # optional; with operation, as rules match
  step_agent: dev # optional
  then: stop_run # optional; default deny
- guard: Failing call breaker
  id: breaker
  failures: 3 # after 3 identical failures in a row, the next identical call is denied
```

- Set exactly one of `repeats` or `failures`, a whole number from 2 to 100. `id`, `title`, `desc` and `enabled` work as they do for rules, and a later file changes a guard with `override` (replace only).
- **Identical** means the same call as Nodrail describes it: the same tool, operation, resource and parameters (for a shell call, the command and whether it runs in the background). Wording the host adds around the call does not count, such as the `description` and `timeout` Claude Code puts on each Bash call, so an agent that rewords a repeated `git status` is still caught. The call is compared by its SHA-256 digest (`input_sha256` in the run ledger); the input itself is never kept or sent.
- **In a row** means one agent's consecutive calls: a subagent's within its step, or `main` outside steps. Other agents' calls neither count nor break a streak. Denied attempts count too, so repeating a denied call keeps it denied.
- **`failures`** counts calls the host said failed: Claude Code's `PostToolUseFailure`, Copilot's `postToolUse` with a failed `resultType`. A success, or any other call by the same agent, closes the breaker. `nodrail apply` installs the outcome hooks whenever a policy has a `failures` guard, even without budgets. Codex has no failure event and its `PostToolUse` doesn't say whether a call failed, so no outcome is recorded there: a `failures` guard never trips on Codex, and never closes either. A `repeats` guard works on every host.
- `tool`, `operation` and `step_agent` narrow what a guard watches. Without them it watches every call.
- `then: stop_run` also [stops the run](runs.md#stopping-a-run): every later call in it is denied until a person resumes it. Without it, only the repeat is denied.

The reason names the repeat and what to do instead:

```text
Nodrail: guard no-repeats: shell ran with the same input 5 times in a row (limit 5). Change the approach or the input, then retry.
```

A guard with `then: stop_run` doesn't tell the agent to retry, since every call in the run is denied from then on. The call that trips it is told the run is stopped, and later calls get the stopped-run reason, which carries what the guard found:

```text
Nodrail: guard no-repeats: shell ran with the same input 5 times in a row (limit 5), so the run is stopped. A person can resume it in the console or with nodrail resume.
Nodrail: run acme/app/feature/login was stopped (guard): guard no-repeats: shell ran with the same input 5 times in a row (limit 5). A person can resume it in the console or with nodrail resume.
```

A guard only ever denies: it never allows what the rules didn't. It is judged with the run's history, under the run's lock, like gates and budgets, so two calls at once can't both slip past it. In watch mode a guard's deny is reported as `would_deny` and never stops a run.

Where a call is decided, its guards are judged:

- **By the hook** (local rules, or a connected folder that decides on the host): against the run ledger, as above.
- **By the control plane** (the marketplace plugin's client hook, or an SDK `authorize` call in a run): against the run's history there, when the call is submitted and again at its permit. Identical there means the same tool, operation, resource and parameters (the call's descriptor digest), from the same agent. A `failures` guard counts the outcomes the client reported for earlier identical calls. A `then: stop_run` guard stops the run in the control plane, and the denial reads `guard` in Activity. A call submitted without a run has no history, so no guard holds it.

Loop guards need engine level 6. A file that uses them compiles to document version 5, which older engines refuse instead of ignoring. A file that doesn't compiles exactly as before. The shared conformance cases are in [`tests/fixtures/conformance-guards.json`](../tests/fixtures/conformance-guards.json).

## Run limits and path locks

Several agents can work in one repository at once, each in its own run (a branch, or a session on the default branch). Two entries, at engine level 6, coordinate them through the control plane:

```yaml
- required_engine_version: 6

- contracts:
    keys: # declared once, usually in nodrail.yaml: see runs.md#keys
      issue:
        from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]

- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: project # project (the default) | environment
  mode: deny # deny (the default) | warn

- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue # a declared key, or brief.<field>
  missing: skip # skip (the default) | deny: refuse a call with no value

- path_lock: Migrations one run at a time
  id: migrations
  exclusive_paths: ["apps/web/src/server/db/migrations/**"]
```

- **`run_limit`** allows at most `max_active_runs` (1 to 1000) runs to be active at once in the enrolled project (`across: project`, the default) or in the whole environment. An installation enrolled for the whole environment, with no project, counts in the environment either way. A run takes a slot at its session's start or its first call, and keeps it while any of its sessions is active: each heartbeat (the session's start, each prompt, notice, stop and call) renews a 10-minute lease. The slot is given back when the run's last session ends, or when the lease runs out, and the run takes the same slot back when it resumes. A call of a run that finds the limit full is denied with `Nodrail: run limit <id>: <active> of <max> runs are active in <project|environment>. Wait for one to finish or end an idle session, then retry.` Nothing waits for a person: the agent changes course, and retrying works once a run ends (a limit with `wait`, below, may hold a call a few seconds first). A refused run does no work, so it isn't listed among the active runs. A limit published while runs are already at work counts them from its first check: a new run is refused while they fill it, and of those runs the first ones to have started go on, up to the limit, while the others are refused until one ends. Every call must name its run: one without a session id or a working folder (or whose git doesn't answer) is denied while the policy has a run limit.
- **`per`** counts per value: at most `max_active_runs` at once on each value of a [declared key](runs.md#keys) (`per: key.issue`) or of a field of a subagent's brief (`per: brief.customer_ref`). The key must be declared (`keys:` in nodrail.yaml, or a rule file's `contracts` entry), and at least one agent's brief must declare the field as a reported (`report: true`), unclassified scalar: a limit per anything else doesn't compile. `count` says what is counted, and is usually left to `per`: `per: key.<name>` counts live sessions, so a second session on the same value is refused even on the same branch; `per: brief.<field>` counts subagent dispatches, since only a dispatch has a brief; no `per` counts runs. Set `count: runs`, `sessions` or `dispatches` to count something else per key value, or without `per`. A call with no value for `per` isn't counted (`missing: skip`, the default); with `missing: deny` it is refused, saying where a value comes from. A dispatch to an agent whose brief doesn't declare the field has no value; another agent's brief may use the same name for a classified or unreported field of its own only with `missing: skip`. A call of another session that finds the value full is denied with `Nodrail: run limit <id>: <active> of <max> <live sessions|subagent dispatches> with <per> <value> are active in <project|environment>; the oldest is run <key>'s, last active <n> min ago. Stop that run in the console or end its session; else its lease runs out <n> min from now if it stays quiet. Then retry.` A limit per brief field can only use a field the team already reports: `report: true` on it in the brief's shape is the opt-in that lets its value leave the machine, in reports and here. A connected hook sends it to the control plane as the sha256 of the value rather than the value, which the control plane keeps salted by workspace; a digest is not a secret, since a short value's digest can be guessed, so report only a field whose value you would report anyway. The reason names the value only on the machine. The run named is the oldest holder, shown as runs are shown to others (below); without a control plane the reason says `Stop that run (nodrail stop <key> --reason <why>)`, and names the holder's short session ref. Stopping that run frees its values at once, and so does its session's end. A session refused for a value it moved to gives back the value it held before, and a session whose run has another value (or none) gives back the old one at once. The control plane only sees keys declared `share: cloud`: in a connected project, a limit per a key kept local finds no value, so declare the key `share: cloud` there.

  A dispatch is a subagent started by its tool: `Agent` or `Task` on Claude Code, `spawn_agent` or `collaborationspawn_agent` on Codex. A subagent started any other way, such as through an MCP tool or a script, isn't one. Only a synchronous Claude Code `Agent` or `Task` call with a tool call id can be counted, since only its end is seen: a background dispatch on Claude Code is refused by a limit that counts dispatches (or reported as uncounted in `mode: warn`). On another host no dispatch can be counted, so there the limit only warns at each dispatch, whatever its `mode`. `plan` says so where a project also runs Claude Code, which keeps the limit's `deny`, and refuses a limit that doesn't warn when no runtime of the project can count it. A dispatch counts from its `PreToolUse` until its matching `PostToolUse` or `PostToolUseFailure`, or until the hook denies it. A synchronous dispatch never outlives the turn that made it, so the end of that turn gives back whatever the session still holds: its `Stop` (a dispatch the person rejected at the permission prompt, or one another hook denied), its next `UserPromptSubmit` (a turn interrupted with Esc fires no `Stop`; a prompt typed while the turn runs is queued and only taken in once its tool calls have returned), its `SessionEnd`, or its resume in a new process (`SessionStart` with `source: resume`). A `Stop` that carries `agent_id` is a subagent's, and gives back nothing. A dispatch the person moves to the background while it runs outlives its turn, so it loses its place at that turn's end and runs on uncounted.

  The limit per brief field is cooperative: the value is written by the agent that dispatches, in its prompt. Nodrail checks that the value follows the brief's contract, not that it is true, so an agent that writes a different customer gets a different place. Use it to keep well-behaved agents from colliding, not to contain an adversarial one.

- **`count: calls`** (engine level 12) holds a slot for each tool call the limit's matcher covers, from its `PreToolUse` to its `PostToolUse` or `PostToolUseFailure`. The matcher is a rule's fields, compiled by the rule compiler: `command`, or `tool`, `operation` and `resource`, with `condition`. It matches as a deny rule would, so a call missing a parameter a condition reads still holds a slot, and a chain holds one when any of its commands matches. With `per: key.<name>` it counts per key value. On Claude Code, a call's turn ending (as for a dispatch, above) gives its slot back too, but a main agent's turn ends only its own calls: a subagent's are given back by their outcomes or its stop (`SubagentStop`), as a background subagent works on past the turn. A call whose outcome never comes holds its slot for 10 minutes from its start, never renewed. A background call (`run_in_background: true`, or a command a lone `&` sends to the background) or a call with no tool call id can't be counted, so it is refused (or warned of with `mode: warn`). Without a control plane the hook counts it on the machine, across the project or the machine, and refuses the calls a limit `across: environment` matches. In a project connected with `decide: cloud` the control plane counts it across the project or the environment: the hook sends the ids of the limits a call matches and hashes of its call, session and subagent, never what it runs, and denies a matching call the answer doesn't name as counted. No control plane that doesn't list `limit.calls` is given one. Copilot's hooks report no end of a turn or a session, so there a call's slot ends with its outcome, its subagent's stop or its 10 minutes. On Codex a command can outlive its turn, so neither a turn's end nor a subagent's stop gives a slot back: it ends with the call's own outcome (a command's exit, whatever its code) or after its 10 minutes. Codex reports no outcome for a call that is rejected, interrupted or can't start, or for a command that ends after its turn while the agent isn't waiting for it. A full limit denies with `Nodrail: run limit <id>: <active> of <max> calls are active in project; the oldest is session <ref>'s, last active <n> ago. It is given back when that call finishes or, on Claude Code, its session's turn ends; else its lease runs out <n> min from now. Then retry.`

- **`across: machine`** (engine level 12) counts in every clone and worktree of the repository on this machine, whatever `count` says (runs too: a run's sessions here). The repository is named by the first root commit of what is checked out, so no remote setting moves it (before the first commit, by its origin's host/owner/name, case ignored on GitHub, GitLab and Bitbucket, else by its git folder); a fork shares its upstream's store, and an orphan branch counts in another, and its leases are kept in `~/.nodrail/leases/<digest>/leases.json`, the same store as a clone's, under the setup guard's protection: no agent command may write under `~/.nodrail/leases`, by any wildcard. A call refused there, or by a store that can't be read, gives back what the same call took in the other store, so a refused call holds nothing anywhere. `nodrail stop` gives back the stopped run's leases in both stores. A store that can't be read refuses every call it counts; outside a Git repository the limit can't name its repository, so it refuses too. In a project connected with `decide: cloud` the hook still counts it here, before it asks the control plane to count the call, so a call this machine refuses takes no place there.

- **`wait`** (engine level 12 or 13, 1 to 10 seconds) holds a call that finds the limit full while another call holds its slot. The hook looks again every 250 ms, before it takes the run's lock and without the lease stores' locks, so a waiting call stalls no other event of its run and holds nothing; only when every store it counts in looks free does it ask for a fresh admission under their locks. The whole gate keeps to the wait plus 1 s, lock waits included, and at most half a second more to record the wait as [`run.waited`](runs.md#calls-that-waited-for-a-slot). A slot freed within the time lets the call in; otherwise it is denied with the holder as the last look saw it, how long it waited, and when to retry: [an estimate](../../cli/docs/objects/run-limits.md#when-to-retry) from how long the last calls under the limit took, or, with fewer than 3 that ran as long as the holder has, that it isn't known. A call refused by several limits waits for the least `wait` among them, and not at all when one of them doesn't wait. Only a limit that denies may wait. One only a control plane can count (`across: environment`, or runs across the project) needs engine level 13 to. In a project connected with `decide: cloud`, a limit the control plane counts waits for a slot there: the hook repeats the access check every 1 to 2 seconds, at random, holding nothing between two of them, and stops 4.5 s before its own 15 s are over. A denial then says when the first call's lease ends, at the latest. [The details](../../cli/docs/objects/run-limits.md#a-wait-in-a-connected-project). Nothing waits for a person.

- **Leases.** Everything a limit counts holds its place on a lease that each sign of life of its session (its calls and its subagents' calls, prompts, notices and stops) renews, at most once a minute. A session's lease runs out 10 minutes after the last one, so a session that stays silent longer (a permission prompt left waiting, a long shell command, a laptop asleep) loses its place while it still works. A dispatch's runs out an hour after it: a dispatch ends at its outcome or its session's turn, so its lease only frees what a crash left, and one long tool call or permission prompt inside a live dispatch doesn't free its place. A counted call's runs out 10 minutes after the call started, and nothing renews it. All are the same on the machine and in the control plane.

- **`mode: warn`** turns a run limit into a warning: a call that would be refused goes ahead, and the hook writes the same reason, starting `Nodrail: warning:` and ending `This call goes ahead: the limit only warns.`, to its error output (and, at a session's start, into the session's context). A run, session or dispatch let in by a warning is active, and counts, behind those ahead of it: it is warned on each call while they fill the limit, and goes on unwarned once one of them ends. Use it to see how a limit would hold before it denies anything.
- **`path_lock`** lets only one active run change the files its `exclusive_paths` globs match, in one repository: the enrolled project's, or for an installation enrolled for the whole environment, the repository the change is in. The globs are repository-relative, with `*`, `?`, `[...]`, braces and `**` for any depth, matched by the hook on the machine. The first run whose allowed Edit, Write, MultiEdit, NotebookEdit or `apply_patch` touches a matching path takes the lock, and holds it while it is active; another run's change to those files is denied with `Nodrail: path lock <id> is held by run <key>. Work on other files until that run ends, then retry.` A path lock is checked after the rules, gates and budgets: a call they deny is denied for their reason, and takes no lock and records no touch. A run holds a lock, and counts a touch, only for a change it made or is still about to make: the hook tells them before the host runs the change, and takes them back if the change never happens: when the host reports the call failed (PostToolUseFailure), when the hook itself denies it, and at the end of the turn (Stop or SessionEnd) for a call the host never ran, such as one Claude Code's own permissions refused. A lock the run already held for an earlier change stays held.

Only lock ids, run keys, and sha256 digests of session ids, of repository-relative paths and of the repository (its origin's host/owner/name, or its git folder when it has no remote) go to the control plane, never a path, a remote or a file's content. A run is named to others (the holder of a lock, the Live view) by its key only when the key names a branch or a run set with `NODRAIL_RUN`; a run on the default branch, whose key is made of the session id, is named by its digest. The control plane also counts which active runs changed the same files of the same repository, by digest, and the console's Activity → Live view shows the active runs, which ones conflict, and a suggested merge order: fewest overlaps first, then the oldest.

A session is idle when it has gone without a tool call for longer than its environment's idle threshold, and spends nothing meanwhile: with agent usage telemetry on ([telemetry](../../cli/docs/telemetry.md)), a session whose measured usage shows new tokens since its last tool call (an `api_request` event, or a delta counter) is still working, not idle. Nothing has to report it: the Live view, `GET /api/v1/runs/active` and run summaries work it out from the time of the last tool call whenever they are read, and the next tool call ends it. The threshold is 5 minutes unless changed with `PATCH /api/v1/environments/{slug}` (`idleAfterSeconds`, 60 to 540, scope `workspace:settings`); there is no console or CLI setting for it yet. A session with no heartbeat at all for 10 minutes is no longer active: its lease ran out, and its run's slot is free. That is why the threshold stays under 10 minutes: a session that ends a turn and then goes quiet sends no more heartbeats, so it reads idle from the threshold until its lease runs out.

Both entries count runs on every machine (except a limit `across: machine`), so only a project connected to a control plane (`connect.decide: cloud`) enforces them. Without one, the hook denies every call a run limit covers and every change a path lock covers with `run limits and path locks are enforced only on a control-plane-managed connection`, and `nodrail plan` refuses to activate them. Two kinds work without one:

- **A limit across the project that counts sessions, dispatches or calls** (any `per: key.<name>`, shared or not, `per: brief.<field>`, and `count: calls`) is kept on the machine. Its leases are in one file of the repository's Nodrail folder, `.git/nodrail/leases.json` (never committed, shared by every worktree of the clone), each holding the limit's id, the sha256 of the value (the value itself is never written), the hash of the session, its run key, the dispatch's call when it holds one, and when it started and was last seen. A renewal with nothing due reads the file without its lock; any change is made under the lock and written whole (a temporary file, then a rename). A lease that would still hold for more than two leases (written by a clock far ahead, or read after this one went back) holds nothing, so no clock keeps a value held for good, and a run stopped with `nodrail stop` lets go of its values. Leases an earlier nodrail kept (`.git/nodrail/leases/key-*.json`, `dispatch-leases.json`) are carried into the store the first time it is changed, then deleted. A store that can't be read refuses every call it counts, naming the file: delete it to start afresh. `nodrail leases list` shows the leases held in the clone, and once you have checked that a session ended, `nodrail leases release <ref> --confirm-ended` frees what it holds at once. The count is this clone's sessions only: another machine, or another clone, isn't seen. On Codex, which runs no hook as a session ends, a lease runs out on its own.
- **A limit with `mode: warn`** that counts runs, or counts across the environment, denies nothing: each call it covers is told `Nodrail: warning: run limit <id> isn't counted here: ...` on the hook's error output.

Ids share one namespace with rules, gates, budgets and loop guards. A file with either entry compiles to a version 5 document, which engines before level 6 refuse; an engine that doesn't know `per`, `count`, `missing`, `keys` or `mode` refuses the document too.

## Telemetry budgets

A telemetry budget, at engine level 6, limits what the agents' own usage telemetry measured: the provider's cost, in US cents, or tokens by type and model. Claude Code sends that telemetry once `nodrail apply` turns it on for a connected project ([agent usage telemetry](../../cli/docs/telemetry.md)). It is the only kind of budget in US dollars: a budget on what agents report about their own spend stays limited as described in [budgets](runs.md#budgets).

```yaml
- required_engine_version: 6
- budget: Run spend
  id: run-spend
  spend: { source: telemetry } # USD, in cents
  unit: usd_cents
  limit: 2000
  per: run
  across: run # run | environment | person
  models:
    - { model: "claude-opus-*", deny_subagents_at_percent: 50 }
- budget: Opus output per person per day
  id: opus-output
  tokens: { source: telemetry, types: [output], model: "claude-opus-*" }
  limit: 2000000
  per: day
  timezone: Europe/Madrid
  across: person
```

- `spend` counts the measured cost in `usd_cents`; `tokens` counts the measured tokens of `types` (`input`, `output`, `cacheRead`, `cacheCreation`; all four by default). Either can be narrowed to one `model`, a name or a glob with `*`.
- `per` is `run` or `day` (with its IANA `timezone`); telemetry knows no steps, so `per: step` is refused. `across` is `run`, `environment` or `person`.
- Every budget is one general form: a count or a `sum` of a path, over a window (`per`: `step`, `run` or `day`), for each value of a partition (`across`: one run, the environment, or each person), as a run limit counts per value of its `per:`. `spend` and `tokens` here sum what telemetry measured; `tool_calls`, `tokens` and `usd` on [agent-reported budgets](runs.md#budgets) count calls and sum the steps' `usage.tokens` and `usage.usd`; [numeric budgets](../../cli/docs/budgets.md) count an operation's calls or sum a path of its input or result. Those released names stay as they are, as shortcuts for that form.
- Once a budget is used up, every further call it covers is denied: `Nodrail: budget run-spend used $20.13 of $20.00 this run (measured by telemetry, about a minute behind). Further work in this run is denied.` Telemetry arrives about a minute after the requests it measures, so a budget stops further work; it can't cap the request that crosses it. Its label is **Measured spend · stops further work**.
- A `models` lever denies starting a subagent whose declared model matches `model` once the budget has used `deny_subagents_at_percent` of its limit: `Nodrail: budget run-spend is past 50 %: subagents on claude-opus-* are denied; start it on another model.` The main agent and subagents already running go on until the budget is used up.

Only the control plane counts measured usage, so a hook enforces telemetry budgets only on a project connected to one (`connect.decide: cloud`). Without one, the hook denies every call they cover and `nodrail plan` refuses to activate them. A file with a telemetry budget compiles to a version 5 document, whose `limits` hold it with source `telemetry`. How the hook asks where they stand, and what it sends: [telemetry budgets](../../cli/docs/budgets.md#telemetry-budgets).

## Patterns: `matches`

`{ field: words, op: matches, value: "*:*" }` holds when any item of the field (or the field itself, for a text) fits the pattern. `value` is one pattern or a list of up to 50, and `{ field: words, op: matches, list: name }` reads them from a list, as one condition (any word against any pattern), so a rule can use it more than once. A pattern has `*` (any run of characters, or none), `?` (one character) and `[…]` (one of a set, `[!…]` none of it, `a-z` a range); every other character, case included, stands for itself. It is matched in time proportional to both lengths, never by a regular expression. It needs `required_engine_version: 8`, so an older engine refuses the file rather than ignore the condition.

For a shell command (`tool: shell`, `operation: command.run`), the field `words` is the command's words, as its program gets them: quotes joined, a wrapper such as `nohup` or `rtk` taken off. The engine reads them from the command itself, whatever a caller sends as `words`, and each part of a chain gets its own. A rule on a command's start (`command: { prefix: … }`) then judges a word anywhere after it, such as an option given last:

```yaml
- required_engine_version: 8

- list: never_push_words
  items: ["-*", "+*", "*:*", main, master]

- rule: Push nothing but a named branch
  command: { prefix: git push }
  condition:
    - { field: words, op: matches, list: never_push_words }
  effect: deny
```

That denies `git push origin feat --force`, `git push origin feat:main` and `git push origin -d main`, and leaves `git push origin feat`. A rule reads the words, not what the program does with them: a program that takes its options in a form no pattern names, or a remote that does more than the words say, is outside it.

## Limits

500 compiled rules, 20 conditions per rule, 1 MB per file. YAML aliases are limited, and duplicate keys are errors. Gates and budgets have [their own limits (preview)](runs.md#limits).

Files declare the engine level they need with `required_engine_version`. A file that needs a newer engine is refused. Level 1 is the base format, level 2 adds `contains` with a list, and level 3 adds gates and budgets and describes starting a subagent as an `agent` resource. Levels 4 and 5 add declared contracts, numeric budgets and evidence ([contracts](contracts.md)). Level 6 adds [loop guards](#loop-guards), up to 50 per policy, [run limits and path locks](#run-limits-and-path-locks), up to 20 of each, and [telemetry budgets](#telemetry-budgets). Level 7 adds requirements with only `where` and receipts with no verdict role. Level 8 adds [`op: matches`](#patterns-matches). Level 9 adds remote connections, asked for by a project's lock. Level 10 adds `queries` entries and gate requirements on a saved query, evidence about a key (`subject: key.<name>`), and `max_age` and `count` on an evidence requirement. Level 13 takes `sign_in: host` on a connection and those three on `externally-verified` evidence, which the control plane holds and judges. See [Versions (preview)](runs.md#versions) for how this relates to the compiled document's version.
