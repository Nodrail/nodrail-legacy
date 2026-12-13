# Query

A saved query is a read of your runs' finished steps that the team names once and reuses: a scorecard, the lessons of the last month, the gates that held. It filters by agent, by any field of a step's record and by declared keys, groups by a field or a key, and measures counts, first-pass rates, gate fail rates and sums. Nodrail gives no query a meaning: you choose what to read. The same query runs on this machine's run ledger or on the control plane.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `queries:`. At most 50.
- **Run by:** `nodrail runs query <name>`, the MCP tool `query_steps` (`nodrail mcp`), a [job's inputs](jobs.md), and a [gate](gates.md)'s `requires[].query` (engine level 10).

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
queries:
  qa-failures: { agent: qa, where: { verdict: fail } }
```

## Full example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
    share: cloud
queries:
  scorecard:
    agent: reviewer
    group_by: revision
    measures: [count, first_pass, gate_fail_rate]
    since: 30d
  cost-by-issue:
    group_by: key.issue
    measures: [count, sum(usage.usd), per_merged(usage.usd)]
    since: 7d
  one-ticket:
    keys: { issue: ENG-123 }
    where: { verdict: [fail, blocked] }
    list: 20
```

## Fields

| Field                         | Type                                                                                 | Default     | Meaning                                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queries.<name>`              | object                                                                               | none        | One query: a lowercase letter, then lowercase letters, digits, `-` and `_`.                                                                                                         |
| `queries.<name>.agent`        | an agent's name                                                                      | every agent | Only this agent's steps.                                                                                                                                                            |
| `queries.<name>.where.<path>` | a value, or a list of up to 20                                                       | none        | Only steps whose record has this value (or one of these) at the path, compared as text: `verdict`, `value.<path>` of a declared receipt.                                            |
| `queries.<name>.keys.<key>`   | a key's value                                                                        | none        | Only steps made under this value of a declared [key](keys.md).                                                                                                                      |
| `queries.<name>.since`        | a window such as `30m`, `24h`, `7d`, at most `90d`                                   | `30d`       | How far back from now.                                                                                                                                                              |
| `queries.<name>.group_by`     | a field path, `revision`, or `key.<name>`                                            | one row     | What each row is.                                                                                                                                                                   |
| `queries.<name>.measures[]`   | `count`, `first_pass`, `gate_fail_rate`, `sum(<path>)`, `per_merged(<path>)`, 1 to 8 | `[count]`   | What each row measures. `first_pass`: of each run's first step of a gated agent, how many the gate accepts. `per_merged`: per merged PR that survived ([outcomes](../outcomes.md)). |
| `queries.<name>.list`         | 1 to the maximum                                                                     | none        | Also list the newest this many matching steps, with their records.                                                                                                                  |

## How it is enforced

A query only reads. Locally it reads the whole records in the run ledger; on the control plane it reads only what each receipt's contract shares, so a `where` on a local field matches nothing there.

A [gate](gates.md) can require a query to reach a count: `requires: [{ query: shipped, per: key.issue, where: { count: { min: 1 } } }]`. In a local project the hook answers it from this clone's run ledger, reading only the run files written inside `since`; in a project connected with `decide: cloud` the control plane counts the steps of every machine of the project, and without its answer the gate holds; `per` binds a key filter to the run's own value. A step counts for the value its run had when the step started (see [Key](keys.md#how-it-is-enforced) for the steps that count for none); the answer's note says how many steps of that value's runs it leaves out. Such a query reads one row: no `group_by`, no `list`, and only `count` or `sum(<path>)`.

## Commands

- `nodrail runs query <name> [--source cloud]`: run a saved query.
- `nodrail mcp`: `query_steps` with the same parameters.

## See also

- [Querying steps](../cli.md#querying-steps), [by the agent's revision](../cli.md#by-the-agents-revision).
- [Recipes: a scorecard as a saved query](../recipes.md#a-scorecard-as-a-saved-query).
