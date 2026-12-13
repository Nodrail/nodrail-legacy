# Gate

A gate holds a call back until something already happened in the same run: "don't push until the reviewer said ship, after the last code change", or "don't deploy until the tests passed on this exact revision". It matches calls exactly as a rule does, and instead of an `effect` it has `requires`: each requirement names an agent whose last finished step must have ended with a receipt that qualifies, an [evidence](evidence.md) that must hold, or a [saved query](queries.md) of the runs' steps that must reach a count: "the reviewer said ship for this issue in the last 7 days". An unmet gate denies, with a reason that says what is missing, so the agent can get it done and try again. A met gate allows nothing by itself: the rules still decide.

**Stability: stable** for requirements on receipts; a requirement on [evidence](evidence.md) or on a [query](queries.md) is preview. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a rule file, as an entry with `gate:` (engine level 3; `where` needs 4, `evidence` needs 5, a requirement with only `where` needs 7, `query` needs 10).
- **Read by:** the hook, with the run's history from the run ledger (`.git/nodrail/runs/`), or the control plane for a connected or plugin-only host.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - ./policies/review.yaml
```

```yaml policies/review.yaml
- required_engine_version: 3
- rule: Push branches
  command: { prefix: git push }
  effect: allow
- gate: Review before a push
  command: { prefix: git push }
  requires:
    - { agent: reviewer, verdict: ship, since: [dev] }
```

## Full example

QA and a reviewer must both accept the work after the builders' last change, and the reviewer must have found no blocker. The receipt contract makes the verdict and the findings typed values.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
  - ./policies/review.yaml
shapes:
  qa-result:
    properties:
      verdict: { values: [pass, fail], role: verdict }
  review-result:
    properties:
      verdict: { values: [ship, ship-with-debt, fix-first], role: verdict }
      findings:
        role: findings
        report: true
        properties:
          blocker: { type: integer, min: 0 }
receipts:
  qa: { shape: qa-result }
  reviewer: { shape: review-result }
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: lead }
spec: { instructions: ./lead.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: dev }
spec: { instructions: ./dev.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: qa }
spec: { instructions: ./qa.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: reviewer }
spec: { instructions: ./reviewer.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: delivery }
spec:
  entry: lead
  members: [lead, dev, qa, reviewer]
  handoffs:
    - { from: lead, to: dev }
    - { from: lead, to: qa }
    - { from: lead, to: reviewer }
```

```markdown lead.md
Have dev make the change, then QA test it and the reviewer review it.
```

```markdown dev.md
Make the change.
```

```markdown qa.md
Run the tests and report pass or fail.
```

```markdown reviewer.md
Review the diff and report your verdict and findings.
```

```yaml policies/review.yaml
- required_engine_version: 4
- list: builders
  items: [dev]
- rule: Push branches
  command: { prefix: git push origin }
  effect: allow
- gate: Tested and reviewed before a push
  id: reviewed-push
  command: { prefix: git push }
  requires:
    - { agent: qa, verdict: pass, since: { list: builders } }
    - agent: reviewer
      verdict: [ship, ship-with-debt]
      since: { list: builders }
      where: { findings.blocker: 0 }
  otherwise: deny
```

## Fields

A gate takes every matching field of a [rule](rules.md#rule) (`tool`, `operation`, `resource`, `command`, `condition`, `where`, `agent`, `installation`, `expires`, `tags`) and the fields [every entry](rules.md#every-entry) has, but no `effect`. Then:

| Field                        | Type                                                        | Default                            | Meaning                                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | ----------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gate`                       | text, at most 200                                           | required                           | The gate's unique name.                                                                                                                                                                                                                                                                                                                                |
| `requires[]`                 | list, 1 to 20                                               | required                           | Requirements, all of which must be met.                                                                                                                                                                                                                                                                                                                |
| `requires[].agent`           | an agent's name                                             | required for a receipt requirement | The agent whose last finished step must qualify.                                                                                                                                                                                                                                                                                                       |
| `requires[].verdict`         | a verdict, or a list of up to 20                            | none                               | Any of these verdicts meets it: the value of the receipt's `role: verdict` property. Optional with a declared receipt, whose `where` can decide alone.                                                                                                                                                                                                 |
| `requires[].since`           | an agent, a list of agents, or `{ list: <name> }`           | the whole run                      | The step must have started and finished after these agents' latest work, and after any change by an agent the gate doesn't wait for. Without it, any time in the run counts.                                                                                                                                                                           |
| `requires[].since.list`      | a list's name                                               | none                               | The agents, from a `list` entry.                                                                                                                                                                                                                                                                                                                       |
| `requires[].where.<path>`    | a value, `{ min, max }` or `{ in: [...] }`                  | none                               | Conditions on the receipt's own values (level 4), or on the evidence's. `findings.blocker: 0`, `status: passed`.                                                                                                                                                                                                                                       |
| `requires[].evidence`        | an evidence's name                                          | none                               | Instead of `agent`: the latest [evidence](evidence.md) about the subject must be valid and meet `where` (level 5).                                                                                                                                                                                                                                     |
| `requires[].authority`       | `agent-reported`, `runtime-observed`, `externally-verified` | `agent-reported` for receipts      | The least trusted producer that counts. Required with `evidence`. A receipt is `agent-reported`; a local check is `runtime-observed`; CI evidence checked by a verifier is `externally-verified`.                                                                                                                                                      |
| `requires[].subject`         | `revision`, or `key.<name>` (level 10)                      | none                               | Required with `evidence`, and the evidence's own subject. `revision`: only a step or evidence about the current revision of the work (commit plus changes) counts. `key.<name>`: only evidence about this run's value of the [key](keys.md), such as an approval for this issue.                                                                       |
| `requires[].max_age`         | `<n>m`, `<n>h` or `<n>d`, n at least 1                      | none                               | With `evidence` (level 10): only results that finished this recently count; for `externally-verified`, that the control plane received this recently. A result recorded here and dated up to 5 minutes ahead of this machine's clock is read as now; further ahead, never. Without it, a result about a key counts from any time, and `plan` says so.  |
| `requires[].count`           | 1 to 20                                                     | `1`                                | With `evidence` (level 10): this many passing runs in a row about the subject, counted back from the latest: a failure resets the count. On `subject: revision` it counts runs on the current revision only, so a change and its revert back to that revision count the earlier runs on it again.                                                      |
| `requires[].query`           | a [saved query](queries.md)'s name                          | none                               | Instead of `agent`: the query, over finished steps of every run on this clone, or of the whole project when it is connected with `decide: cloud`, must reach `where` (level 10). The query reads one row: no `group_by` or `list`, and only `count` or `sum(<path>)` measures.                                                                         |
| `requires[].per`             | `key.<name>`, a declared [key](keys.md)                     | none                               | With `query`: the query counts only steps made under this run's value of the key. A run with no value doesn't meet it, nor one whose branch or environment gives another value now, nor one whose value only a brief gave. With a `branch:` source, the gate also refuses a command that [changes branch or folder first](keys.md#how-it-is-enforced). |
| `requires[].where.<measure>` | `{ min: <number> }`                                         | `count: { min: 1 }`                | With `query`: the least each named measure must reach. Only a lower bound: a run the history lost can only lower a count, never open the gate.                                                                                                                                                                                                         |
| `otherwise`                  | `deny`                                                      | `deny`                             | What happens while a requirement is unmet. `deny` is the only value.                                                                                                                                                                                                                                                                                   |

## How it is enforced

1. **It never allows.** Met, it adds nothing; unmet, it denies as a matching deny rule would.
2. **No history means unmet**: no run, no finished step, no valid receipt, a verdict not listed.
3. **The latest step decides.** A later failing step closes a gate an earlier one opened.
4. **The step must cover all the work.** A change by any other agent after the step started (a file edit, a shell command that isn't a look-around) undoes it.
5. **A query reads the project's history (preview).** Who counts depends on the project. Either way the key's value comes from where the [key](keys.md) is read (a branch, a variable, never only a brief) and the steps are what agents reported, so a query requirement is agent-reported, like a receipt.
   - **Local project:** the hook, from this clone's run ledger: only run files written inside the query's `since`, each read whole. A line it can't read in any of them leaves the requirement unmet.
   - **Connected with `decide: cloud`:** the control plane, over the steps that every machine of this project sent it in this environment. This machine's ledger is never added to the count and never replaces it. If the control plane can't be reached, doesn't list `gate.query`, or can't count the query in time (2 seconds, 100,000 steps), the gate holds and the deny says which. An `unreachable: allow` entry doesn't open it. A step that just finished can take a few seconds to arrive, so retry a push made right after it.
   - **When a connected step finished:** the hook sends how long ago, so a recorded step that waited in this machine's queue counts from when it finished, not from when it arrived. Only a recorded step waits: while the control plane can't be reached, a step the hook couldn't record isn't queued either. That age can only make a step older; one nobody knows puts the step outside every window. A hook from `@nodrail/sdk` 0.17.0 or earlier sends no age, so its late steps count from their arrival: update it.
   - **In the hour after the control plane is upgraded:** a machine keeps what the control plane reads for up to an hour, so until it asks again it sends steps without their age and keys. Such a step, if it's late, counts from its arrival, and it counts for no key. If a review finished in that hour, run it again.
   - **Who you trust in a connected project:** every machine enrolled in it. An enrolled machine can report any step for any value of any key, and that step opens the gate on every machine of the project. Revoking a machine's credential stops new steps, not the ones it already sent: they count until they leave the query's window, because a credential is also revoked when it is rotated. For a gate that must hold against a machine, require `externally-verified` [evidence](evidence.md).
   - **Which steps count for a key:** the ones made under that value (see [Key](keys.md#how-it-is-enforced)). When steps of the issue's own runs don't count, the deny says how many and why.
   - **When the control plane refused a report of a run:** reviews have to be repeated. Only steps started after it count, in every run of the same key value in the project, or for a query without a key, in that run. The deny says how many it left out.
   - **Ask for engine level 13 in the file with a connected gate** (`required_engine_version: 13`). A hook from `@nodrail/sdk` 0.17.0 or earlier doesn't ask the control plane: it decides the gate from its own machine's runs and doesn't say so. With level 13 in the file it blocks every call until it is updated. `plan`, `rules push` and the console's preview warn while the file asks for less.
   - **`nodrail runs query <name> --source cloud` can show more than the gate counts:** it reads the whole environment, with other projects' steps and the ones people reported from local hooks. The gate counts only the steps this project's enrolled machines sent.
   - **What a connected query may read:** the key in `per`, and any key the query filters on, must be `share: cloud`, and a receipt field it reads must leave the machine too. `plan` and `apply` refuse the gate otherwise. The query's `agent` must be one the project declares.

6. **Evidence about a key that this machine records has one pinned producer.** The compiler refuses evidence about a key unless a check of the same name produces it, or a `sources` entry pins its producer: a result for an issue outlives the edit that made it, so no other process may record one. The files a `subject: none` check runs are on the protect list.
7. **Who answers for evidence read by key, age or count is its `authority`.** With `runtime-observed`, a requirement with `subject: key.<name>`, `max_age` or `count` reads this machine's evidence events only, and the control plane is never asked. With `externally-verified` (engine level 13), only the control plane answers: it [holds what a verifier sent](../evidence.md#evidence-about-a-key) and judges the key, the age and the count by its own clock. When it can't be reached, or is too old to read them, the requirement is unmet, whatever the policy says about `unreachable`. The key must be declared `share: cloud`.
8. **A deny says what produces the evidence.** For a check's evidence: call the MCP tool `nodrail_run_check` with the check's name (a person enables it with `nodrail mcp --allow-checks`). For other local evidence: `nodrail evidence run <name> -- <its command>`. For externally verified evidence: that a person starts the verifier's workflow (on the key's branch, for a key read from one), and the `nodrail evidence submit` command its job runs, with the value, the workspace's id, the environment and, for a control plane of your own, its address filled in; only the result file is left to you. A setup whose `.nodrail/connect.json` has no id yet says where to find it, and the next `nodrail apply` writes it.

Receipts are agent-reported: a gate on one proves the step reported a verdict, not that the work was good. For a gate that must hold against the agent itself, require `externally-verified` evidence from CI.

### A gate on a saved query

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - ./policies/push.yaml
keys:
  issue:
    from: ["branch:([A-Z][A-Z0-9]+-\\d+)"]
queries:
  shipped:
    agent: reviewer
    where: { verdict: ship }
    since: 7d
```

```yaml policies/push.yaml
- required_engine_version: 10
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Shipped before a push
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue, where: { count: { min: 1 } } }
    - { agent: reviewer, verdict: ship, subject: revision }
```

Each requirement proves one thing. The query: the reviewer said ship for this issue within the week, in any session. The receipt with `subject: revision`: the reviewer said ship in this session for the code as it is now. A key names the work, not the code, so the query alone doesn't say this code was reviewed (see [What a gate on a key doesn't promise](keys.md#what-a-gate-on-a-key-doesnt-promise)). `nodrail plan` notes a gate that has only that. A receipt with `since` (`{ agent: reviewer, verdict: ship, since: [dev] }`) works too.

On branch `ENG-2` with no ship for it in a week, the push is denied with: `shipped for issue ENG-2 has count 0 in the last 7d, below 1; reviewer must finish a step the query counts (nodrail runs query shipped --key issue=ENG-2 shows them)`.

### A gate on a fresh approval for this issue

A check that asks an approval service about the run's issue, and a gate that wants an approval newer than an hour.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - ./policies/push.yaml
keys:
  issue:
    from: ["branch:([A-Z][A-Z0-9]+-\\d+)"]
shapes:
  approval:
    properties:
      exit_code: { type: integer }
evidence:
  approval:
    shape: approval
    producers: [{ class: runtime-observed }]
    subject: key.issue
checks:
  approval:
    command:
      [sh, -c, 'curl -fsS "https://approvals.example.com/$NODRAIL_KEY_ISSUE"']
    subject: none
```

```yaml policies/push.yaml
- required_engine_version: 10
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Approved before a push
  command: { prefix: git push }
  requires:
    - evidence: approval
      authority: runtime-observed
      subject: key.issue
      max_age: 1h
      where: { exit_code: 0 }
```

On branch `ENG-1` with no approval in the last hour, the push is denied with: `no approval for issue ENG-1 newer than 1h; run check approval: call the MCP tool nodrail_run_check with name approval (a person enables it with nodrail mcp --allow-checks)`. For "two passing test runs on this revision", require `{ evidence: tests, authority: runtime-observed, subject: revision, count: 2 }`.

## Commands

- `nodrail contracts explain <gate>`: what a gate waits for and what satisfies each requirement.
- `nodrail policy test <rules> --cases <file>`: test a gate against recorded runs; a case's `keys` and `history` (earlier runs, each `ago`) test a gate on a query.
- `nodrail policy runs show <run>`: the run's steps and receipts as the hook recorded them.

## See also

- [Gates](../../../sdk/docs/runs.md#gates) and [what counts as a change](../../../sdk/docs/runs.md#what-counts-as-a-change).
- [Receipts](receipts.md), [Evidence](evidence.md), [Recipes: a gate on your own receipt fields](../recipes.md#a-gate-on-your-own-receipt-fields).
