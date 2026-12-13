# Evidence (engine level 5)

A gate can wait for **evidence**: the declared result of a check (tests, a QA pass, a scan) about the exact revision of the work. The grammar and the order of checks are the engine's ([`docs/contracts.md`](../../sdk/docs/contracts.md#evidence-requirements-enforced-engine-level-5), S05 on C01). This page covers the commands that produce evidence and what `plan` says about it.

> Every field, with examples: [Evidence](objects/evidence.md) and [Check](objects/checks.md). This page explains producers, the check runner and CI.

```yaml
- required_engine_version: 5
- contracts:
    shapes:
      ci-result:
        properties:
          status: { values: [passed, failed], report: true }
          tests: { type: integer, min: 0, report: true }
    evidence:
      ci-tests:
        shape: ci-result
        producers:
          - { class: runtime-observed }
          - { class: externally-verified, verifier: github-actions }
        subject: revision
- gate: Tested before a push
  command: { prefix: git push }
  requires:
    - {
        evidence: ci-tests,
        authority: runtime-observed,
        subject: revision,
        where: { status: passed },
      }
  otherwise: deny
```

With `subject: revision`, a requirement is met only by the latest event about **this** revision: the commit, the tracked changes and the untracked files git doesn't ignore. An old result never opens a gate for new work, and passing a gate never allows what no rule allows.

## Who produces it

| Producer              | Command                                                                                            | Where it is kept                                                               | What it can satisfy                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `runtime-observed`    | `nodrail evidence run <name> -- <command>`, on this machine                                        | the ledger folder (`.git/nodrail/runs/evidence/<name>.jsonl`), never committed | local gates asking for `runtime-observed` or less; never a control-plane gate  |
| `runtime-observed`    | `nodrail_run_check` from `nodrail mcp --allow-checks`, for a check `nodrail.yaml` declares (below) | the ledger folder (`.git/nodrail/runs/evidence/<name>.jsonl`), never committed | local gates asking for `runtime-observed` or less; never a control-plane gate  |
| `externally-verified` | `nodrail evidence submit <name>` in a GitHub Actions job                                           | The control plane, checked against a verifier                                  | every authority, local (the hook asks the control plane) and the control plane |

A URL, a provider name or an exit code in the payload proves nothing: who produced the evidence is the runtime's or the verifier's to say, never the value's.

## `nodrail evidence run <name> -- <command>`

Runs a check and records what it observed:

1. Reads the work's revision.
2. Runs the command with `NODRAIL_EVIDENCE_OUT` set to a temporary file. The command writes its result there as one JSON object (16 KiB at most).
3. Reads the revision again. If it changed while the command ran, the subject is unknown (`null`): the result is about neither revision and never meets a requirement.
4. Validates the result against the evidence's pinned contract and appends the event.

Pass the executable and its arguments after `--`. Windows package-manager
launchers such as `npm.cmd` also work. To use pipes or redirects inside the
check, name the shell explicitly, as in the example below.

| What the command did                                     | Recorded state                                         |
| -------------------------------------------------------- | ------------------------------------------------------ |
| Wrote a value that follows the contract                  | `valid`, with the value (kept on this machine only)    |
| Wrote something that doesn't                             | `invalid`, with the paths and codes, without the value |
| Wrote nothing (or an empty file), whatever its exit code | `missing`                                              |

The command's exit code is recorded but is never a value: a check that exits 0 without writing a result is `missing`. `evidence run` exits with the command's own code when that isn't 0, 1 when the result is `missing` or `invalid`, and 0 otherwise.

```sh
nodrail evidence run ci-tests -- sh -c 'npm test && echo "{\"status\":\"passed\",\"tests\":$(cat .count)}" > "$NODRAIL_EVIDENCE_OUT"'
```

**Only a person runs it.** Local runtime-observed evidence is worth something only if agents can't make it up, so a gate that reads it needs the **setup guard**: the policy hook with the protect list, which refuses `nodrail` run by an agent. With the protect list, the hook also checks each call for writes to the run ledger (`.git/nodrail`, or `NODRAIL_LEDGER` when set), all of `.git`, the check runner's folder (`~/.nodrail/checks`), the person's git config (`~/.gitconfig`, `~/.config/git/config`, `$XDG_CONFIG_HOME/git/config`), and the setup's folders (`.nodrail`, `.claude`, …). It checks:

- file tools (Write, Edit, a patch) on a path there: denied;
- the words of a shell command, as written and as the shell joins quoted pieces (`".git/nod""rail/…"`): a command naming a path there is denied, and so is a wildcard that could match one, by its pattern or by what it matches on disk now (`.gi?/…`, `sub/g*` through a link to `.git`);
- where those words are read from: the folder the call runs in, and every folder the line can move to first. Moves are read from each simple command as the shell splits it, redirections aside (`cd</dev/null ..` is `cd ..`), by the command's name however it is quoted (`c\d`, `"c"d`, `$'cd'`) or wrapped (`command cd`), and inside a line a shell on the same line runs (`bash -c '…'`, `eval`, `| sh`, a heredoc): `cd`, `pushd`, and an option that runs a program elsewhere, attached or not (`git -C ..`, `-C..`, `--git-dir`, `--work-tree`, `env -C`/`--chdir`, `make -C`/`--directory`, `tar -C`, `--dir`, `--cwd`, `--prefix`, `sudo -D`). Each folder is read from every folder before it, in a loop or function as often as it could run; at most 32 folders or moves. `cd "$(git rev-parse --show-toplevel)"` (or unquoted, or in backticks) is the repository's top folder, `$PWD` the call's folder, and `$HOME`, `~` and a bare `cd` the home folder, unless the line sets `HOME` or `PWD`. On Windows, where the agent's shell is Git Bash and `\` is an escape, `C:/x`, a quoted `'C:\x'` and Git Bash's `/c/x` are drive paths; a path is the same file in any case there, as it is on macOS, and on Linux only in its own case. Any other folder can't be known before the line runs: `cd` to a variable or `$(…)`, `-`, `+N`, `~user`, two folders (zsh), `popd`, a `pushd` with none, a name the shell expands in place of `cd` (`$(echo cd)`, `${X:-cd}`), a link made on the same line, zsh's `AUTO_CD`, a path from `/` that names no drive in Git Bash on Windows (`/tmp`, which Git's mounts place), and `cd name` when CDPATH is set (on the line, in any spelling, or in the hook's environment). After such a move, a word could be read from anywhere, so the line is denied, naming the word, when one could reach the setup from there: a word that is `.`, `..` or only climbs (`../..`, `x/..`); one the shell expands (a variable, `$(…)`, a wildcard or brace); one with a path segment, compared without case, that a path on the protect list has (`nodrail.yaml`, `agents`, `skills`, `.git`, `config`); and an absolute or `~/` path onto a protected place. The move's own folder word and every value the line assigns are checked for what they name literally (`"$D/.claude"`, `D=$PWD/../agents/skills/qa`). Bare options and a command's own name aren't path words; an option's `=value` and a redirection's target are. So `cd "$(git rev-parse --show-toplevel)" && pnpm test`, `pushd "$D" && make`, `cd "$X" && git diff main` and `git -C "$D" status` run, and `cd "$X" && rm nodrail.yaml`, `… && rm -rf .`, `… && rm *` are denied;
- a link (`ln`, `link`, `cp -s`) whose target is a protected folder, inside one or above one (`..`, the project folder): denied. A line that makes a link and runs anything after it is judged whole, as a compound command;
- a recursive copy, move or sync (`cp -r`, `mv`, `install`, `ditto`, `rsync -a`) into a protected folder: denied. Into a folder that holds one, such as the project folder, it is denied only when it would create or overwrite one: a source named like it (`cp -r sub/fake/.claude .`), or a contents copy (`SRC/.`, `SRC/*`, rsync's `SRC/`) whose source holds such a name or can't be read, and always when another part of the same line runs before it (`… && cp -R sub/x/. ./`), since that part can change the source first. `cp -r sub/deep .` and `mkdir -p dist && rsync -a src/ dist/` are left to the rules. Archives can't be read from the line, so `tar -x` and `unzip` into such a folder are denied unless `-C`/`-d` points elsewhere.

- `git config` writing anywhere but the repository's own config: `--global`, `--system`, `--file`/`-f` and `--edit`/`-e`, after any `git -C <dir>` or `-c` chain, behind a prefix (`env`, `sudo`, `VAR=value`), anywhere in a chain, and inside a quoted line a shell runs (`sh -c "…"`): denied. The person's git config is theirs: a filter driver there runs in every repository, so an agent that could write it could make an edited file read as committed. `git config <key> <value>` in the repository, and reads such as `git config --get`, are left to the rules.

Git itself changes `.git` as usual: `git commit` names no path there.

**This is a control, not a sandbox.** Reading shell commands is best effort: a path built when the command runs (a variable, `$(…)`, `eval`, a script, a program that writes files on its own) isn't seen. Neither is a folder a program changes to or writes into by its own options or code: `find .. -delete`, `find .. -execdir`, `cp -t ..`, `install -t ..`, `ln -t ..`, `rsync -a x ..`, `python -c 'os.chdir("..")'`, `perl -e 'chdir'`, `node -e 'process.chdir()'`. After a move whose folder can't be known, a word naming a file inside a protected folder by a name the protect list doesn't have (`cd "$D" && echo x > SKILL.md`, with `D` read from a file) isn't seen either, nor what a program does there on its own (`git clean`, `make`). A rule that allows compound commands, or a program that runs arbitrary code (`npm test`, `make`, an interpreter), can write the ledger. So can `git apply` or `patch` with a patch the agent wrote: the files it creates (`.claude/settings.local.json`, say) are in the patch, not on the command line. Don't allow them beyond exact rules if you need the guarantee. Where local evidence must hold, don't allow write-capable shell commands beyond exact ones, or run the agent in a sandbox. The machine's owner is never constrained (below).

## Run a project-declared check through MCP

The local MCP server can expose `nodrail_run_check` when its operator starts it with `nodrail mcp --allow-checks`. The project declares the executable and arguments in its committed, locked `nodrail.yaml`. The tool accepts only a check name, so an agent cannot supply another command. The operator must choose which agents receive access to this tool. A [job](jobs.md#run-a-job) in a project that declares checks, where a rule allows some agent `tool: checks`, gives its headless host this server itself, named `checks` (never to Codex in a read-only sandbox); the policy decides which agent may call it. A check runs the project's own commands, so allowing it to an agent that can change code lets that agent run code it wrote.

```yaml
checks:
  typecheck:
    command: [pnpm, check]
    timeout_seconds: 300
    setup:
      command: [pnpm, install, --frozen-lockfile, --offline]
      timeout_seconds: 600
  release-tests:
    command: [pnpm, test]
    subject: commit
```

**What the server refuses to start with.** `--allow-checks` reads `nodrail.yaml` and `nodrail.lock.yaml` once, at start, and refuses to register any check when:

- either file is a link, resolves outside the git work tree, or differs from the version committed at HEAD, as git compares them: hashed from the work tree with the person's line-ending settings, so a CRLF checkout of an LF commit is unchanged;
- `nodrail.yaml` isn't the file the lock recorded (its sha256 differs from the lock's);
- the folder isn't in a git work tree: a check's result is bound to its revision.

So a check's command, setup or mapping changes only through a commit, and the team reviews that change the way it reviews any other: in the pull request. A change to either file while the server runs refuses every later call; restart the server after reviewing it. Each event records `observed.definition`, the sha256 of the check's definition as it ran, so a result from a changed check is visible.

**What a check's result is about.** The `subject` of a check is one of:

| `subject`         | The check runs on                                                                                             | Its result is bound to                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `work` (default)  | HEAD's files, with the tracked changes and the untracked files git doesn't ignore as the live tree holds them | the work's revision: the commit, those changes and those untracked files                                                                     |
| `commit`          | HEAD's files alone; the check refuses to run while the tree has any change or untracked file                  | the commit's revision, the one CI evidence for it has                                                                                        |
| `none` (level 10) | a copy of the work, as with `work`; the command reads the run's key value from `NODRAIL_KEY_<NAME>`           | the run's value of the key its evidence declares (`subject: key.<name>`), such as an approval for this issue; never a value the agent passes |

An untracked file that git doesn't ignore is part of the work's revision and of the copy, whoever wrote it. For a gate on a push or a pull request, declare `subject: commit`: the result is about exactly what is pushed.

**Where a check runs.** Each run happens in a copy, never in the live checkout:

1. Reads the work's revision, with git hardened (below). When it can't be read, no check runs, and the answer says why.
2. Writes HEAD's files from git's object store (`git ls-tree`, `git cat-file --batch`), with no checkout, hook or fsmonitor. With `subject: work`, it then copies each tracked change and untracked, not-ignored file byte for byte from the live tree, including files the index hides (assume-unchanged, skip-worktree) that differ from it. A file Git LFS stores is copied as the live tree holds it, which git compares equal to the commit's. A commit with a submodule, a file reached through a linked folder, or a link (tracked or untracked) whose target is absolute or leads outside the copy is refused.
3. Hashes every file of the copy with `git hash-object --no-filters` against the blob it should be, and reads the live revision again: if either differs, nothing runs.
4. Runs the check's `setup`, if it declares one, then its `command`, in the copy (in the same subfolder the server runs in). After each, it hashes the copy's files again: a setup or a command that changed one of them records nothing. Both may add files.
5. Records the event for that revision and removes the copy.

The copies live in the person's checks folder, `~/.nodrail/checks` (readable by this user only), outside every work tree, so a resolver that climbs folders from the copy, such as Node's `node_modules` lookup, never reaches the live checkout's ignored files. The server and the setup guard, which protects the folder like the ledger, find it from the home folder, whatever temp folder each is given. The server refuses to start when a folder above it holds a `node_modules`, which a check's tools would load from by climbing out of the copy; move it away. A check runs with `GIT_CEILING_DIRECTORIES` set to the checks folder, so git in a check finds no repository above its copy. Each copy has a marker with the id and start time of the server that made it and of the check's process group. At the next start, a copy whose server no longer runs (an id now held by a process with another start time counts as gone) is removed, and the process group its check left running is killed. A server stopped by SIGTERM, SIGINT or its client closing stdin kills the running check and removes its copy.

Nothing git ignores is in the copy. The trade-off is cost. Without `setup`, a check that needs installed dependencies, generated code or local settings fails there. A `setup` command gets them, declared by the team: for example `pnpm install --frozen-lockfile --offline` from the package manager's store, which needs no network when the store is warm. Each run pays for writing the whole tree, hashing it three times, and the setup; a large repository or a cold install makes every run slower. Reading the revision and building the copy has a budget of 120 seconds. If setup exits non-zero or times out (`timeout_seconds`, 300 by default), the check doesn't run and nothing is recorded; the answer carries setup's exit code and the end of its output. The copy has no `.git`, so a check that runs git commands needs another way.

**Git, hardened.** The attack surface is config an agent can change with an ordinary git command in the repository; the person's system and global config are theirs. So every git command that reads a revision, here and in the hook:

- reads the person's system and global config as git does for them: `safe.directory`, `core.excludesFile` and line endings apply;
- runs only one filter driver, from any config level: Git LFS's, exactly as `git lfs install` writes it (`clean = git-lfs clean -- %f`, `smudge = git-lfs smudge -- %f`, `process = git-lfs filter-process`, `required = true`), or `git lfs install --skip-smudge` (`smudge = git-lfs smudge --skip -- %f`, `process = git-lfs filter-process --skip`). A clean tree with Git LFS reads as its commit. When tracked files use any other driver, or Git LFS's with any value changed, the revision is unknown, and the reason names the driver. A driver could clean an edited file into the commit's blob, so the edit would read as committed;
- drops the caller's `GIT_*` variables, and uses no replace refs;
- runs nothing any config names: `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `--no-ext-diff`, `--no-textconv`, and `--ignore-submodules=none`;
- reads the revision as unknown when the repository's own config (`.git/config`, or a worktree's) includes other files. A filter driver no tracked file uses is turned off;
- reads files the index hides from git's diff (assume-unchanged, skip-worktree) from the work tree, as their own part of the revision: one that differs from its index entry changes the revision, so a hidden edit can't pass as the commit, and a sparse checkout reads as its commit.

The revision includes the untracked files git doesn't ignore, by name and content, as the person's excludes decide. When the revision can't be read, the hook's denial, the simulator and `nodrail evidence show` say why and what to do. Reading it needs git 2.31 or later (`git config --show-scope`, and the `GIT_CONFIG_*` variables through which drivers are turned off); with an older git the revision is unknown, and the reason says so. Every git command runs with constant options: a path goes on stdin, or once as `--path=<path>`, never as an argument git could read as an option.

**Processes.** A check's command, and its setup, see only `PATH`, `PATHEXT`, `HOME`, `TEMP`/`TMP`/`TMPDIR`, `LANG`, `CI`, and on Windows `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `SystemRoot` and `ComSpec`, plus `GIT_CEILING_DIRECTORIES`. On POSIX each starts in its own process group: on a timeout the whole group is killed, and once the command exits, whatever it left in its group is killed too. A descendant that starts its own session leaves the group and isn't. On Windows the tree is killed with `taskkill /T /F` on a timeout, while the command is still running; a process it leaves behind after exiting on its own isn't found, because Windows offers no tree for an exited process without native code, and an exited PID is never killed. A run that timed out is recorded with the exit code of the kill (`137`, 128 + SIGKILL, on POSIX) and answers `timed_out: true`.

**What is recorded.** The check runner observes four fields and gives a run no meaning of its own:

| Field         | Value                                                                                        |
| ------------- | -------------------------------------------------------------------------------------------- |
| `exit_code`   | The command's exit code; 128 + the signal when a signal ended it; 127 when it couldn't start |
| `started_at`  | When the command started                                                                     |
| `finished_at` | When it finished                                                                             |
| `definition`  | `sha256:` over the check's name and its definition as `nodrail.yaml` resolves it             |

The event keeps all four under `observed`. The value validated against the evidence's contract has each of them that the contract's shape declares, plus any field the check's `record` derives (below). The team's contract decides what is valid evidence; a gate's `where` decides what counts. A result the contract refuses is recorded as invalid evidence, which never meets a requirement. Each check name must be declared as runtime-observed evidence with a contract the team writes.

Only the check runner's own events count for a check's evidence: `plan` pins each check's evidence to the producer `runtime:check` (a `sources` entry in the locked policy, below). An event that `nodrail evidence run`, or anything else, recorded under that name never meets a gate, and `evidence run` refuses the name.

**The answer.** The tool answers with the event id, the revision, what it observed, the validation state and issues, and the end of the command's stdout and stderr (at most 4 KiB each, with what looks like a secret redacted) for diagnosing a failure. The output stays in that answer: it is never written to the ledger or the evidence value, and never leaves the machine.

### What local check evidence can and can't stop

Local runtime-observed evidence stops accidents and casual gaming: a stale result, a result for other work, a command the agent picked, a file planted where git ignores it, a check edited without review, a result written by another local producer, and an agent limited to the host's file tools and the rules' allowed commands. It doesn't stop an agent that can run arbitrary shell commands as the same user. Such an agent can write the copy while a check reads it and put it back before the check exits, plant files in folders above the checks folder, write the person's git config in a way the guard can't see (a script, a variable, a program that writes it), kill or replace the server, or edit the ledger through a path the guard can't see. The guard denies the common ways to write the person's git config (above), and only Git LFS's own filter driver is trusted, so a changed driver makes the revision unknown rather than clean. The guard reads commands as written; it is not a sandbox. A check and its setup run project code with the MCP process's permissions and can reach the network and the rest of the machine; use an isolated environment for untrusted check commands.

A gate that must hold against such an agent requires `authority: externally-verified` evidence from CI (below), which nothing on the agent's machine can write. What the agent can still do is start the CI job: see [What an agent can still do](#what-an-agent-can-still-do).

### Contracts for a check

One contract reads the exit code, and the gate asks for 0. This page's examples are a starting point; every name in them is the team's:

```yaml
- required_engine_version: 6
- contracts:
    shapes:
      check-run:
        properties:
          exit_code: { type: integer }
    evidence:
      typecheck:
        shape: check-run
        producers: [{ class: runtime-observed }]
        subject: revision
- gate: Checked before deploying
  command: { prefix: pnpm deploy }
  requires:
    - {
        evidence: typecheck,
        authority: runtime-observed,
        subject: revision,
        where: { exit_code: 0 },
      }
  otherwise: deny
```

A contract that accepts only a successful run (`exit_code: { type: integer, min: 0, max: 0 }`) records any other run as invalid evidence, so the gate needs no `where`. A contract that accepts failures too keeps them as valid evidence for a report or a view; then the `where` is what keeps the gate shut.

A contract written in other words, such as `status: { values: [passed] }`, asks for a field the check doesn't observe. The check derives it with a declared mapping, `record`: `from` an observed field (`exit_code`), and `map` from its value, written as text, to the recorded value, with `"*"` for any other. A value with no entry and no `"*"` records nothing.

```yaml
checks:
  typecheck:
    command: [pnpm, check]
    record:
      status: { from: exit_code, map: { "0": passed, "*": failed } }
```

`plan` notes, for information:

- each gate on a declared check whose contract accepts a run that exits non-zero, and whose requirement has no `where`: such a gate opens on a failed run;
- each gate on a declared check whose contract refuses even a run that exits 0, for example a contract that asks for `status` with no `record` for it: such a gate never opens.

Either way, `nodrail evidence show <name>` says whether the gate is met. Rerun the check after a fix: only the latest result for the current revision counts.

The project chooses evidence names, check commands, setup, subjects, gates, allowed agents, action scopes and sequencing. The same check can be gated on a tool call, a dispatch or another supported action. A project can also use `nodrail evidence run` for evidence that isn't a declared check when it needs a custom result payload.

### Pinning evidence to one local producer

A `sources` entry in a rule file (engine level 5, in that file) pins evidence to the one local producer whose runtime-observed events count for it, by the id that producer records: `runtime:check` for the check runner, `cli:evidence-run` for `nodrail evidence run`.

```yaml
- required_engine_version: 5
- sources:
    evidence: { ci-tests: cli:evidence-run }
```

`plan` writes one for every check `nodrail.yaml` declares, so a check whose evidence isn't declared as runtime-observed evidence in the policy is refused when the project is locked. An evidence is pinned once across the policy. The pin is local: what the control plane checks for externally verified evidence doesn't change. A producer id is only as strong as the ledger guard: it names the program that recorded an event, and anything that can write the ledger can write any id.

`plan` fails activation when the guard isn't on (for example a settings file that sets `disableAllHooks`): "runtime-observed evidence needs the setup guard". There is no command that records evidence from a file.

**The trust boundary.** Local evidence is protected from the agent by the hook, not from the machine's owner: the ledger is a plain file the person can edit, as are the run and budget records ([runs](../../sdk/docs/runs.md), [budgets](budgets.md)). It proves what ran on this machine to the people who trust this machine, not attestation to anyone else. For evidence that holds beyond it, require `authority: externally-verified` from a verifier (below).

`--policy <file>` reads one rule file instead of the project's locked policy.

## `nodrail evidence show <name>`

The events recorded here, newest first (state, subject, exit code, contract), whether each is about the current revision, and for each gate requirement reading it whether it is met here now, with the engine's explanation when it isn't. `--json` prints the events, values included: they are this machine's.

## `nodrail evidence submit <name> --result <file>`

From a GitHub Actions job, sends a result to the control plane as externally verified evidence:

```yaml
permissions:
  id-token: write
  contents: read
steps:
  - uses: actions/checkout@v4
  - run: npm test -- --json > result.json
  - run: npx @nodrail/cli evidence submit ci-tests --result result.json --workspace "$NODRAIL_WORKSPACE" -e production
    env:
      NODRAIL_WORKSPACE: ${{ vars.NODRAIL_WORKSPACE }}
```

- The job asks GitHub for an OIDC token whose audience is `<Nodrail URL>/w/<workspace>` (`ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, which `id-token: write` provides), and posts `{ workspace, environment, evidence, event_key, commit, contract, value }` (and for evidence about a key, `subject: { key, value, project }`) to `POST /api/v1/evidence` with it. No Nodrail token is involved, and personal tokens can't submit evidence.
- The control plane accepts it only from a **verifier** an admin created (Settings → Verifiers): the repository and the exact `job_workflow_ref`, ideally a reusable workflow on a protected branch. The commit must be the token's `sha`; the control plane computes the subject from it, so the evidence matches a local work tree that is clean at exactly that commit. A job workflow (`.github/workflows/nodrail-job-*.yml`, or any workflow an active verifier lets send [job runs](jobs.md#in-the-control-plane)) is refused (`job-workflow`): it runs an agent.
- Use `push` or `workflow_dispatch` runs: a `pull_request` run builds a merge commit, which never matches a local head, and the control plane refuses it.
- `commit` is `GITHUB_SHA`, else `HEAD`. `contract` is the evidence's digest in the locked policy; the control plane refuses a value validated against another revision of the contract. `--key` tells apart several events of one evidence in one run (default `default`).
- Retries send the same body, which the control plane answers idempotently. Exit codes: **0** stored (valid or invalid), **3** refused (the code is printed, for example `producer-not-allowed`), **4** the control plane not reached after three attempts.

### Evidence about a key

Evidence declared `subject: key.<name>` is about one value of a declared [key](objects/keys.md), such as an approval for one issue, whatever the commit. A verifier sends it, the control plane holds it, and a gate on any machine asks for it (engine level 13):

```yaml
- required_engine_version: 13
- contracts:
    keys:
      issue: { from: ["branch:([A-Z]+-\\d+)"], share: cloud }
    shapes:
      approval:
        properties:
          status: { values: [approved, refused], report: true }
    evidence:
      approval:
        shape: approval
        producers: [{ class: externally-verified, verifier: approvals }]
        subject: key.issue
- gate: Approved before a push
  id: approved
  command: { prefix: git push }
  requires:
    - evidence: approval
      authority: externally-verified
      subject: key.issue
      max_age: 1h
      where: { status: approved }
  otherwise: deny
```

First, an administrator creates the [GitHub environment](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) `approvals` in the repository's settings, with **required reviewers**. Do it before the workflow runs: GitHub creates an environment it doesn't find, with no protection, and the job would then approve with nobody involved.

The job runs on the issue's branch, so it takes two workflows. The one that sends the approval is a reusable workflow on `main`, which holds whatever the issue's branch says:

```yaml
# .github/workflows/approve-issue.yml, on main
on: workflow_call
jobs:
  approve:
    runs-on: ubuntu-latest
    environment: approvals # waits for its required reviewers, once they are set
    permissions: { id-token: write, contents: read }
    steps:
      - uses: actions/checkout@v4
        with: { ref: main } # the reviewed policy, never the branch's files
      - run: echo '{"status":"approved"}' > approval.json
      - run: npx @nodrail/cli evidence submit approval --result approval.json --workspace "$NODRAIL_WORKSPACE" -e production
        env:
          NODRAIL_WORKSPACE: ${{ vars.NODRAIL_WORKSPACE }}
```

```yaml
# .github/workflows/approve.yml, on main and on the issue's branch, where a person starts it
on: workflow_dispatch
jobs:
  approve:
    permissions: { id-token: write, contents: read }
    uses: acme/shop/.github/workflows/approve-issue.yml@main
```

`approve.yml` has to be in both places: GitHub offers **Run workflow** only for a workflow on the default branch, and runs the copy on the branch chosen. A branch from before it was added needs `main` merged in.

The verifier `approvals` names the repository `acme/shop` and the `job_workflow_ref` `acme/shop/.github/workflows/approve-issue.yml@refs/heads/main`. Protect `main`, so a change to that file is reviewed.

**A key with a `branch:` source needs the reusable workflow.** For a job in one, GitHub's token has the calling run's branch in `ref` and the reusable workflow's path and ref in `job_workflow_ref` ([GitHub's reference](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-with-reusable-workflows)). So `ref` can be `ENG-1` while the verifier still matches one fixed workflow. An ordinary workflow started on `ENG-1` is that branch's own copy, and `job_workflow_ref` can't stay fixed: every branch would need its own verifier (`verifier-unknown`). Call it by its full name and `@main`: with `./`, GitHub runs the copy in the caller's commit.

- **Which value.** `--for <value>` says it. Without it, the CLI reads the key's `branch:` source from the branch the job runs on, else its `env:` source.
- **Who vouches for the value.** For a key with a `branch:` source, the control plane reads the branch from the `ref` GitHub signed into the job's token, with the key's own expression, and refuses any other value (`key-mismatch`): a job on `ENG-2` can't approve `ENG-1`, and neither can one on `main`. It is checked again whenever a gate asks, against the key as the published policy declares it then: after a stricter `branch:` or `pattern`, an approval the key no longer allows stops counting (`key_mismatch`), until a job that may speak for the value sends another. The latest result decides here too: one that is no longer allowed hides an older one that still is, and sending the approval again, from a job that may, opens the gate. For a key with no `branch:` source, the value is the job's word, held only to the key's `pattern`: whoever can start the verifier's workflow with a value of their choice can approve that value.
- **Whose project.** The evidence belongs to the project whose `id` is in `nodrail.yaml`. Another project's evidence for the same value never counts, and neither does another workspace's.
- **Which run it opens the gate for.** The one whose [pinned value](objects/keys.md) it is. A run's value is fixed once set, and the gate reads its sources again at each call: in a session that began on `ENG-1` and switched to the branch `ENG-2`, the gate holds, and neither issue's approval opens it there. Start another session for another issue. What such a gate [doesn't promise](objects/keys.md#what-a-gate-on-a-key-doesnt-promise) holds for evidence too.
- **Age and count.** `max_age` counts from when the control plane received the evidence, by its own clock. `count` is passing results in a row, counted back from the latest; a result that fails starts it again. Sending the same result again for the same run adds nothing and makes nothing newer. Another run, another attempt of it, or another `--key` in one run is another result.
- **What is kept.** The value is stored only as a digest of the workspace, the project, the key and the value.
- **What it needs.** The policy published to that environment (`nodrail apply` in a project connected with `decide: cloud`), and the key declared `share: cloud`. A control plane that doesn't list `evidence.keyed` is refused when you apply.

#### What an agent can still do

An agent can't write this evidence, but it acts with the developer's access. With their git credentials or `gh`, it can push a branch named `ENG-1` and start the trusted workflow there, and GitHub's token then rightly says `ENG-1`. That the branch matches proves which issue the approval is for, not that a person approved it. So have the workflow wait for a person:

- Give the sending job a [GitHub environment](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments) with **required reviewers**, created before the first run, as above. Name it in the reusable workflow, where a branch can't take it out.
- Turn on **Prevent self-review**, and turn off the administrators' bypass. Choose reviewers whose credentials aren't on a machine an agent uses: an agent with a reviewer's `gh` login can approve as them.
- On GitHub's Free, Pro and Team plans, required reviewers are for public repositories only. Elsewhere, have the job ask the system where people approve, and send what it answers.

Evidence that measures something, such as a test run, needs no person: starting the job again only measures it again.

Without Node, the same with curl:

```sh
JWT=$(curl -sS -H "Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
  "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=https://app.nodrail.com/w/$NODRAIL_WORKSPACE" | jq -r .value)
curl -sS -X POST https://app.nodrail.com/api/v1/evidence \
  -H "Authorization: Bearer $JWT" -H 'content-type: application/json' \
  -d "{\"workspace\":\"$NODRAIL_WORKSPACE\",\"environment\":\"production\",\"evidence\":\"ci-tests\",\"commit\":\"$GITHUB_SHA\",\"contract\":\"sha256:…\",\"value\":$(cat result.json)}"
```

## How the hook reads externally verified evidence

A host configured with `decide: cloud` reads evidence through
`GET /api/v1/runtime/evidence/status` with its connect credential on Claude
Code, Codex and Copilot. The published workspace revision must pin the
evidence binding and gate requirement. See [the management API's workspace
revision reference](https://nodrail.com/docs/api#workspace-revisions).

For a setup without a `connect:` block, the standalone evidence path works
as follows.

When a gate reads evidence a verifier produces, `apply` writes `.nodrail/evidence.json` (`{ url, workspace_revision }`: the Nodrail URL and the lock's workspace revision) and gives the hook `--evidence` with it. For a call that a gate covers and local evidence doesn't meet, the hook asks the control plane `GET /api/v1/evidence/status` by gate id, requirement index and subject, never with a condition of its own, and waits at most 3 seconds. It sends the person's token from `NODRAIL_TOKEN` (the `read` scope) in the host's environment.

- The revision asked about must be published: `nodrail workspace publish`.
- Offline, unpublished, a token without `read`, a timeout or an error leave the requirement unmet, with the reason. A positive answer is cached for 5 minutes per requirement and subject, except for a requirement with a key, `max_age` or `count`, which is asked again for each call.
- Asked about one of those, the control plane must say it read the key, the age and the count. One that doesn't is too old: the requirement stays unmet, and the deny says so. `unreachable: allow` never applies to an evidence requirement.
- On Copilot, this standalone path reads local evidence only.

## What `plan` and `contracts explain` say

`plan` lists each evidence requirement: its gate, authority, producers and where it is read here, and fails activation when:

- a requirement reads runtime-observed evidence and the setup guard isn't on;
- a verifier it depends on is missing or revoked (`verifier-missing`). `plan` checks verifiers with the control plane when it has a token for it (`NODRAIL_TOKEN` or `nodrail login`); without one it marks the check `?`, and the control plane checks again when the workspace is published.

`nodrail contracts explain <gate>` lists the same per requirement, with its `where` conditions; `contracts explain evidence:<name>` lists the evidence's producers.
