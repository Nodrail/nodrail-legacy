# Check

A check is a command your team declares once, such as the tests or the type checker, that agents may ask Nodrail to run but never change. Its result is recorded as runtime-observed [evidence](evidence.md) about the exact revision it ran on, so a [gate](gates.md) can wait for "the tests passed on this code". The agent supplies only the check's name: the command, its setup and how its result is read are in the committed, locked `nodrail.yaml`.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `checks:`, each with an `evidence` entry of the same name declared `runtime-observed`.
- **Run by:** `nodrail mcp --allow-checks` (the `nodrail_run_check` tool), or a [job](jobs.md) whose rules allow `tool: checks`. Each run happens in a fresh copy of the work outside the repository, never in the live checkout.
- **Pinned by:** `plan`, which writes a `sources` entry pinning each check's evidence to the producer `runtime:check`.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
shapes:
  check-run:
    properties:
      exit_code: { type: integer }
evidence:
  typecheck:
    shape: check-run
    producers: [{ class: runtime-observed }]
    subject: revision
checks:
  typecheck:
    command: [pnpm, check]
```

## Full example

A check that installs dependencies offline first, runs on the commit alone, and records a `status` the team's contract asks for.

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
shapes:
  test-run:
    properties:
      status: { values: [passed, failed], report: true }
      exit_code: { type: integer }
evidence:
  release-tests:
    shape: test-run
    producers: [{ class: runtime-observed }]
    subject: revision
checks:
  release-tests:
    command: [pnpm, test]
    timeout_seconds: 600
    subject: commit
    setup:
      command: [pnpm, install, --frozen-lockfile, --offline]
      timeout_seconds: 900
    record:
      status: { from: exit_code, map: { "0": passed, "*": failed } }
```

## Fields

| Field                                      | Type                                     | Default  | Meaning                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ---------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks.<name>`                            | object                                   | none     | One check: lowercase letters, digits and `-`. At most 50.                                                                                                                                                                                                                                                                                                                                         |
| `checks.<name>.command[]`                  | argument list, 1 to 64                   | required | The program and its arguments; no shell reads it. Use `[sh, -c, "…"]` for pipes.                                                                                                                                                                                                                                                                                                                  |
| `checks.<name>.timeout_seconds`            | 1 to 900                                 | `120`    | How long the command may run before its process group is killed (`timed_out`).                                                                                                                                                                                                                                                                                                                    |
| `checks.<name>.setup.command[]`            | argument list, 1 to 64                   | none     | Run in the copy first, to get what git doesn't track, such as dependencies. If it fails, the check doesn't run and nothing is recorded.                                                                                                                                                                                                                                                           |
| `checks.<name>.setup.timeout_seconds`      | 1 to 1800                                | `300`    | The setup's time limit.                                                                                                                                                                                                                                                                                                                                                                           |
| `checks.<name>.subject`                    | `work`, `commit` or `none`               | `work`   | `work`: HEAD with the tracked changes and untracked files git doesn't ignore. `commit`: HEAD alone; the check refuses to run on a tree with changes. Use `commit` for a gate on a push. `none` (level 10): the result is about the run's key, not the code; its evidence must declare `subject: key.<name>`, and the check reads the run's value from `NODRAIL_KEY_<NAME>` (`NODRAIL_KEY_ISSUE`). |
| `checks.<name>.record.<field>`             | object, at most 20                       | none     | A field derived from what the runner observed, for a contract that asks for it in its own words.                                                                                                                                                                                                                                                                                                  |
| `checks.<name>.record.<field>.from`        | `exit_code`                              | required | The observed field it is derived from.                                                                                                                                                                                                                                                                                                                                                            |
| `checks.<name>.record.<field>.map.<value>` | text, number or boolean, 1 to 50 entries | required | The observed value, written as text (`"0"`), to the recorded value; `"*"` for any other. A value with no entry and no `"*"` records nothing.                                                                                                                                                                                                                                                      |

The runner observes `exit_code`, `started_at`, `finished_at` and `definition` (the sha256 of the check as declared); the evidence's value holds each of them its shape declares, plus the `record` fields.

## How it is enforced

- The MCP server registers no check when `nodrail.yaml` or the lock is a link, differs from what HEAD has, or doesn't match the lock: a check changes only through a reviewed commit.
- The copy is written from git's objects, hashed against the revision before and after, and run with a minimal environment; a check that changes a tracked file records nothing.
- Only the check runner's own events count for a check's evidence.
- A `subject: none` check still runs in a copy of the work. Its result outlives the run, so the project files its command and setup name as arguments are on the protect list, and `plan` refuses an argument that is a link or a folder. A script named only inside a shell string (`sh -c "./x.sh"`) isn't found: name it as its own argument. Its key value is the run's, read where the key is declared (the hook's pin, a variable, the branch), never an argument from the agent.

- `nodrail policy lock` lists a `subject: none` check that is new, runs something else or is gone under **Checks** in the permission changes, with its command: it runs as you, to look at something outside the work, and the policy judges only the call that starts it. It is compared with the last committed lock (outside git, the lock on disk), which records these checks in a comment line, `# checks:`, that other versions of nodrail skip. A lock without that line gives nothing to compare with: `policy lock` says so, also in a project with no such check, since it can't tell a lock an older nodrail wrote from one whose line was taken out. It says the same when the line can't be read or there are several, and shows each check as added. In git it also names the checks that match the committed lock when that lock wasn't made from the `nodrail.yaml` committed with it: someone may have edited the line.

## Commands

- `nodrail mcp --allow-checks`: expose `nodrail_run_check` to an MCP client. `apply` doesn't set it up: you do, once. When a gate waits for a declared check, `nodrail plan` prints the command for the host, such as `claude mcp add checks -- npx -y @nodrail/cli mcp --allow-checks`.
- `nodrail evidence show <name>`: the latest results and whether each gate is met.

## See also

- [Run a project-declared check through MCP](../evidence.md#run-a-project-declared-check-through-mcp), [Contracts for a check](../evidence.md#contracts-for-a-check).
