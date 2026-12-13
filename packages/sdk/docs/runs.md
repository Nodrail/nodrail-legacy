# Runs, gates and budgets

> **Preview reference.** Gates and budgets require engine feature level 3, which engine 0.2.0 and later support. The local policy quickstart works without them.

This page covers gates, budgets and receipts: rules that depend on what already happened in a piece of work, how the Claude Code hook records that history, and how to test it.

A rule decides one action on its own. A gate decides an action given what has already happened in the same piece of work: "don't open the pull request until QA passed after the last code change". A budget limits how much an agent may do: "a builder step may make 60 tool calls".

Both are entries in the same rules files as rules, and need engine level 3 (see [Versions](#versions)). The engine stays a pure function: you pass the run's history with each decision, and it never reads files, clocks or networks to find it.

## Words

| Word    | Meaning                                                                                                  |
| ------- | -------------------------------------------------------------------------------------------------------- |
| Run     | One piece of work, named by a key your integration chooses: a branch, a session, or `NODRAIL_RUN`.       |
| Step    | One agent working inside a run, from start to finish. Steps are named by agent: `dev`, `qa`, `reviewer`. |
| Receipt | What an agent reports when its step ends: a verdict, findings, and usage it reports.                     |
| Action  | A decided tool call, recorded in the run with the step and agent that made it.                           |

Agent names in a run are the names of the steps (for Claude Code, the subagent type), not the Nodrail agent a rule's `agent:` field selects. Actions outside any step are agent `main`.

## Gates

```yaml
- required_engine_version: 3

- list: builders
  items: [dev, infra]

- rule: Dispatch subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow

- gate: Review before the pull request
  id: review-before-pr
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: exact, value: github }
  requires:
    - { agent: qa, verdict: pass, since: { list: builders } }
    - {
        agent: reviewer,
        verdict: [ship, ship_with_debt],
        since: { list: builders },
      }
```

A gate matches exactly as a rule with the same fields would: `tool`, `operation` and `resource`, or `command`, plus `condition`, `agent`, `installation`, `expires` and `enabled`. Like a rule, it is named in decisions by its `id`, or by an id made from its name when it has none (see [Ids](rules.md#ids)). Instead of `effect` it has:

- `requires`: one or more requirements, all of which must be met.
  - `agent`: the step that must have finished.
  - `verdict`: one verdict or a list. Any of them meets it. Optional with a declared receipt, whose `where:` can decide alone (see [Contracts](contracts.md#s01-receipts)).
  - `since` (optional): an agent, a list of agents, or `{ list: <name> }`. The step must have started and finished after the latest work: anything these agents did (started, acted or finished), and any [change](#what-counts-as-a-change) by another agent than the one required. Without `since`, any time in the run counts.
- `otherwise` (optional): `deny`, the only value and the default, applied while a requirement is unmet.

A requirement is one general form: conditions on the agent's last finished step, read as the step's record, the same record [`nodrail runs query`](../../cli/docs/cli.md#querying-steps) and `query_steps` read. On it, `verdict` is the word the receipt's verdict role holds and `value.<path>` is a declared receipt's value. With a declared receipt, `where:` puts conditions on the receipt's own paths (see [Contracts](contracts.md#s01-receipts)). Both compile to conditions on that record, which `requirementWhere` from `@nodrail/sdk` returns: `verdict: [pass]` compiles to `{ path: ["verdict"], op: "in", values: ["pass"] }`, and `where: { status: done }` to `{ path: ["value", "status"], op: "eq", value: "done" }`. A requirement without `verdict` has only its `where` conditions. The hook and the control plane check them the same way.

What a gate does:

1. **It never allows.** Met, it adds nothing, and your rules decide as usual. Unmet, it denies as if it were a matching deny rule, and the reason says what is missing, so the agent can get it done (run QA, get the review) and try again. Nothing waits for a person.
2. **No history means unmet.** With no run, a step that reported no verdict, or a verdict not in the list, the gate holds. So does a step whose start wasn't recorded.
3. **A builder still running counts as the latest work.** So does any action it took.
4. **The step must cover all of the work.** A QA step that started before the last build action and finished after it saw only part of the build, so it doesn't count.
5. **The latest step decides.** Only the agent's latest finished step counts, per revision when the requirement has `subject: revision`. A later step that fails, reports another verdict or ends with an invalid receipt closes a gate an earlier step opened, with no work between.
6. **It never weakens the rules.** The rules decide first. An unmet gate can only make that stricter.

### What counts as a change

With `since`, the main agent, a general-purpose helper or any agent not in the list can also change the work after QA passed. Their changes count as work too. Agents the gate itself waits for are checking the work, so only their file edits count: a reviewer running the tests undoes nothing, a reviewer editing a file undoes an earlier QA pass, and no agent's changes undo its own requirement.

A change is:

- a file written, edited, patched or deleted, and a notebook edited;
- a shell command, except the read-only pack's look-around commands: `cd`, `ls`, `git status` and `git log` with any arguments, and `pwd`, `git branch`, `git diff` and `git diff --staged` as written.

Starting a subagent, reads, searches, web and MCP tools are not changes. `git push` is: a second push after the reviewed one needs a new review. An action that was denied changed nothing, so only actions that went ahead count. The local hook and `nodrail-policy test` record this with each action as `change: true`; the control plane works it out from the action with the same function, `isChange()` from `@nodrail/sdk`. An action recorded without `change`, as before engine level 3, is not a change.

Gating the `github` dispatch does not stop the main agent running `git push` itself. Gate the command too:

```yaml
- required_engine_version: 3

- gate: Review before a push
  command: { prefix: git push }
  requires:
    - { agent: reviewer, verdict: [ship, ship_with_debt], since: [dev, infra] }
  otherwise: deny
```

A command gate follows command-rule matching: `git push` covers `git push origin main` but not `git pushy`, and it holds inside `git add . && git push`.

## Budgets

```yaml
- required_engine_version: 3

- budget: Builder step
  step_agent: dev
  per: step
  tool_calls: 60
  warn_at: 40

- budget: Run spend
  per: run
  usd: 20
  otherwise: deny
```

- `per`: `step` or `run`.
- One limit: `tool_calls`, `tokens` or `usd`. Use one budget per limit.
- `step_agent` (optional): only that agent's steps. Without it, every agent.
- `warn_at` (optional): from this amount, decisions carry a warning and nothing else changes. Must be below the limit.
- `otherwise` (optional): `deny`, the only value and the default, applied to every action the budget covers once it is used up, and to every action it covers that has no run to count in. The reason says which budget is used up.
- `id`, `title`, `desc` and `enabled` work as they do for rules.

How it counts:

- A budget is one general form: a count or a `sum` of a path, over a window (`per`), for one partition. `tool_calls`, `tokens` and `usd` are the released shortcuts for it. `tool_calls` counts the actions recorded in the step or run, plus the one being decided. A limit of 60 allows the 60th call and holds the 61st.
- `tokens` and `usd` are `sum: usage.tokens` and `sum: usage.usd` over the finished steps' records, the same paths the step query sums with `sum(usage.usd)`. That is the usage the steps reported. They are known only when a step ends, so they can be limited per run, not per step. Such a budget is used up when the total reaches the limit.
- Actions outside any step (agent `main`) count as one step that lasts the whole run.
- What an agent reports, the engine trusts. A budget on `usd` limits the spend agents report, not your provider's bill. To limit what the provider measured, use a [telemetry budget](rules.md#telemetry-budgets) (engine level 6) on a connected project.
- With no run, there is nothing to count against, so a budget that covers the action applies its `otherwise`, as a gate with no history holds. The decision says `Budget run-spend needs a run to count USD, and this action has none.` Without a run, an action is the main agent's, so a budget with `step_agent` doesn't cover it.
- Like a gate, a budget never weakens the rules: when no rule matches, the action stays blocked.

## Receipts

An agent ends its step with a fenced block, as the last thing in its final message:

````markdown
QA finished: 14 checks, one finding.

```nodrail-receipt
verdict: pass
findings: [flaky-test]
```
````

A receipt with no declared contract is read with the default shape, which Nodrail ships as data (`DEFAULT_RECEIPT` from `@nodrail/sdk/receipts`), not as special cases in the engine. It declares `verdict` (a word, with the verdict role), `findings` (words, with the findings role) and `tokens` and `usd` (numbers of at least 0, with the usage role). A gate, a budget and the step query read those roles through the same paths as a declared contract's.

Only the end of the message is read (the last 16 KB), and a block longer than 8 KB, fences included, is no receipt; the control plane takes the same 8 KB. `verdict` and each finding are lowercased, spaces become `_`, and they must be short words: up to 32 characters of `a-z`, `0-9`, `_` and `-`, starting with a letter or digit. A finding that isn't one is dropped; a verdict that isn't one leaves the step with no verdict. `tokens` and `usd` are optional numbers. A receipt followed by more text is treated as a quote and ignored, and so is any `agent` field: who ran comes from what the integration saw dispatched, not from what the agent wrote. Read one with `parseReceipt()` from `@nodrail/sdk/receipts`.

Any key the default shape doesn't declare is the agent's note: the reader ignores it, and nothing keeps it. To record more, such as why, in the agent's own words, declare a receipt contract with those fields ([S01 receipts](contracts.md#s01-receipts)); `reason` and `lesson` are ordinary text fields there, with nothing special about their names:

```yaml contracts
nodrail.yaml:
  shapes:
    qa-result:
      properties:
        verdict: { values: [pass, fail], role: verdict }
        reason: { type: string, max: 1000, share: cloud }
        lesson: { type: string, max: 300, optional: true }
  receipts:
    qa: { shape: qa-result }
```

The local run ledger keeps a declared receipt's whole value with the step, and `nodrail runs query --list` and the MCP `query_steps` tool (`source: local`, with `list`) list it, so an MCP client you start can read it.

### What leaves the machine

A hook from this release never sends a receipt block as written: the connected hook (`connect: { decide: cloud }`) and the `@nodrail/sdk/hooks` Cloud hook read it here and send that reading. The Cloud hook reads a declared receipt with the contract `nodrail apply` wrote to `.nodrail/contracts.json`:

| Receipt                     | Sent                                                                                                                    | Kept here only                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Default shape (no contract) | `verdict`, `findings`, `tokens`, `usd`                                                                                  | every other key, the text around the block                                                                  |
| Declared contract           | The reading's state and contract digest; issues by declared path and code; for a valid receipt what its contract shares | Every value the contract keeps local (free text, unless it says `share: cloud`), and every classified value |

Each property's `share` says whether it leaves: free text is local and every other value shared unless the property, its object or its shape says otherwise ([What leaves the machine](contracts.md#what-leaves-the-machine-share)). Shared text is redacted with the redactor decision reports use (tokens, keys, credentials in URLs and headers become `[redacted]`), then capped at 500 characters a field and 2 KB a value; text past the cap is cut with `…`. The control plane applies the same rule before it keeps anything, however the receipt arrived, so a hook that sends more still has it dropped. `nodrail apply` is recommended, not required: without the agent's contract in `.nodrail/contracts.json`, the Cloud hook asks the control plane for it (`GET /api/v1/runtime/receipt-contract`), keeps a copy in Nodrail's own folder (the git directory, else `~/.nodrail`; one per Cloud and credential, so projects and environments never share one), and reads the receipt with it. An enrolled installation reads `.nodrail/contracts.json` instead: Cloud answers it `NOT_FOUND`, since its policy is pinned by digest. The copy only says how to read: the control plane pins the digest and checks the value again, so a changed copy can't make a receipt count. When the control plane says the hook read a receipt with an out-of-date contract, the hook asks for the current one and sends the receipt again, which replaces it (when the agent has no contract any more, the copy goes and the receipt is sent as a fixed one); meanwhile the step shows "contract out of date" and its verdict counts for nothing. When it was the project's `.nodrail/contracts.json` that was out of date, the person is told to run `nodrail apply`, even once the resend counts. If the control plane can't be asked, a fixed reading goes (verdict, findings and usage) and the person is told on screen. If the hook's receipt checker can't load, a fixed receipt in the plain forms above is still read for its verdict, findings and usage by the hook itself (anything it can't be sure it reads as the parser does goes with nothing read), and a declared one goes with nothing read. Telemetry spans (`telemetry.traces.receipts: true`) carry a receipt's projection under the same rule, without any free text, even text that says `share: cloud`: a telemetry endpoint may not be Nodrail's. A verdict, findings or usage whose property says `share: local` stays here on every path: the step goes without it, and the control plane counts no verdict for it.

### What the control plane reads

The connected hook's decision sender asks the control plane what it reads (`GET /api/v1/runtime/capabilities`) and keeps the answer for an hour beside its queue, in Nodrail's own folder (`capabilities.json`). It sends each decision and step in that form: a run's shared `keys` only to a server that lists `run.keys`, and a declared receipt `checked` only to one that lists `receipt.checked` (to any other, the step goes with its verdict, findings and usage, each only when the contract shares it). A server without the route (404) is taken to read what every server since `@nodrail/sdk` 0.12.0 reads, so it gets neither. Any other answer, such as a 401, a 403 or one without a list of features, says nothing: the queue stays for the next sender. When the server refuses a request for its input (`INVALID_INPUT`), the sender forgets the kept answer and asks again, once a send: if the server now reads less, as after a rollback, what it refused goes again in that form; otherwise the refusal is counted and final. An upgraded server may get the older form for up to an hour, until the kept answer runs out.

In Claude Code, tell each subagent to end with a receipt in its definition. For a subagent defined in `.claude/agents/qa.md`, add this at the end of the file:

````markdown
When you finish, end your final message with a `nodrail-receipt` block whose
`verdict` is `pass` or `fail`, and write nothing after it:

```nodrail-receipt
verdict: pass
findings: []
```
````

A reviewer usually compares the branch with `main`. The `repo-work` pack allows `git diff` only as written, because other arguments can write a file (`--output`) or read outside the project (`--no-index`), so allow the comparison you expect by name:

```yaml fragment
- rule: Compare with main
  command: git diff main
  effect: allow
```

The subagent's type, the `name` in the file's front matter, is the agent name gates and budgets use: `qa` here. A subagent that doesn't end with a receipt finishes with no verdict, so a gate waiting for it stays closed.

### Does the receipt cover the current commit?

A run gate checks the steps supplied by the integration. To require QA on the exact Git revision you plan to merge, the integration also needs to identify the reviewed commit.

In Nodrail’s **GitHub merge check pilot**, an adapter checked the repository, PR, base SHA and head SHA before supplying QA evidence to the engine. A new head needed its own receipt even when only whitespace changed. The target branch required the status the adapter posted. [Read the pilot case study](https://nodrail.com/guides/github-merge-check-ai-agent-qa) · [Inspect PR #11](https://github.com/Nodrail/agent-plugins/pull/11).

## Which agents can use them

Gates and budgets don't depend on the model or its provider: Nodrail sees tool calls, not the model. What differs is how much of the run each integration records for you.

| Integration                                                                                                      | Run                           | Steps and receipts                                                                        | Per-step budgets | Gates on another agent's step |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------- | ---------------- | ----------------------------- |
| Claude Code, local hook (`nodrail-policy hook`)                                                                  | Automatic                     | Automatic, from subagents                                                                 | Yes              | Yes                           |
| Claude Code, Nodrail plugin (control plane)                                                                      | Automatic                     | Automatic, from subagents                                                                 | Yes              | Yes                           |
| TypeScript SDK (`@nodrail/sdk`), with any framework: OpenAI Agents, Vercel AI SDK, LangChain, MCP, your own loop | `run` option or `NODRAIL_RUN` | Wrap each agent's work in `nodrail.step()`                                                | Yes              | Yes                           |
| Codex, local hook or Nodrail plugin                                                                              | Automatic                     | Automatic, from the agents `spawn_agent` starts, once their hooks are trusted in `/hooks` | Yes              | Yes                           |
| [Host API](https://nodrail.com/docs/runtime-api) (any language)                                                  | `run` on each intent          | `POST /api/v1/runtime/steps`                                                              | Yes              | Yes                           |
| This engine as a library                                                                                         | Pass `run` to `simulate()`    | You keep the history, with `change` on actions                                            | Yes              | Yes                           |

On the control plane, a run belongs to the installation that reports it: another installation using the same key gets a run of its own, and can't record steps in yours. With Codex (0.169 or later), each agent `spawn_agent` starts is a step: Codex runs `SubagentStart` as it starts and `SubagentStop` at the end of each of its turns, with the child's thread id and the type it was spawned as, and names it on each of its calls. Its receipt is read from the turn's final message; a later turn (the agent given more work) is a new step, `<id>#<n>`, so the latest turn decides, as a resumed subagent does on Claude Code. It starts at the child's own `UserPromptSubmit` for the turn, or at the parent's `send_input`, `followup_task` or `resume_agent` naming the child's thread id, if the child did nothing since its last turn finished (once it has, a turn no hook saw is running, and the input joins it). `send_message` only queues a message and starts no turn: it is governed like the others but opens no step. A turn started by a message between agents runs no hook, so its finish counts only if no other agent did anything and nothing changed since the child last finished, and otherwise it has no start and meets no gate. This is the local hook's; with the Nodrail plugin and Cloud the first turn's receipt is kept for now, so put `since:` on gates that check another agent's work. Codex's own internal agents (reviews, memory) are no steps. Changes count as work in every integration: the local hook and `nodrail-policy test` record them, and the control plane works them out from each action it decides.

## Claude Code

`nodrail-policy hook` keeps a run ledger when your rules have a gate or a budget. Rules without them never read or write it. Add the step events next to `PreToolUse`, and don't exclude `Agent` from the matcher, because starting a subagent is what a dispatch gate decides:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "nodrail-policy hook /path/to/rules.yaml",
            "onFailure": "block"
          }
        ]
      }
    ],
    "SubagentStart": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "nodrail-policy hook /path/to/rules.yaml"
          }
        ]
      }
    ],
    "SubagentStop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "nodrail-policy hook /path/to/rules.yaml"
          }
        ]
      }
    ]
  }
}
```

Claude Code sends the subagent's id and type with every event it makes. These are the step events the hook reads, trimmed to the fields it uses:

```json
{
  "hook_event_name": "SubagentStart",
  "session_id": "s-1",
  "cwd": "/home/me/app",
  "agent_id": "a1",
  "agent_type": "qa"
}
```

````json
{
  "hook_event_name": "SubagentStop",
  "session_id": "s-1",
  "cwd": "/home/me/app",
  "agent_id": "a1",
  "agent_type": "qa",
  "last_assistant_message": "All checks ran.\n\n```nodrail-receipt\nverdict: pass\n```"
}
````

What the hook does with each event:

| Event                              | Recorded                                                                                                                                                                                                                               | Decided                                                                                  |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `PreToolUse`                       | An action: tool, operation, outcome, the gate that denied it (`gate`), and the step that took it (`agent_id`, `agent_type`), or `main`                                                                                                 | Rules, gates and budgets, with the run's history                                         |
| `SubagentStart`                    | The step starts                                                                                                                                                                                                                        | Nothing                                                                                  |
| `SubagentStop`                     | The step finishes, with the receipt read from its last message                                                                                                                                                                         | Nothing; a step that sent no receipt finishes with no verdict                            |
| `PreToolUse` on `SubagentHandback` | A subagent in `auto` permission mode hands back its report: the step finishes with the receipt it carries once the call goes ahead (it does when no rule covers it), and the stop that follows, which carries no message, adds nothing | With a receipt contract, an invalid or missing receipt is denied so the subagent resends |

Starting a subagent is `tool: claude-code`, `operation: agent`, with the subagent's type as an `agent` resource. Claude Code's earlier name for the tool, `Task`, is described the same way. Types are named the way runs name agents: lowercase, with anything but letters, digits, `_` and `-` turned into `-`, so `vercel:deployment-expert` is `vercel-deployment-expert`. A start with no type is `general-purpose`.

Loading a skill (Claude Code's `Skill` tool) is `tool: claude-code`, `operation: skill`, with the skill as a `skill` resource, named the same way except that a plugin's `:` stays: `Vercel:Deploy` is `vercel:deploy`, so `resource: { kind: skill, match: prefix, value: "vercel:" }` names every skill of the `vercel` plugin. A Team's rules let each member load the skills its Agent lists, and the skills of the plugins it may use; the rest of the policy decides any other skill.

A plugin's MCP tools are read like a connection's, by the server's name: Claude Code calls them `mcp__plugin_<plugin>_<server>__<tool>`, Codex `mcp__<server>__<tool>`. A call whose plugin isn't the one that declares the server, or, on Claude Code, a bare `mcp__<server>__` call to a plugin's server, isn't read as it.

Two types that differ only in those characters get the same name: `team:qa` and `team-qa` are both `team-qa`, and a gate waiting for one is met by the other. Give the subagents you gate on names that stay apart: `nodrail plan` notes any two declared Agents or plugin agents that share a name.

### Upgrading rules for subagents

Before engine level 3, starting a subagent was described as a generic Claude Code tool, with resource `{ kind: tool, id: Agent }`. A rule written for that resource would never match, so a rules file with one is refused with a pointer to this section:

```yaml fragment
# Before
- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: tool, match: exact, value: Agent }
  effect: allow

# After: any subagent, or match: exact, value: qa for one type
- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
```

The starter packs from `nodrail-policy init` already allow it.

The run is `NODRAIL_RUN` when it is set. Otherwise the first event of a Claude Code session picks the run, and the session keeps it:

- On a branch, `<repo>/<branch>`, such as `github.com/acme/app/fix-42`. The repository is the `origin` remote as host, owner and name, with no scheme, port, `.git` or credentials, or the name of the repository's folder when there is no remote.
- On the default branch (what `origin/HEAD` points to, else `main` or `master`), on a detached HEAD, or outside git, `session:<id>`, so sessions there don't share one long history.

Switching branch later in the session doesn't change its run, so `git switch` can't leave a gate's history behind. A gate that reads a [key](#keys) holds while the branch names another value. A new session on the new branch gets that branch's run. The session's run is kept in `.git/nodrail/sessions/`, next to the ledger. Keys are cut to 200 characters.

A call is counted in the project whose applied policy judges it: the folder that holds its `.nodrail`, or, for rules kept elsewhere, the project the session is in. So a call that runs outside git, in a nested repository or a submodule, or in another clone takes from the project's budgets and run limits, and the project's stop holds for it. It is judged where it runs as well: a gate or evidence is about the work there, so tests that passed in the project don't open a push from another repository, and a budget, limit or stop of the run there holds too. A refusal in either place refuses the call. A shared budget (`across: environment`) for each run is reserved in both runs; one for each day counts the call once, unless the rules also have one for each run on the same operation. A worktree of the project is the project: its calls are judged once, in its own branch's run. When the project's folder can't be found, the call is denied.

The ledger is one JSON Lines file per run in `.git/nodrail/runs/` of the repository (shared by its worktrees, never committed), or in `~/.nodrail/runs/` outside git. `NODRAIL_LEDGER` moves it, and the sessions go in a `sessions` folder inside it.

A ledger line that can't be read blocks the next action rather than being skipped, and an action that can't be recorded is blocked, so a budget never undercounts. The one exception is a last line with no line break, a write that was cut off: it is left out, and cut away before the next event is added. Each decision reads the run, decides and records while holding a lock file next to the run's file, so two calls at once can't both take a budget's last call; a call that waits more than 5 seconds for the lock is blocked, and a lock older than 30 seconds, left by a hook that died, is taken over. Recording a step never blocks the agent; if it fails, the step has no verdict and gates that need it stay closed.

A gate or budget that holds denies the call with its reason; nothing asks the person at the keyboard. The agent reads the reason, gets what is missing done, and tries again.

**Protect the ledger.** It is a file, and an agent that can write to `.git` can write a verdict into it. The `repo-work` starter pack denies file writes and edits under `.git`, shell redirection is never a simple command, so a prefix rule doesn't cover it, and both packs deny running `nodrail-policy` and `nodrail-claude-hook`, which could record a step by hand. If you write your own rules, deny writes to `.git` too, and if you move the ledger with `NODRAIL_LEDGER`, deny writes to that folder. The hook itself refuses a file tool or a command that changes the ledger, the pins or the leases, in any repository, with or without a protect list ([what remains](security-model.md#what-it-doesnt-guarantee)). A hook given `--protect-list` (as `nodrail apply` sets it up) also checks this itself: file tools changing `.git` or the ledger are denied, and so are shell commands that name a path there (as written, spliced from quoted pieces, or with a wildcard that could match it), link to it, or copy a tree onto it. Reading shell commands is best effort, not a sandbox: a path built when the command runs, or a program that writes files on its own, isn't seen, so keep your own deny rules too.

That is not enough against an agent set on it. `repo-work` lets the agent write tests and run them, and a test can write to the ledger like any other program. Local gates catch mistakes and keep an honest team of agents in order; they don't stop a determined agent. The control plane keeps the history on its server, where code the agent runs can't reach it.

### Work properties on receipts

Declare a property on an agent receipt to record which work the agent handled. This example records a numeric case identifier alongside the team's own verdict values:

```yaml fragment
shapes:
  intake-result:
    properties:
      disposition: { values: [resolved, escalated], role: verdict }
      case: { type: integer, min: 1, report: true }
receipts:
  intake: { shape: intake-result }
```

Different steps in the same run can report different cases. A second agent can report the same case under its own receipt contract. Use `report: true` to include a property in the receipt projection. A free string leaves the machine only when it is also marked `share: cloud`. Keep classified and local-only values out of the reporting projection.

### Keys

A key is a value a team declares to group and limit its runs by: the issue a run works on, a customer, a release train. Nothing is built in. A team names each key, lists where its value comes from, and says whether it may leave the machine. Declare keys in `nodrail.yaml` (or in a rule file's `contracts` entry):

```yaml fragment
keys:
  issue:
    from: [env:NODRAIL_ISSUE, brief:issue, "branch:([A-Z][A-Z0-9]+-\\d+)"]
    pattern: "[A-Z][A-Z0-9]+-\\d+" # optional: what a value must match, whole
    share: cloud # optional: local (the default) keeps it on this machine
```

- **`from`** lists up to 8 sources, tried in order; the first that yields a valid value matching `pattern` wins. `env:<VARIABLE>` reads an environment variable of the hook. `brief:<field>` reads a field (a dot path) of a dispatch's validated brief: some agent's brief must declare it as a reported (`report: true`), unclassified scalar, and none may declare it otherwise, or the policy doesn't compile, so a classified value is never a key's. `branch:<expression>` reads the current branch with a regular expression that has exactly one capture group, the value: one without a group, or with more, doesn't compile. Only a branch's first 200 characters are read.
- **Expressions** in `branch:` and `pattern` use a narrow grammar, so a failing match on the longest branch takes well under a millisecond: a group may only be made optional (`(...)?`), never repeated, and holds no `|` when it is; quantifiers apply to one character, escape or class; no backreferences or lookarounds; at most 1 repeat with no bound (`*`, `+`, `{n,}`) that can match what follows it, and at most 4 that can't (`[A-Z0-9]+-`, or `\d+` at the end); and the optional parts, ranges and alternatives together stay few. `([A-Z][A-Z0-9]+-\d+)`, `(gh-\d+)` and `(?:feat|fix)/(\w+)` are fine; `(a+)+`, `(?:a|b)*` or `(\w*\w*x)` is refused with what to change. They run in the hook, in CI for PR outcomes and evidence, and in the control plane for [evidence about a key](../../cli/docs/evidence.md#evidence-about-a-key): on the branch in a CI job's signed token, and on the value it sends.
- **`pattern`** is a regular expression a value must match whole, whatever its source.
- **`share`** is `local` (the default) or `cloud`. Only a `share: cloud` key's value ever leaves the machine.

A key's name is a lowercase letter, then lowercase letters, digits and `_`, at most 32 characters; a project declares at most 16 keys. A value is a letter or digit, then letters, digits and `_ . : # @ + -`, at most 128 characters, compared exactly: anything else, a space, a `/`, any other character, is ignored, never cut or fixed, with a warning on the hook's error output (for an environment variable, once per run). A value never names a file.

A run's key is fixed once set. Its first value is pinned in the run's ledger, a `run.key` event with its `name`, `value` and `source` (the declared source, as written), and stands for the whole run. Until a run has a value, the hook reads the environment and the branch before each call; after a dispatch that goes ahead, it reads the keys with a `brief:` source with the brief too, in the key's own order. Once it has one, the same value from any source records nothing, and a different one is recorded as ignored (`nodrail-policy runs show` says so) and the hook warns: once for an environment value, at each dispatch for a brief's. To work on another value, start another session on its branch, or one with another `NODRAIL_RUN`.

A ledger written before `@nodrail/sdk` 0.18.0 can hold a second pin that isn't marked ignored, because an earlier source in `from` used to replace a later one's value. It is read as ignored: the run's value is its first pin.

A ledger in which a hook older than 0.18.0 did move the run to a second value counts the steps still open then, and the ones after, for no value of the key: they were made under either. Start a new session for a gate on that key.

A step counts for the key it was made under. That is read from the ledger's order: the value pinned when the step started, or none when there was none yet, when its start isn't in the ledger, when no dispatch went ahead that it could be of, or when its dispatch's brief named another value. A start doesn't say which dispatch it belongs to. While a dispatch that named another value may still start, no step that starts counts for that key; a failed dispatch is dropped, and one that never starts stops mattering an hour after it, once a later dispatch went ahead. A child resumed or given more work keeps what its first dispatch gave it. On Codex, work handed to a running child with `send_input` is no dispatch and its message isn't read for a key: the child's next turn counts for the value it started with, whatever issue the message names. Start another child, or another session, for another issue.

When a step starts and when it finishes, the hook also reads the key's `env:` and `branch:` sources in the folder the step works in. If together they give another value than the run's, or can't be read, or if only a dispatch's brief ever gave the run its value, the hook records a `run.unkeyed` event with the step and the keys' names, and the step counts for no value of them. No value there (a worktree whose branch names none, a detached HEAD) isn't another value. The event stays on the machine. Saved queries, `group_by: key.<name>` and reports read steps this way, and connected hooks send each finished step with its values (`step_keys`, see [What the control plane reads](#what-the-control-plane-reads)).

For a gate that reads a key (a query `per: key.<name>`, or evidence with `subject: key.<name>`), the hook reads the environment and the branch again at the call, in the folder the call runs in. The requirement is unmet while the sources, tried in their declared order, give another value than the run's, while a value that came from the branch has none there, or while only a brief gave the value. For a key with a `branch:` source it is also unmet for a command that changes branch before the part the gate covers, goes to a folder that isn't written out or is in another repository, points git elsewhere, or names another value: see [Key](../../cli/docs/objects/keys.md#how-it-is-enforced) for each, and for what such a gate doesn't promise. No other call reads the branch again: until a run has a value the branch is read at most once per hook call, and once it gives a key no value it isn't read again for that key in that run until another branch is checked out in the folder, the key's branch sources or pattern change, or the run starts again (its ledger file removed). So a session that starts on `main` gets its value from the branch it creates later. No branch at all (a detached HEAD, a rebase) is read again on the next call. Runs keep a ledger when the rules have gates, budgets or contracts, or when the folder is connected; keys need the policy's contracts, so a policy that declares one always keeps a ledger.

To keep one session at a time on a value, a [run limit `per: key.<name>`](rules.md#run-limits-and-path-locks) refuses (or, with `mode: warn`, warns) a second session on it, with or without a control plane, naming the run that holds it and how to free it.

**What leaves the machine.** Only keys declared `share: cloud`, and only their values:

- **Connected hooks** (`decide: cloud`) send them as `run.keys` with the run of each decision and step, and as `key.<name>=` in each access check. They also send every run's key, `<repo>/<branch>` (`acme/app/fix/ENG-123-login`), with the same calls: a key read from the branch with `branch:` leaves inside the branch name whatever its `share`, so keep `share: local` for values a branch must not carry.
- **Reports** (OTLP spans from `telemetry:` or `--report`) carry them as `nodrail.key.<name>` on decision and run event spans, a call's outcome included when the hook can read the repository's policy.
- **PR outcomes**: `nodrail outcome submit` reads each merged PR's head branch in CI with the `branch:` sources of the `share: cloud` keys in the repository's nodrail.yaml, and sends their values with it (see [PR outcomes](../../cli/docs/outcomes.md)). A PR received any other way has no keys.

The control plane keeps only the names its environment's live policy declares `share: cloud`, whatever a hook or a report sends, and a connected project's run limit `per: key.<name>` needs that key shared: `nodrail plan` and `apply` refuse one kept local, which the control plane would never see.

A control plane that doesn't read keys (one that doesn't list `run.keys`, see [What the control plane reads](#what-the-control-plane-reads)) gets decisions and steps without them.

From the main entry, `keysField` checks declarations, `extractKey(declaration, inputs)` reads a value the way the hook does, `keysFromBranch(declarations, branch)` reads a branch the way `nodrail outcome submit` does, and `keyValueOf()` checks a value. `currentKeys(cwd, run, env, keys)` from `@nodrail/sdk/ledger` gives the values a call's run has now, `pinnedKeys(events)` those its ledger pinned, `stepKeys(events, step)` those a step counts for, and `keyMismatch()` says why a run's value and what its sources give now disagree. `@nodrail/sdk/ledger` is for the CLI, hooks and connectors on the machine; a server reads budgets from `@nodrail/sdk/budgets`, which has no file or git code (see [contracts](contracts.md)).

#### Recipe: group work by issue key

An `ENG-123` issue key, set by the person, by a dispatch's brief or by the branch, shared so the control plane can add cost and outcomes up by it:

```yaml fragment
keys:
  issue:
    from: [env:NODRAIL_ISSUE, brief:issue, "branch:([A-Z][A-Z0-9]+-\\d+)"]
    share: cloud
```

Then `nodrail runs --key issue=ENG-123` lists its runs, `nodrail mcp`'s `list_runs` takes `key: { issue: "ENG-123" }`, spend and PR outcomes group `by: key.issue`, and the step query `group_by: key.issue`. See the [CLI recipe](../../cli/docs/cli.md#recipe-group-work-by-issue-key).

### Reading the ledger

```sh
nodrail-policy runs                 # every run: its keys, steps, events, last activity
nodrail-policy runs show feature/x  # one run, step by step; allowed actions counted
nodrail-policy runs report          # per agent: steps, verdicts, denied actions
```

### Watched calls

In audit mode (`connect: { decide: local, enforce: watch }` in `nodrail.yaml`), a call the policy would deny goes ahead. The ledger records it as it happened: an `action` with `outcome: allow`, its real `change` and its budget reservations. A gate later in the run therefore sees the same history it would see after an allowed call. Before that action, the ledger records a `run.watched` entry:

```json
{
  "type": "run.watched",
  "agent": "implementer",
  "step": "feat-x",
  "at": "2026-12-11T10:00:00.000Z",
  "tool": "shell",
  "operation": "command.run",
  "outcome": "deny",
  "rule": "no-push",
  "reason": "rule",
  "call": "git push"
}
```

`reason` is `rule`, `gate`, `budget`, `guard`, `contract` (a dispatch's brief or a connection call's input didn't follow its contract), `limit` (a run limit was full, or couldn't count the call), `path_lock` (held by another run, or it couldn't be asked for) or `unmatched` (no rule matched). `rule` is the id, as you declared it, of the entry that would have denied the call, or null. `call` says which call it was, as far as a rule would match it: a command's program and subcommand, a file's path in the project, a subagent or skill, a web address's host. Of a command it keeps the first word, without the folders of a program outside the project, and a known program's subcommand, never what follows. It is never sent to a control plane, and it is missing when `tool` and `operation` say it all, and in older records. `nodrail runs audit` groups these entries. They are records and decide no call, so a reader accepts a `reason` or a field a later nodrail added. Readers from before `run.watched` skip it, as they skip every `run.*` type they don't know.

### Calls that went ahead unanswered

In a connected project whose policy marks run limits or shared budgets `unreachable: allow`, a call can go ahead while the control plane can't answer (see [When the control plane can't answer](../../cli/docs/objects/connect.md#when-the-control-plane-cant-answer)). Before that call's action, the ledger records a `run.unreachable` entry. It has the same `agent`, `step`, `at`, `key`, `tool` and `operation` as the action, and `entries`, such as `["two-runs", "daily-publishing"]`.

`entries` are the run limits and budgets the call went past uncounted. It is empty when the call needed none, and only its run's stop and pause went unconfirmed within the 30-second grace. `nodrail runs audit` groups these entries, and `nodrail status` shows the last one. They are records and decide no call; older readers skip them.

Once the control plane answers again, the hook's decision sender tells it these calls, so the run's page lists them. It sends the run's hash, and for each call a digest, `tool`, `operation`, `entries` and `at`: never the agent, the step, the host's id for the call, a command, an argument, a path or a key's value. They wait in the same queue as decisions, so telling them holds no call up and changes no answer, and the first call at least 30 seconds after the last failed send sends them. Sent twice, a call is kept once. One the control plane answers with a 5xx waits apart, so it holds nothing else up, is tried again after 30 seconds, and is dropped after a day. One it refuses, or a line of the queue that can't be read, is dropped at once. Reports queued under a credential that was then replaced are never sent. A control plane that doesn't list `run.unanswered` is sent none. `nodrail status` counts all of these, and the ledger keeps the calls all the same.

### Calls that waited for a slot

A call held by a run limit's [`wait`](../../cli/docs/objects/run-limits.md#a-call-that-waits-for-a-slot) adds a `run.waited` entry, when it gets a slot and when it is denied one:

```json
{
  "type": "run.waited",
  "agent": "main",
  "step": null,
  "at": "2026-12-12T10:00:10.000Z",
  "key": "claude-code:toolu_01",
  "limits": ["heavy"],
  "waited_ms": 10004,
  "wait": 10,
  "outcome": "denied"
}
```

`limits` are the run limits that held it: those still full when it was denied, or every one it waited on. `waited_ms` is measured, `wait` is the seconds the limits let it wait, and `outcome` is `admitted`, `denied`, or `unanswered` when the control plane that counts the limit stopped answering. A call admitted here can still be denied by a rule. The entry never has the command, its arguments or a key's value, and it is never sent to a control plane. `nodrail runs audit` and `nodrail leases list` sum these entries up by limit. It decides no call and counts as no agent's work, so no gate or budget reads it, and it doesn't count toward a run's 20,000 events; a run keeps 1,000 of them at most, and past that the two commands note that later ones are missing. A reader accepts an `outcome` or a field a later nodrail added, and readers from before it skip it. An entry that can't be written changes no answer, and the hook says so.

### Testing gates

A cases file can carry the history a case runs in, so gates and budgets are tested in CI like rules. `run` lists what happened, in order:

- `{ started: <agent> }` starts a step of that agent.
- `{ finished: <agent>, verdict: <word> }` finishes its open step, or, with none open, records a whole step that starts and finishes there. `findings`, `tokens` and `usd` are optional.
- `{ action: <agent> }` records an allowed action by that agent that [changes](#what-counts-as-a-change) things. Add `command: git status` to record that command instead, which is a change unless it only looks around.

`step` names the agent taking the action being decided; without it, the action is the main agent's. These cases test the dispatch gate from [Gates](#gates) together with this budget:

```yaml
- budget: Short dev steps
  step_agent: dev
  per: step
  tool_calls: 2
```

```yaml
- name: reviewed after the last build
  call: { tool: claude-code, operation: agent, kind: agent, resource: github }
  run:
    - { started: dev }
    - { finished: dev, verdict: done }
    - { finished: qa, verdict: pass }
    - { finished: reviewer, verdict: ship }
  expect: allow

- name: a third call in one dev step
  call: { command: ls }
  run:
    - { started: dev }
    - { action: dev }
    - { action: dev }
  step: dev
  expect: deny
```

```sh
nodrail-policy test rules.yaml --cases cases.yaml
```

A gate on a [saved query](../../cli/docs/objects/queries.md) reads earlier runs. A case gives its run's `keys`, and `history` lists earlier runs, each with its `keys`, how long `ago` it finished (`2h`, `9d`; default `1m`) and its `run`:

```yaml
- name: shipped for this issue this week
  call: { command: git push }
  keys: { issue: ENG-1 }
  history:
    - {
        keys: { issue: ENG-1 },
        ago: 2h,
        run: [{ finished: reviewer, verdict: ship }],
      }
  expect: allow
```

`eval`, `check` and `exec` decide with no run, so every gate that matches holds, and every budget that covers the action applies its `otherwise`.

## Library

```ts
import { simulate, type RunContext } from "@nodrail/sdk";

const run: RunContext = {
  run: "feature/login",
  step: null, // or { id, agent } when a step takes this action
  events: [
    {
      type: "step.started",
      step: "s1",
      agent: "dev",
      at: "2026-11-11T10:00:00Z",
    },
    {
      type: "action",
      step: "s1",
      agent: "dev",
      at: "2026-11-11T10:05:00Z",
      tool: "files",
      operation: "file.edit",
      outcome: "allow",
      change: true,
    },
    {
      type: "step.finished",
      step: "s1",
      agent: "dev",
      at: "2026-11-11T10:20:00Z",
      verdict: "done",
      findings: [],
      usage: {},
    },
    {
      type: "step.started",
      step: "s2",
      agent: "qa",
      at: "2026-11-11T10:21:00Z",
    },
    {
      type: "step.finished",
      step: "s2",
      agent: "qa",
      at: "2026-11-11T10:30:00Z",
      verdict: "pass",
      findings: [],
      usage: { usd: 0.4 },
    },
  ],
};

// document: compiled from the gate example above; descriptor: starting `github`
const result = simulate({ document, descriptor, now: new Date(), run });
result.outcome; // "allow" | "deny" | "none"
result.explanation; // "Gate review-before-pr needs reviewer with ship or ship_with_debt after the last change or dev or infra work."
result.gates; // each gate: applies, missing requirements
result.budgets; // each budget that covers this action: used, limit, ok | warn | over
result.warnings; // budgets past warn_at
```

Events are read in the order given; `at` is recorded for people, not used to sort. Keep the history append-only. Record a step's start as well as its finish, and set `change: isChange(descriptor)` on each action that went ahead (not on denied ones): without it, a change by an agent outside `since` doesn't count as work.

## Hooks that report elsewhere

A hook that sends runs to a server rather than a local ledger can use `@nodrail/sdk/hook-runs`. It has no zod or YAML in it, so a bundled hook stays small:

- `runKey(cwd, sessionId, env)`: `NODRAIL_RUN`, else the key pinned to the session, `<repo>/<branch>` or `session:<id>` as [described above](#claude-code), or `null`. The same rule, and the same pins, as the local ledger.
- `receiptBlock(message)`: the receipt block that ends a message, fences included, or `null`. It reads only the end of the message and refuses a block over `MAX_RECEIPT_TEXT` (8192 characters). Pass it to `parseReceipt()` where YAML is at hand; it reads to the same receipt as the whole message.
- `agentName(text)`: how a step's agent is named.

The `@nodrail/sdk` Claude Code hook uses these to send each intent with its run and step, and each `SubagentStart` and `SubagentStop` as a step with its receipt block. A hook can't know whether an intent will go ahead, so the server records `change` with `isChange()` from the main entry once it has decided.

A connected hook's access check also names the run and the session it serves: `run`, the run's key as above (never pinned from there), `session`, the first 32 hex characters of the session id's SHA-256 (`sessionRef()` from the main entry), and `key.<name>`, each of the run's [keys](#keys) declared `share: cloud`. A local run's reported events carry the same hash as `nodrail.session`. That is how the control plane joins the host agent's own usage telemetry, which is per session, to the run it worked in. The access check and run events send only the hash, but other things send the raw session id. Decision spans carry it as `session.id` and `gen_ai.conversation.id`, so a backend can join them to the host's own telemetry. The host's own telemetry carries it too: Claude Code's `session.id`, Codex's `conversation.id`. Nodrail hashes the id it receives in usage telemetry on arrival and keeps only the hash.

`@nodrail/sdk/receipts` reads receipts with no git and no files, and `legacySubagentRuleProblem()` from the main entry tells a rule form what the compiler says about a rule written for the old subagent resource.

## Stopping a run

Stopping a run is a kill switch for one piece of work. While a run is stopped, every call in it is denied, whatever the rules say, even one an allow rule covers. The agent is told why and that a person can resume it:

```text
Nodrail: run acme/app/feature/login was stopped (person): wrong branch. A person can resume it in the console or with nodrail resume.
```

A run is stopped by a person, or by a [loop guard](rules.md#loop-guards) with `then: stop_run`:

- **Local runs.** `nodrail stop [run] --reason <text>` and `nodrail resume [run]` record `run.stopped` and `run.resumed` in the run ledger, under the run's lock. Without a run they use the current folder and branch. The hook reads the latest of the two before anything else, so a stop holds even for rules that otherwise keep no ledger. In a Git repository it keeps the session's run from its first call, so a stop also holds in a worktree the session moves to, and after the session's folder switches branch. A session that starts in another worktree is in that branch's run: stop that one too. Outside Git, rules that keep no ledger pin no session. A guard's stop is recorded the same way, with `by: guard`. Agents can't run either command: the setup guard refuses every `nodrail` command to them.
- **Connected runs.** The control plane holds the stop. A person stops or resumes the run in the console, or with `PATCH /api/v1/runs/{id}/stop` and `/resume`. The hook sends the run's key with each access check, and the answer says whether the run is stopped. Calls the control plane decides (the plugin's client hook, SDK `authorize`) are denied in a stopped run too, at submit and at permit, with the reason `run_stopped`. The plugin asks about a call where it runs, and for one in another repository or outside git it first asks whether its project's run is stopped. A server that lists `action.count_only` also counts the call in the project's run, so its budgets and loop guards hold too; an older one doesn't. A session that starts in another worktree is in its own branch's run, which a stop of the project's doesn't reach. When a guard stops a connected run, the hook tells the control plane (`POST /api/v1/runtime/runs/stop`) with what the guard found. Until the control plane confirms it, the ledger's stop holds on this machine and each later call tells it again, so a failed or timed-out request never lets the run go on. If the control plane refuses it with a 4xx other than 408 or 429 (one without that route yet, a token without the scope), its console never sees the stop, so the hook warns that a person resumes it here: `nodrail resume` lifts a guard's stop the control plane hasn't taken, even in a connected folder. Once confirmed, the hook records `run.resumed` with `by: control_plane`: the stop is handed over, a resume in the console is the one that counts, and the folder used later without the control plane isn't blocked by a stop resumed there. If the hook can't name the call's run (git doesn't answer, say), it can't ask whether the run is stopped, so it blocks the call.

Each stop has a reason of up to 500 characters. Reports say who stopped a run (`nodrail.stop.by`: `person` or `guard`, and `nodrail.stop.guard`), never why: a local stop's reason stays on the machine.

A stop never waits for anything. The run's calls are denied with a reason, and the agent stops and says so.

## Versions

Two numbers are involved, and neither is the package version:

- The **engine level** is what a rules file asks for with `required_engine_version`. Level 2 added `contains` with a list; level 3 adds gates and budgets, and describes starting a subagent as an `agent` resource. A file that asks for more than the engine has is refused. Declare `required_engine_version: 3` in files with gates or budgets, so an older engine says why it refuses them.
- The compiled **document version**. A file with gates or budgets compiles to `version: 2`; a file without them still compiles to `version: 1`, unchanged. Engines before level 3 reject version 2 documents, so an older engine refuses gates instead of ignoring them.
- Levels 4 and 5 add declared contracts, numeric budgets and evidence, compiled to `version: 3` and `version: 4` ([contracts](contracts.md)).
- Level 6 adds [loop guards](rules.md#loop-guards), [run limits and path locks](rules.md#run-limits-and-path-locks) and [telemetry budgets](rules.md#telemetry-budgets). A file that uses any of them compiles to `version: 5`: everything version 4 says, plus `guards`, `run_limits` and `path_locks`, and telemetry budgets among its `limits`; a file without them compiles exactly as before. Engines before level 6 refuse version 5 documents.
- Level 10 adds `queries` entries and gate requirements on a saved query, in the gates of a version 4 or 5 document (`queries` on a gate). An older engine refuses the file and the document.

## Limits

- The run key, steps and receipts are what your integration reports. The engine does not authenticate them, just as it does not authenticate `agent` or `installation`.
- A receipt is what the agent said. An agent told to say `pass` will. The gate guarantees the step happened and reported, in order, not that its judgement was right.
- Up to 200 compiled gates, 50 budgets and 20,000 events in one decision. The local ledger refuses a run that reaches 20,000 events (`run.waited` entries aside), which blocks its next action: start a new run with `NODRAIL_RUN`. In audit mode the action goes ahead instead, unrecorded, and the hook warns on stderr. `nodrail stop` and `nodrail resume` work on a run of any length.
