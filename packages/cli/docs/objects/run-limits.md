# Run limit

A run limit caps how many runs, sessions, subagent dispatches or tool calls are active at once: two runs in the project, one session per issue, one dispatch per customer, two heavy test suites at a time. A call of a run that finds the limit full is denied, naming the run that holds it, and the agent changes course: retrying works once a slot is free. Nothing waits for a person. A limit may hold a call for a declared number of seconds while another call holds its slot (`wait`). Use it when several agents work in one repository at once, or to keep two sessions off the same issue.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** a rule file, as an entry with `run_limit:` (engine level 6; `unreachable` needs 11, `count: calls` and `across: machine` 12).
- **Counted by:** the control plane, for a project connected with `decide: cloud`. Some kinds also work on one machine without one: a limit across the project that counts sessions, dispatches or calls (`per: key.<name>`, `per: brief.<field>` or `count: calls`), kept in `.git/nodrail/leases.json`; any limit `across: machine`, which every clone of the repository on this machine shares, kept in `~/.nodrail/leases/<repository>/`; and a `mode: warn` limit, which denies nothing. Limits that count calls or count across the machine are counted only by the hook: a project connected with `decide: cloud` can't use one yet.

## Minimal example

One session per issue, on this machine. The issue comes from a [key](keys.md).

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/limits.yaml
keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
```

```yaml policies/limits.yaml
- required_engine_version: 6
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
```

## Full example

For a connected project: two runs at a time in the environment, and one session per shared issue key, refusing a call with no issue.

```yaml rules
- required_engine_version: 6
- contracts:
    keys:
      issue:
        from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
        share: cloud
- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: environment
  mode: deny
- run_limit: One session per issue
  id: one-per-issue
  max_active_runs: 1
  per: key.issue
  count: sessions
  missing: deny
```

## A limit that counts calls

`count: calls` holds a slot for each tool call its matcher covers, from the call's start to its outcome. The matcher is a [rule's](rules.md): `command`, or `tool`, `operation` and `resource`, with `condition`. A chain holds a slot when any of its commands matches. Two heavy test suites at a time, in every worktree of this clone (with `across: machine`, in every clone on this machine):

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/limits.yaml
```

```yaml policies/limits.yaml
- required_engine_version: 12
- run_limit: Two heavy suites at a time
  id: heavy
  max_active_runs: 2
  count: calls
  command: { prefix: pnpm test:e2e }
```

A third call is denied, naming the session that holds the oldest slot, and retrying works once one ends. A slot is given back at the call's outcome (Claude Code's `PostToolUse` or `PostToolUseFailure`, Codex's and Copilot's `postToolUse`), or, except on Codex, when its session's turn ends. A call whose outcome never comes (its process was killed) holds its slot for 10 minutes from its start: nothing else its session does renews it. A subagent's call is given back by its outcome or, except on Codex, its subagent's stop, not by the main agent's turn ending, as a background subagent works on past it. On each host:

- **Claude Code and Copilot:** every outcome gives the slot back.
- **Codex:** a command that exits while its call waits gives its slot back, whatever its exit code. A command can outlive its turn there, so neither a turn's end nor a subagent's stop gives anything back: a command still running then holds its slot until the agent waits for it to finish, or for 10 minutes from its start. A call the person rejects or interrupts, or one that can't start, has no outcome there and holds its slot for the 10 minutes too. `plan` says so. A person can free a slot sooner with `nodrail leases release <session> --confirm-ended`, while the session is still open too, as after a rejected call. It frees everything that session holds, including the slot of a command still running, so check first that none is.
- **A background call** (`run_in_background: true`, or a command a lone `&` sends to the background, `nohup` included) ends before its work does, so a limit that counts calls blocks it, or warns with `mode: warn`.

**It guards against mistakes, not a determined agent.** The agent spells its commands, and the matcher sees only how a command is spelled: a script that runs the suite, a redirection the engine can't take apart, or a shell function hides it from a `command` matcher. Count calls to keep well-meaning agents from overloading a machine; keep what must never run with a deny rule and a sandbox.

## A call that waits for a slot

With `wait: <seconds>` (1 to 10, engine level 12), a call that finds the limit full is held while another call holds its slot: the hook looks at the lease stores four times a second without taking their locks, and asks for the slot only when every store it counts in looks free, so it lets the call in as soon as one frees. When the time is up it denies, naming the holder as the last look saw it and [when to retry](#when-to-retry). The whole check keeps to its wait plus 1 s, lock waits included, and at most half a second more to record the wait, so with the 5 s the hook may wait for its run's lock it stays under the tightest host's limit: Copilot's hook has 20 s, past which a call goes through. A waiting call holds nothing, so one stopped mid-wait leaves no lease. Polling gives no order: two waiting calls take a freed slot in no set order, and exactly one gets it. Only a limit the hook counts may wait (sessions, dispatches or calls across the project, or anything across the machine), and not one that only warns.

```yaml rules
- required_engine_version: 12
- run_limit: One heavy suite at a time
  id: heavy
  max_active_runs: 1
  count: calls
  command: { prefix: pnpm test:e2e }
  wait: 10
```

### When to retry

A limit that counts calls or dispatches keeps how long its last 20 calls took, from each one's start to its outcome. When it is full, the refusal estimates when a slot frees from them: `This call waited 5 s for a slot; retry after about 4 min, an estimate from how long 12 recent calls under this limit took.` The estimate is the median of the calls that ran longer than the oldest holder has so far, less the time it has already run; the number is how many those are. For a limit that counts calls it is never later than the end of the holder's lease. A limit without `wait` gives it too, and one that only warns doesn't, as its call goes ahead.

With fewer than 3 calls that ran that long, the refusal says it doesn't know: `This call waited 5 s for a slot. Retry after 5 s or more: too few recent calls say when a slot frees.`

The times are in `durations.json`, beside the limit's leases: each names the limit, its length and when it ended, and goes after 30 days. Only an outcome adds one, so a killed call, or a failed one on Codex, adds none, and one that outlives its 10-minute lease may add none. Nothing is decided on this file: if it is missing or changed, the same calls are denied.

### Is the wait long enough?

Each call that waited is recorded in the run ledger as [`run.waited`](../../../sdk/docs/runs.md#calls-that-waited-for-a-slot), up to 1,000 for a run: which limit held it, how long it waited, and whether it was `admitted` or `denied`. `nodrail runs audit` and `nodrail leases list` sum them up by limit, beside how long its calls take:

```text
LIMIT  WAITED  GOT IN  DENIED  TYPICAL WAIT  LONGEST WAIT  ITS CALLS TAKE
heavy  4       1       3       7.5 s         10 s          4 min, at most 5 min (last 3)
heavy: 3 of 4 waits ended in a denial, 2 after 10 s, the longest a call may wait.
```

Calls that take minutes outlast any wait, so a call that meets one is usually denied and has to come back. Once a run has 1,000 waits it records no more, and both commands note that later ones are missing. The waits are this clone's: a limit `across: machine` also holds calls in other clones, which record theirs in their own ledger. Audit mode holds no call, so it records no wait.

## A limit across this machine

`across: machine` counts in every clone and worktree of the repository on this machine: the repository is named by the first root commit of what it has checked out, so no remote setting moves it. Before its first commit it is named by its origin's host/owner/name (case ignored on GitHub, GitLab and Bitbucket), and without a remote by its git folder. A fork shares its upstream's store, as they share a root; a branch with a history of its own (an orphan branch) counts in another one. Its leases are kept in `~/.nodrail/leases/<repository>/leases.json`, under the same lock, written whole, with values and session ids only as digests. The setup guard keeps agents' commands out of `~/.nodrail/leases`, and a store that can't be read refuses every call it counts. It counts whatever `count` says, runs included: a run's sessions on this machine. Outside a Git repository it can't name the repository, so it blocks. `nodrail leases list --machine` shows its leases, and `nodrail leases release <session> --confirm-ended --machine` frees a session's. `nodrail stop` gives back the stopped run's leases in both stores, as other clones don't read its ledger. Code the agent runs (not its commands, which the guard checks) can still delete the store and free every slot: like every local limit, it guards against mistakes.

## Fields

A run limit has `id`, `title`, `desc` and `enabled` as [every entry](rules.md#every-entry) does, and `override`, which only replaces.

| Field                                                   | Type                                        | Default    | Meaning                                                                                                                                                                                                                            |
| ------------------------------------------------------- | ------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run_limit`                                             | text, at most 200                           | required   | The limit's unique name.                                                                                                                                                                                                           |
| `max_active_runs`                                       | 1 to 1000                                   | required   | How many may be active at once (per value, with `per`).                                                                                                                                                                            |
| `across`                                                | `project`, `environment` or `machine`       | `project`  | Count in the enrolled project (without a control plane, this clone), in the whole environment, or on this machine: every clone of the repository on it.                                                                            |
| `per`                                                   | `key.<name>` or `brief.<field>`             | none       | Count per value of a declared [key](keys.md), or of a field of a subagent's brief (a reported, unclassified scalar some brief declares).                                                                                           |
| `count`                                                 | `runs`, `sessions`, `dispatches` or `calls` | from `per` | What is counted: `per: key.<name>` counts live sessions, `per: brief.<field>` counts dispatches, no `per` counts runs. `calls` counts the tool calls its matcher covers.                                                           |
| `command`, `tool`, `operation`, `resource`, `condition` | as a [rule's](rules.md)                     | none       | With `count: calls`, and only then: which calls hold a slot, as a rule with the same fields matches them.                                                                                                                          |
| `missing`                                               | `skip` or `deny`                            | `skip`     | A call with no value for `per`: not counted, or refused with where a value comes from.                                                                                                                                             |
| `mode`                                                  | `deny` or `warn`                            | `deny`     | `warn` lets the call go ahead and writes the same reason as a warning.                                                                                                                                                             |
| `unreachable`                                           | `deny` or `allow`                           | `deny`     | When the control plane can't answer: block the call, or let it go ahead uncounted, recorded in the run ledger. See [When the control plane can't answer](connect.md#when-the-control-plane-cant-answer).                           |
| `wait`                                                  | 1 to 10 seconds                             | none       | Hold a call that finds the limit full for up to this long while another call holds its slot, then let it in, or deny it naming the holder and when to retry. Only a limit the hook counts (across project or machine) that denies. |

## How it is enforced

Each session holds its place on a lease that its calls, prompts and stops renew; a session silent for 10 minutes loses it. The control plane's Activity → Live view shows the active runs. Without a control plane, the hook denies every call a limit it can't count covers, and `plan` refuses to activate it. Only keys declared `share: cloud` reach the control plane, so a connected project's `per: key.<name>` needs a shared key.

## Commands

- `nodrail leases list` and `nodrail leases release <ref> --confirm-ended`: the leases held in this clone, and how long calls waited for a slot.
- `nodrail runs audit [--since 24h|7d|30d] [--json]`: how many calls waited, how it ended, and how long the calls under each limit take.
- `nodrail stop <run> --reason <why>` frees what a local run holds; in a connected folder, stop the run in the console (**Activity → Runs**).

## See also

- [Run limits and path locks](../../../sdk/docs/rules.md#run-limits-and-path-locks), [Recipes: one session per ticket](../recipes.md#one-session-per-ticket).
