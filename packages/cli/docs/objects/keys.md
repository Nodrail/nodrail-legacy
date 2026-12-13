# Key

A key is a value your team groups and limits its runs by: the issue a run works on, a customer, a release train. Nothing is built in: you name each key, list where its value comes from (an environment variable, a field of a dispatch's brief, or the branch name), what a value must look like, and whether it may leave the machine. Each run pins its keys' values in its ledger. Then `nodrail runs --key issue=ENG-123` lists a ticket's runs, a [run limit](run-limits.md) `per: key.issue` keeps one session per ticket, a [gate](gates.md) `requires: [{ query: shipped, per: key.issue }]` waits for a ship on this run's ticket, [evidence](evidence.md) `subject: key.issue` records a result such as an approval for it, a [job](jobs.md) sets the key from its event, and spend and PR outcomes add up by it.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `keys:` (or a rule file's `contracts` entry, for a policy used without a project). At most 16.
- **Read by:** the hook, before each call until the run has a value (environment and branch), after each dispatch (brief), when a step starts and finishes, and again for a gate that reads the key.
- **Shared:** only a key declared `share: cloud` ever leaves the machine.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
keys:
  issue:
    from: [env:NODRAIL_ISSUE, "branch:([A-Z][A-Z0-9]+-\\d+)"]
```

## Full example

An issue key read from the branch, else the person's environment, else a dispatch's brief, checked by a pattern and shared with the control plane. A value only the brief gave groups the run but meets no gate. Also a customer key that stays on the machine.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
shapes:
  work-brief:
    properties:
      issue: { type: string, max: 40, report: true }
keys:
  issue:
    from: ["branch:([A-Z][A-Z0-9]+-\\d+)", env:NODRAIL_ISSUE, brief:issue]
    pattern: "[A-Z][A-Z0-9]+-\\d+"
    share: cloud
  customer:
    from: [env:NODRAIL_CUSTOMER]
    share: local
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
spec: { instructions: ./dev.md, brief: work-brief }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: delivery }
spec:
  entry: lead
  members: [lead, dev]
  handoffs: [{ from: lead, to: dev }]
```

```markdown lead.md
Start dev with the issue it works on.
```

```markdown dev.md
Fix the issue in your brief.
```

## Fields

| Field                 | Type                            | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `keys.<name>`         | object                          | none     | One key: a lowercase letter, then lowercase letters, digits and `_`, at most 32 characters. Read as `key.<name>` everywhere.                                                                                                                                                                                                                                 |
| `keys.<name>.from[]`  | 1 to 8 sources, tried in order  | required | `env:<VARIABLE>`: an environment variable of the hook. `brief:<field>`: a field of a dispatch's validated brief, which some brief must declare as a reported, unclassified scalar. `branch:<expression>`: the current branch, read with a regular expression that has exactly one capture group, the value. The first source that yields a valid value wins. |
| `keys.<name>.pattern` | regular expression, at most 200 | none     | What a value must match, whole, whatever its source.                                                                                                                                                                                                                                                                                                         |
| `keys.<name>.share`   | `local` or `cloud`              | `local`  | `cloud` lets the value leave the machine: to a connected control plane, to telemetry spans, and with PR outcomes.                                                                                                                                                                                                                                            |

A value is a letter or digit, then letters, digits and `_ . : # @ + -`, at most 128 characters, compared exactly; anything else is ignored with a warning, never cut or fixed. Expressions use a narrow grammar so a match on any branch takes well under a millisecond: no repeated groups, backreferences or lookarounds.

## How it is enforced

- **A run's key is fixed once set.** The first value a run gets, from any source, is pinned in its ledger as a `run.key` event and stands until the run ends. Another value found later, from an earlier source in `from` too, is recorded as ignored, and the hook warns. The control plane keeps a run's first value the same way. One run covers one issue: to work on another, start another session on its branch, or one with another `NODRAIL_RUN`. A lead that hands out several issues needs one run for each.
- **A step counts for the key it was made under:** the value its run had when the step started. It counts for none when:
  - the run had no value yet, or the step's brief names another value than the run's. If subagents start at the same time and one of their briefs names another value, none of them counts, because the host doesn't say which start belongs to which brief;
  - the environment and the branch, read in the folder the step works in when it starts and when it finishes, give another value. A folder whose branch names no value is fine: a reviewer in a worktree of its own often has one;
  - no dispatch is recorded that it could have started from, such as a subagent the host starts by itself.

  A subagent that once counted for none stays so when it is resumed or given more work. Start a new one.

- **A gate that reads a key checks it again at the call.** A requirement with `per: key.<name>`, or on evidence with `subject: key.<name>`, reads the key's `env:` and `branch:` sources together, in the order `from` lists them, in the folder the call runs in. It holds when they give another value than the run's, or when the run's value came from the branch and they give none now (a detached HEAD, a rebase). The deny names both values and where each comes from. Calls that no such gate covers, and run limits, don't check. Recording evidence about a key is refused in the same cases.
- **The source listed first decides.** With `env:` first and the variable set, a later branch switch doesn't hold the run. If the branch should decide, list `branch:` first. If a branch name matches by accident (`UTF-8-fix`), add a `pattern`, or rename the branch. Claude Code names the branch of a subagent's own worktree `worktree-agent-<id>`, so the expression mustn't match that.
- **A value only a brief gave meets no gate.** An agent writes a dispatch's brief, so a value that came from one and that neither the environment nor the branch confirms groups the run, and limits count it, but the gate holds and the run's steps count for no value. A [job's](jobs.md) field can meet a gate: its trigger fills it in, and the run reads it from the key's `env:` source.
- **The command a gate covers runs where the key was read.** After a `cd` to a folder of the same repository, written out, the key is read in that folder. For a key with a `branch:` source, the gate refuses a command that:
  - changes branch before the part the gate covers, as in `git switch main && git push`, or goes to any other folder, such as one a variable names. Run them in separate calls;
  - points git at another folder or repository (`git -C`, `--git-dir`, `--work-tree`, `GIT_DIR=` in front);
  - has a word that gives another value through the key's `branch:` expression, such as `git push origin ENG-2` in a run on `ENG-1`. This is a guard against accidents, not a protection: a script or a variable can hold the name. Text with spaces, such as a title, isn't read, and the branch checked out may be named whatever it gives.

  This holds under `unmatched: deny`, the default. Under `unmatched: allow`, a gate on a command prefix doesn't cover a line that is judged as a whole: see [How a decision is made](../../../sdk/docs/rules.md#how-a-decision-is-made).

- **After renaming a branch, start a new session.** The run keeps the value the old name gave, so a gate on the key holds if the new name gives another.

`NODRAIL_RUN` is read from the environment the host was started with, not from a command an agent runs. Whoever starts the host chooses the run, so list a `branch:` source on a key that a gate reads: then a run named for one issue doesn't meet the gate on another issue's branch.

### What a gate on a key doesn't promise

A key names the work, not the code. Pair the gate with a requirement on the code: a receipt with `since`, or one with `subject: revision` (see [A gate on a saved query](gates.md#a-gate-on-a-saved-query)). `nodrail plan` notes a gate that has none. On its own, a gate on a key doesn't cover:

- code brought into the branch from elsewhere: a merge, a cherry-pick, a copy;
- an issue that already shipped: a new session on a branch named after it passes;
- work done before the run had a value: the first branch that names one sets it;
- what a push sends when the command doesn't name it: a commit id, `--all`, `--mirror`, or a push setting made in an earlier call;
- a review in a folder whose branch names no value, or on a detached HEAD: it counts for the run's;
- a switch and back between two reads, or one made by another process after the hook read the branch;
- a switch inside the same command that the command doesn't show: one made by a script, a tool or a git alias.

The control plane keeps only the keys its live policy declares `share: cloud`, whatever a hook sends. A key read from the branch leaves inside the branch name whatever its `share`, because connected hooks send the run's key, `<repo>/<branch>`.

## Commands

- `nodrail runs --key issue=ENG-123`: a key's runs.
- `nodrail runs query <name>` and MCP `query_steps` with `group_by: key.issue`.

## See also

- [Keys](../../../sdk/docs/runs.md#keys), [Recipes: group runs by a ticket key](../recipes.md#group-runs-by-a-ticket-key).
