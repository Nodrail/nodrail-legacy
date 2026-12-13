# Recipes

Nodrail is the open control plane for AI coding agents, and a team shapes it
entirely in `nodrail.yaml`. Nothing on this page is a built-in feature: each
recipe is a common need written as configuration over the same few
primitives (shapes, sources, keys, gates, limits, budgets and saved
queries). Every name in them, `ticket`, `inspector`, `lane`, `health`, is
the team's own; rename anything.

> Every field the recipes use: [Objects](objects/README.md).

Each example shows the files of a project in one block:

- `nodrail.yaml` is the manifest, as you would commit it;
- `resources` are the documents in the folder its `resources:` names (here
  `./agents`, in `agents/agents.yaml`);
- `policy` is the rules file its `imports:` names (here
  `./policies/team.yaml`).

The tests of `@nodrail/cli` write each example out as such a project and
plan it, so every block on this page compiles. Run `nodrail plan` and
`nodrail apply` on yours as usual. For the grammar behind each recipe, follow
the links.

## Contents

- [Group runs by a ticket key](#group-runs-by-a-ticket-key)
- [One session per ticket](#one-session-per-ticket)
- [A scorecard as a saved query](#a-scorecard-as-a-saved-query)
- [Share reasons and lessons, nothing else](#share-reasons-and-lessons-nothing-else)
- [A gate backed by evidence](#a-gate-backed-by-evidence)
- [A gate on your own receipt fields](#a-gate-on-your-own-receipt-fields)
- [A review gate across runs](#a-review-gate-across-runs)
- [A gate on a fresh approval](#a-gate-on-a-fresh-approval)
- [A mutex for heavy jobs](#a-mutex-for-heavy-jobs)
- [One dispatch per brief field](#one-dispatch-per-brief-field)
- [Receipts from Codex subagents](#receipts-from-codex-subagents)
- [Import agents that live behind links](#import-agents-that-live-behind-links)
- [Learnings: improve a Skill from your runs](#learnings-improve-a-skill-from-your-runs)

## Group runs by a ticket key

Nodrail doesn't know what a ticket is. Declare a key and say where its value
comes from, in order: here a `TICKET` variable a person sets, then the
`ticket` field of a subagent's brief, then the branch (`feat/OPS-42-login`
gives `OPS-42`). Each run pins the value it finds in its ledger. A value only
a brief gave groups the run, but [meets no gate](objects/keys.md#how-it-is-enforced).

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  keys:
    ticket:
      from: [env:TICKET, "brief:ticket", "branch:(?:feat|fix)/([A-Z]+-\\d+)"]
      pattern: "[A-Z]+-\\d+"
      share: cloud
  shapes:
    work-order:
      properties:
        ticket: { type: string, max: 40, report: true }
  queries:
    by-ticket:
      group_by: key.ticket
      measures: [count]
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: courier }
    spec:
      description: Delivers one work order. Start it with a brief.
      brief: work-order
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [courier] }
```

`nodrail runs --key ticket=OPS-42` lists a ticket's runs, and
`nodrail runs query by-ticket` counts steps per ticket. `share: cloud` lets
the value leave the machine, so a connected control plane groups runs,
spend and PR outcomes `by: key.ticket` too; leave it out to keep the value
local. See [Keys](../../sdk/docs/runs.md#keys).

## One session per ticket

A run limit counts live sessions per value of a key. A second session on a
ticket another session holds is refused, naming the holder and how to free
it; a session on another ticket goes ahead.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code, codex]
  resources: ./agents
  imports: [./policies/team.yaml]
  keys:
    ticket:
      from: [env:TICKET, "branch:(?:feat|fix)/([A-Z]+-\\d+)"]
      share: cloud
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: developer }
    spec:
      description: Works on one ticket.
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [developer] }
policy:
  - required_engine_version: 6
  - run_limit: One session per ticket
    id: one-per-ticket
    max_active_runs: 1
    per: key.ticket
```

Without a control plane, the leases live in the clone
(`nodrail leases list`); connected, the control plane counts across
machines, which is why the key says `share: cloud`. Add `missing: deny` to
refuse a session with no ticket, or `mode: warn` to try the limit out first.
See [Run limits](../../sdk/docs/rules.md#run-limits-and-path-locks).

## A scorecard as a saved query

There is no built-in scorecard. Save the read you look at often, by name,
and run it locally or against your control plane.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  shapes:
    review:
      properties:
        outcome: { values: [approve, rework], role: verdict }
        area: { values: [backend, frontend, infra], report: true }
  receipts:
    review-receipt: { shape: review }
  queries:
    scorecard:
      group_by: agent
      since: 30d
      measures:
        - count
        - first_pass
        - gate_fail_rate
        - sum(usage.usd)
        - per_merged(usage.usd)
    rework-by-area:
      group_by: value.area
      where: { verdict: [rework] }
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: reviewer }
    spec:
      description: Reviews a change and ends with a review receipt.
      receipt: review-receipt
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [reviewer] }
```

`nodrail runs query scorecard` reads this machine's run ledger;
`--source cloud` asks the control plane, and the MCP tool `query_steps`
takes `query: "scorecard"`. `per_merged` needs the control plane, which
knows the merged pull requests. A query reads the fields of each step's
record: `agent`, `verdict` (the value of the receipt's verdict role, here
`outcome`), `usage`, `state`, `contract`, and `value.<field>` for any field
of a declared receipt, so `value.outcome` would match too. See
[Querying steps](mcp.md#querying-steps).

## Share reasons and lessons, nothing else

Every field of a receipt says where its value may go. Free text stays on the
machine unless the field says `share: cloud`; the local ledger keeps the
whole receipt either way, for local gates and queries.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  shapes:
    qa-result:
      properties:
        verdict: { values: [pass, fail], role: verdict }
        reason: { type: string, max: 1000, share: cloud }
        lesson: { type: string, max: 300, optional: true, share: cloud }
        scratch: { type: string, max: 1000, optional: true }
  receipts:
    qa-receipt: { shape: qa-result }
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: qa }
    spec:
      description: Tests a change and says why it passed or failed.
      receipt: qa-receipt
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [qa] }
```

A connected hook sends `reason` and `lesson` redacted and capped at 500
characters a field; `scratch` never leaves. The control plane keeps only
what the contract shares, whatever a hook sends. See
[What leaves the machine](../../sdk/docs/contracts.md#what-leaves-the-machine-share).

## A gate backed by evidence

A check the team declares runs on the exact revision of the work, in a clean
copy, and records what it observed. The team's own contract maps the result,
and a gate waits for it.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  imports: [./policies/team.yaml]
  shapes:
    test-run:
      properties:
        health: { values: [green, red] }
  evidence:
    unit-tests:
      shape: test-run
      producers: [{ class: runtime-observed }]
      subject: revision
  checks:
    unit-tests:
      command: [npm, test]
      timeout_seconds: 300
      record:
        health: { from: exit_code, map: { "0": green, "*": red } }
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: developer }
    spec:
      description: Changes the code and runs the declared checks.
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [developer] }
policy:
  - required_engine_version: 6
  - rule: Run declared checks
    tool: checks
    operation: nodrail_run_check
    resource: { kind: mcp_tool, match: any }
    effect: allow
  - rule: Load tools by search
    tool: claude-code
    operation: toolsearch
    resource: { kind: tool, match: any }
    effect: allow
  - rule: Release
    command: npm run release
    effect: allow
  - gate: Tested before release
    command: { prefix: npm run release }
    requires:
      - {
          evidence: unit-tests,
          authority: runtime-observed,
          subject: revision,
          where: { health: green },
        }
    otherwise: deny
```

The person who runs the agent gives it the check runner as an MCP server
named `checks`. The first rule above lets it call the check; the second
lets Claude Code load the MCP tool through its tool search, which it does
before a deferred tool's first use:

```sh
claude mcp add checks -- npx -y @nodrail/cli mcp --allow-checks
```

The agent runs the check with its `nodrail_run_check` tool, by name only. A
gate never allows on its own: the `Release` rule allows the command, and the
gate holds it until there is a green result for the current revision; an edit
closes it again. Only the check runner's own results count: `nodrail evidence
run` refuses the name, and the setup guard denies an agent's writes to the
run ledger. For a result nothing on the machine can write, require
`authority: externally-verified` evidence from CI. See
[Evidence](evidence.md).

## A gate on your own receipt fields

A gate can decide on any field of a declared receipt with `where` alone, with
no verdict word. Here the release waits for the builder's latest valid
receipt to say `status: done` with no failing tests.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  imports: [./policies/team.yaml]
  shapes:
    build-report:
      properties:
        status: { values: [done, partial, blocked] }
        failing: { type: integer, min: 0 }
  receipts:
    build-receipt: { shape: build-report }
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: builder }
    spec:
      description: Builds the change and reports its status.
      receipt: build-receipt
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [builder] }
policy:
  - required_engine_version: 7
  - rule: Release
    command: npm run release
    effect: allow
  - gate: Built before release
    command: { prefix: npm run release }
    requires:
      - { agent: builder, where: { status: done, failing: 0 } }
    otherwise: deny
```

A requirement without `verdict` needs engine level 7
(`required_engine_version: 7`); the lock then asks for it, so an older
`nodrail` asks to be updated rather than wait for a verdict that never comes.
See [Contracts in a rule file](../../sdk/docs/contracts.md#contracts-in-a-rule-file).

## A review gate across runs

A gate can ask a saved query, so it reads every run and not only the current
one. Here a push waits until the reviewer has said `ship`
for the branch's ticket in the last week, whichever session asked, and has
said it in this session for the code as it is now.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  imports: [./policies/team.yaml]
  keys:
    ticket:
      from: ["branch:(?:feat|fix)/([A-Z]+-\\d+)"]
  shapes:
    review:
      properties:
        verdict: { values: [ship, revise], role: verdict }
  receipts:
    review-receipt: { shape: review }
  queries:
    shipped:
      agent: reviewer
      where: { verdict: ship }
      since: 7d
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: reviewer }
    spec:
      description: Reviews the change and says ship or revise.
      receipt: review-receipt
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [reviewer] }
policy:
  - required_engine_version: 10
  - rule: Push
    command: { prefix: git push }
    effect: allow
  - gate: Shipped before a push
    command: { prefix: git push }
    requires:
      - { query: shipped, per: key.ticket, where: { count: { min: 1 } } }
      - { agent: reviewer, verdict: ship, subject: revision }
    otherwise: deny
```

One session covers one ticket: its key is fixed by the branch it starts on.
After `git switch` to another ticket's branch the gate holds, and says to start
a new session there. A lead that works on several tickets needs one session for
each. See [how a key works](objects/keys.md#how-it-is-enforced).

Keep both requirements. The query counts reviews of the ticket, not of the
code: a `ship` from before your last edit still counts, and so does one for
other code of the same ticket. The second requirement closes again at the next
change. `nodrail plan` notes a gate that reads a key and nothing about the
code. Switch branches in a call of its own, not in the one that pushes.
A receipt is what the agent reported,
and only this machine's runs are read. In a project connected with
`decide: cloud`, give the key `share: cloud`: the control plane then counts
the runs of every machine of the project. Put `required_engine_version: 13` in
the rule file too, so a hook too old to ask the control plane blocks instead
of reading its own machine's runs. See
[A gate on a saved query](objects/gates.md#a-gate-on-a-saved-query).

## A gate on a fresh approval

A check asks another system about the run's ticket, and the gate wants an
answer newer than an hour. `npm run approved` stands for your own script: it
reads the ticket from `NODRAIL_KEY_TICKET` and exits 0 when it is approved.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  imports: [./policies/team.yaml]
  keys:
    ticket:
      from: ["branch:(?:feat|fix)/([A-Z]+-\\d+)"]
  shapes:
    approval:
      properties:
        exit_code: { type: integer }
  evidence:
    approval:
      shape: approval
      producers: [{ class: runtime-observed }]
      subject: key.ticket
  checks:
    approval:
      command: [npm, run, approved]
      subject: none
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: developer }
    spec:
      description: Changes the code and pushes it once it is approved.
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [developer] }
policy:
  - required_engine_version: 10
  - rule: Run declared checks
    tool: checks
    operation: nodrail_run_check
    resource: { kind: mcp_tool, match: any }
    effect: allow
  - rule: Push
    command: { prefix: git push }
    effect: allow
  - gate: Approved before a push
    command: { prefix: git push }
    requires:
      - evidence: approval
        authority: runtime-observed
        subject: key.ticket
        max_age: 1h
        where: { exit_code: 0 }
    otherwise: deny
```

The agent runs the check with `nodrail_run_check`, which a person enables as
in [A gate backed by evidence](#a-gate-backed-by-evidence). An approval for
another ticket, or one older than the hour, doesn't open the gate. The result
proves what the script saw, so the script is part of what you trust: keep it
out of the agent's reach with a rule on its path, or call a command the agent
can't change. For an approval nothing on the agent's machine can write, have CI
send it and require `authority: externally-verified` (engine level 13): see
[Evidence about a key](evidence.md#evidence-about-a-key). An agent with the
developer's git or `gh` access can still start that CI job, so make the job wait
for a person, with required reviewers on a GitHub environment.

## A mutex for heavy jobs

Two sessions that run the end-to-end suite at once can bring a laptop down.
A run limit that counts calls lets one run at a time, in every clone of the
repository on this machine, and holds the next for up to 10 seconds.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  imports: [./policies/team.yaml]
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: developer }
    spec:
      description: Changes the code and runs its suites.
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [developer] }
policy:
  - required_engine_version: 12
  - rule: Run the suites
    command: { prefix: pnpm test }
    effect: allow
  - run_limit: One heavy suite at a time
    id: heavy
    max_active_runs: 1
    count: calls
    across: machine
    command: { prefix: "pnpm test:e2e" }
    wait: 10
```

It is a small mutex, not a job queue:

- **The wait is short.** Past 10 seconds the call is denied with who holds the
  slot, and the agent has to retry. Waiting calls have no order.
- **A slot lasts 10 minutes at most** from the call's start. A longer suite
  loses it while it still runs, and another can start beside it.
- **A background call is denied**, since it ends before its work does.
- **It sees how a command is spelled.** A script that runs the suite under
  another name isn't counted. Name that script in the limit too.
- **It is this machine's.** Two machines don't share it. A project connected
  with `decide: cloud` can count `across: project` instead, on every machine,
  and wait there too.

In [audit mode](objects/connect.md#audit-mode-no-server) the limit holds
nothing back, and `nodrail runs audit` lists the calls it would have denied.
See [A limit that counts calls](objects/run-limits.md#a-limit-that-counts-calls).

## One dispatch per brief field

A run limit per a brief field counts subagent dispatches: here one courier
at a time per lane, across the sessions in this clone. The field must be
reported (`report: true`), since its value is what is counted.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  imports: [./policies/team.yaml]
  shapes:
    work-order:
      properties:
        lane: { values: [north, south], report: true }
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: courier }
    spec:
      description: Delivers one work order in one lane. Start it with a brief.
      brief: work-order
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [courier] }
policy:
  - required_engine_version: 6
  - rule: Start couriers
    tool: claude-code
    operation: agent
    resource: { kind: agent, match: exact, value: courier }
    effect: allow
  - run_limit: One courier per lane
    id: one-per-lane
    max_active_runs: 1
    per: brief.lane
```

A second courier on `north` is refused while the first runs; one on `south`
goes ahead. Only Claude Code reports when a synchronous dispatch ends, so
only Claude Code counts dispatches: in a project that also runs Codex or
Copilot, the limit only warns at each dispatch there, and `plan` says so. A
project where no runtime counts dispatches needs `mode: warn` on the limit,
or `plan` refuses it. The value is the dispatching agent's word: use this to
keep well-behaved agents from colliding, not to contain one. See
[Run limits](../../sdk/docs/rules.md#run-limits-and-path-locks).

## Receipts from Codex subagents

On Codex, each agent started with `spawn_agent` is a step of the run, and the
receipt its final message ends with is read against its contract, as on
Claude Code. A gate can then wait for it.

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [codex]
  resources: ./agents
  imports: [./policies/team.yaml]
  shapes:
    inspection:
      properties:
        outcome: { values: [spotless, smudged], role: verdict }
  receipts:
    inspection-receipt: { shape: inspection }
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: inspector }
    spec:
      description: Inspects the working tree and says whether it is spotless.
      receipt: inspection-receipt
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [inspector] }
policy:
  - required_engine_version: 6
  - rule: Start inspectors
    tool: codex
    operation: agent
    resource: { kind: agent, match: exact, value: inspector }
    effect: allow
  - rule: Ship
    command: npm run ship
    effect: allow
  - gate: Inspected before shipping
    command: { prefix: npm run ship }
    requires:
      - { agent: inspector, verdict: spotless }
    otherwise: deny
```

`nodrail apply --runtime codex` adds the step hooks (`SubagentStart`,
`SubagentStop`, `UserPromptSubmit`) to `.codex/hooks.json` and writes the
receipt instructions into the agent's file. Codex runs a hook only once you
trust it: open Codex in the project, run `/hooks` and trust Nodrail's, then
check with `nodrail plan --runtime codex --require-active`. Codex shows the
hook no dispatch prompt, so an agent with a `brief` can't be started there.
See [Contracts](contracts.md).

## Import agents that live behind links

When `.claude/agents/*.md` are links to agent files kept outside the project,
`--follow-links` reads them, read only, and copies them in:

```sh
nodrail import --follow-links
```

To keep the links and have `apply` write through them, in place, add
`links: write-through`:

```yaml contracts
nodrail.yaml:
  kind: nodrail.project/v1
  runtimes: [claude-code]
  resources: ./agents
  links: write-through
resources:
  - apiVersion: nodrail.com/v1alpha1
    kind: Agent
    metadata: { name: reviewer }
    spec:
      description: Reviews a change before it merges.
  - apiVersion: nodrail.com/v1alpha1
    kind: Team
    metadata: { name: crew }
    spec: { members: [reviewer] }
```

`destroy` puts each file's content back and the link stays. A shared file
behind a link changes for every project that uses it, so review a change to
`.nodrail/adopted.json` as you would code. See
[Links you keep](import.md#links-you-keep).

## Learnings: improve a Skill from your runs

A weekly [job](jobs.md) reads the lessons and rework verdicts your agents'
receipts recorded, through saved queries, and proposes one change to one
Skill as a draft pull request, citing the steps it learned from. The
`@nodrail/learnings` catalog module holds the curator's limits; your
`nodrail.yaml` names the receipt fields, the verdict values that mean
rework, the Skill and the check that gates the pull request. A scorecard by
`revision` shows the effect once it merges. The whole project, what to map,
and its safety model are on their own page, which the tests compile too:
[Learnings](learnings.md).
