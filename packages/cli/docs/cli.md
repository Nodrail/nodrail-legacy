# CLI reference (nodrail)

`nodrail` is Nodrail's one command line. It has four parts:

- **Project commands**, offline: `nodrail add`, `nodrail policy lock` and `nodrail policy export --frozen` manage a repository's policy from catalog modules and your own files. See [Playbooks](playbooks.md).
- **Policy commands**, offline: `nodrail policy init`, `validate`, `compile`, `eval`, `test`, `check`, `exec`, `hook` and `runs` check and apply a rules file on your machine.
- **Control plane commands**, with a personal token: `login`, `activity`, `runs`, `run`, `insights` and `rules pull` or `rules push` work with your workspace on the Nodrail control plane, self-hosted or Nodrail Cloud. `mcp` serves the same reads, and the one console's (a run's overview, spend, active runs, PR outcomes, the dashboard), to an MCP client: see [MCP](mcp.md).
- **Runs and CI**, run by a person, never an agent: `stop` and `resume` for a local run ([Stopping a run](#stopping-a-run)), `outcome submit` from a GitHub Actions job ([PR outcomes](outcomes.md)), and `otel-headers`, which Claude Code itself runs for its usage telemetry ([Agent usage telemetry](telemetry.md)).

The project and policy commands need no account and send nothing anywhere.

`plan` and `apply` (preview) set up the desired state in `nodrail.yaml` on each agent host: Claude Code, Codex or Copilot. For the versions they have been tested with, what each host proves, migration notes and limits, see [Compatibility](compatibility.md).

Receipt contracts are enforced by the hook on Claude Code and Copilot; briefs and `nodrail contracts render`, `validate`, `explain` and `test` are a preview: see [Declared contracts](contracts.md).

## Install

Use Node.js 22 or later.

```sh
npm i -g @nodrail/cli
nodrail --help
```

With pnpm, run `pnpm setup` once so pnpm has a folder for global commands, then `pnpm add --global @nodrail/cli`.

`nodrail --version` prints the version. `nodrail --help` lists every command; `nodrail <command> --help` prints that command's lines and flags.

## Project commands

Run these in the folder that holds `nodrail.yaml`, usually the root of your repository. [Playbooks](playbooks.md) explains the project files, the lock and the review output.

| Command                           | What it does                                                                               | Exit code                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `add <@nodrail/module \| ./file>` | Adds a catalog module or a local file, and updates the lock                                | 0 done, 1 refused                                                                                                           |
| `policy lock`                     | Shows the permission changes since the last lock, records them                             | 0 done or up to date, 1 refused                                                                                             |
| `policy export --frozen`          | Prints the locked policy as one rules file                                                 | 0 printed, 1 anything differs from the lock                                                                                 |
| `example` (preview)               | Copies an example project out of the package                                               | 0 copied, 1 the folder isn't empty                                                                                          |
| `plan` (preview)                  | Shows what `nodrail apply` would set up for the team                                       | 0 could apply, 1 something blocks it (or, with `--require-active`, the current hook is missing, inactive, or in watch mode) |
| `apply` (preview)                 | Sets the team up on its host, after showing the plan                                       | 0 done or nothing to do, 1 refused                                                                                          |
| `destroy` (preview)               | Takes out what `apply` set up, after showing what                                          | 0 done or nothing to do, 1 refused                                                                                          |
| `observe <folder>` (preview)      | Records the project's status in `~/.nodrail/observations/`; the session-start hook runs it | always 0                                                                                                                    |
| `status` (preview)                | Each host as `apply` set it up, next to what is there now                                  | 0 in step and enforced, 1 drift, an older revision, the policy not enforced, or nothing set up                              |
| `plugin fetch [name]` (preview)   | Copies a plugin from git at its pinned commit                                              | 0 done or matches, 1 refused or (`--check`) differs                                                                         |

Usage mistakes exit with 2, such as `policy export` without `--frozen`.

### `add`

```sh
nodrail add @nodrail/open-reviewed-pr
nodrail add @nodrail/open-reviewed-pr@1.0.0
nodrail add ./policies/team.yaml
```

`add` writes `nodrail.yaml`, creating it when it is missing, and `nodrail.lock.yaml`. It works offline: the catalog ships inside the package. A module is added once, under its own name, even if you add it again or by another name. Comments, entries and their order in `nodrail.yaml` are kept.

A module that needs values is added with them empty and is reported as `configuration required`. Give them under `with:` in `nodrail.yaml`, then run `nodrail policy lock`.

`@nodrail/x@1.0.0` asks for that exact version. A version the catalog doesn't have is refused, and nothing changes.

A local import is a `.yaml` file inside the project, written as `./` or `../` and a path. A file outside the project, including through a link, is refused. So are an import cycle and a set of files that doesn't compile. When `add` refuses, both files stay as they were.

`add` changes the project's files only. It installs no hook and runs nothing.

### `policy lock`

```sh
nodrail policy lock
```

`lock` compiles the project, prints who gains or loses which actions since the last lock, then the lines of the effective policy that changed, and records the result in `nodrail.lock.yaml`. When the lock already matches it prints `nodrail.lock.yaml is up to date.` and writes nothing; it still shows a change to the policy or to a remote server that isn't committed yet.

It refuses when a catalog module's files don't match the hashes in the lock at the same version, when a value isn't valid, such as a wildcard where a module needs one exact repository, or when the project doesn't compile.

### `policy export --frozen`

```sh
nodrail policy export --frozen > effective.yaml
```

`export --frozen` checks every file against the lock, offline, and prints one ordinary rules file on stdout. It refuses, printing nothing on stdout and the reason on stderr, when:

- `nodrail.yaml` or a local file changed since it was locked, or a locked file is no longer imported;
- a catalog module's files don't match the lock;
- a module still needs a value;
- the lock was made by a newer engine level than this `nodrail` has;
- a change to the project was interrupted.

Each message says what to run next, usually `nodrail policy lock`.

A shell redirect empties the target file before `nodrail` runs. In CI, export to a temporary file and replace the deployed file only on success:

```sh
nodrail policy export --frozen > effective.yaml.tmp && mv effective.yaml.tmp effective.yaml
```

### `import` (preview)

```sh
nodrail import
nodrail import ~/team/agents --skills ~/team/skills --into agents
nodrail import --agents "~/work/**/reviewer*.md" --mcp ./servers.json --dry-run
nodrail import --user --prefer claude --yes
nodrail import --follow-links --dry-run
nodrail import --plugin ./vendor/desk-kit --dry-run
```

Brings the agents, skills and MCP servers you already have into `nodrail.yaml`: from Claude Code (`.claude/agents`, `.claude/skills`, `.mcp.json`), Codex (`.codex/agents`, `.agents/skills`, `[mcp_servers]` in `.codex/config.toml`) and Copilot (`.github/agents`, `.github/skills`, `.github/mcp.json`) in this folder, and from any folder, glob or file you point it at. `--user` also reads your own `~/.claude`, `~/.codex`, `~/.agents` and `~/.copilot` agents and skills. It shows what it would write and everything it can't carry, then asks; `--yes` doesn't ask, `--dry-run` only shows, and without a terminal it shows and writes nothing unless `--yes`. `--strict` stops when anything can't be carried or a file is skipped, `--force` writes over a `nodrail.yaml` or file already there, `--allow-skill <name>` copies a skill that has hooks, `allowed-tools` or [commands of its own](import.md#skills-that-run-commands-by-themselves), and `--prefer claude|codex|copilot` settles an agent the hosts describe differently. A `.md` file without agent frontmatter, such as notes beside your agents, and an agent file over 1 MB are skipped and listed. It follows a link only when where it leads stays inside the project or the folder you pointed at; any other link is skipped and listed. `--follow-links` also reads, read only, an agent file in a host's own agents folder that is a link to a regular file outside the project; every other link out stays skipped. Each file read from outside the project is listed. An agent file or skill folder already in the project, outside the folders nodrail writes, is referenced with `from` where it is; `--copy` copies everything in instead. `--plugin <folder>` reads a Claude Code plugin's agents, skills and MCP servers, and names its hooks, commands and everything else it can't carry ([A Claude Code plugin](import.md#a-claude-code-plugin)). See [Bring your existing setup](import.md).

### `eject` (preview)

```
nodrail eject reviewer
nodrail eject --all
```

Writes an Agent read `from` a host file out in full: its fields in the resource file, its instructions in `<name>.md` beside it, and `from` taken away. What `apply` writes stays the same; run `nodrail policy lock` to review the change. `--force` writes over an instructions file already there with other text.

### `example` (preview)

```sh
nodrail example
nodrail example support-desk ./desk
```

Lists the example projects shipped in the package, or copies one into a new or empty folder, with its lock, ready for `nodrail plan ./desk --runtime claude-code` or `--runtime codex`. Nothing is fetched. `support-desk` is a two-agent team, marketing and support, with a skill, a handbook to search, an outbox to publish to and a policy that decides who may do which; its README is a walkthrough on both hosts, including swapping the handbook for a search service of your own.

### `plan` (preview)

```sh
nodrail plan
nodrail plan ./project --runtime codex
nodrail plan --json
```

`plan` reads the [team's resources](playbooks.md#give-the-roles-to-your-agents-preview) and shows what `nodrail apply` would set up for the host `runtime` names. It only reads: it writes no file and installs nothing. It plans the project in this folder, or in the folder you name. Each Agent read `from` a host file is shown resolved, with the sha256 of the file read; what such a file says that an Agent can't carry is a note, and `--strict` (on `plan` and `apply`) makes it a problem.

One `nodrail.yaml` can set up several hosts with `runtimes: [claude-code, codex, copilot]`; then `--runtime` picks one, on `plan` and on `apply`. Without it, or with a host the file doesn't list, nothing is planned. Each host keeps its own record of what it wrote, so both can be set up in the same folder: a file both need, such as the effective policy, is shared, and a file one host no longer needs stays while the other uses it. For `runtime: claude-code` it plans:

| File                       | What it holds                                                                                                                                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.claude/agents/<name>.md` | Each team member: its description, model, tools, disallowed tools, effort, skills to preload, and its instructions as the body                                                                                                                                                                |
| `.claude/skills/<skill>/`  | Each member's skill folders, copied                                                                                                                                                                                                                                                           |
| `.nodrail/effective.yaml`  | The locked policy, exactly what `policy export --frozen` prints                                                                                                                                                                                                                               |
| `.nodrail/protected.txt`   | Every file the setup is made from, and every host's folders (`.claude`, `.codex`, `.agents`, `.nodrail`), which the hook keeps from agents                                                                                                                                                    |
| `.claude/settings.json`    | `"agent"` set to the team's entry agent, when it has one, and a `PreToolUse` hook running `nodrail policy hook` on that policy with `onFailure: "block"`, plus the other events the policy needs (see [Hook events](#hook-events-apply-installs)). Other settings and hooks stay as they are. |

With [jobs](jobs.md) that run on GitHub Actions, it also plans each one's workflow, `.github/workflows/nodrail-job-<name>.yml`, whatever the host, and says for every job where it runs and what starts it. With [tool connections](playbooks.md#tool-connections-preview), it also plans `.nodrail/connections.json`, which the hook reads, and, for Claude Code, each connection in `.mcp.json` and in `enabledMcpjsonServers` in `.claude/settings.json`, next to your own servers; for Codex, in `[mcp_servers]` in `.codex/config.toml`. It shows each connection's command line and which secret it gets, checks that each secret is set, and starts nothing: `apply` starts each connection once to list its tools, only after you accept. With [telemetry](playbooks.md#telemetry-preview), it plans `.nodrail/telemetry.json`, passes it to both hosts' hooks, checks the header secrets, and says how sending went.

Each file is marked `+` to create, `~` to update, `-` to remove, `=` unchanged, or `!` when apply would refuse. A file that already holds exactly what nodrail would write is `=` and stays yours: nodrail never removes it later. Settings behind a link, or with `disableAllHooks` on, are `!`. apply updates or removes only files it wrote, as recorded in `.nodrail/setup-state.json`, and only while they still hold what it wrote. A file already there that nodrail didn't write, one edited since, a path through a link, and an `"agent"` setting someone else chose are all `!`.

It also checks that the policy matches the lock, that `claude` 2.1.295 or later and `nodrail` are on `PATH` (the hook runs `nodrail`; with `onFailure: "block"`, a missing one blocks every tool call), and that skills hold no links. `plan` exits with 1 when anything is marked `!`.

For `runtime: codex` it plans:

| File                                                | What it holds                                                                                                                                                                                                                                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `.codex/config.toml`                                | The entry agent's instructions as `developer_instructions`, its model and effort. The session you start is the entry agent; without one, it is your own.                                                                                                                       |
| `.codex/agents/<name>.toml`                         | Each other member (every member, without an entry): name, description, instructions, model and `model_reasoning_effort`. A Claude Code model (an alias such as `haiku`, or a Claude model's name) is left out, which `plan` says: Codex starts that agent on its default model |
| `.agents/skills/<skill>/`                           | Each member's skill folders, copied                                                                                                                                                                                                                                            |
| `.codex/hooks.json`                                 | A `PreToolUse` hook running `nodrail policy hook` on the policy, plus the other events the policy needs (see [Hook events](#hook-events-apply-installs))                                                                                                                       |
| `.nodrail/effective.yaml`, `.nodrail/protected.txt` | The locked policy and the protected files, the same as for Claude Code                                                                                                                                                                                                         |

nodrail owns these files whole: one that is already there and wasn't written by nodrail is `!`. The hook runs with `--host codex`. It checks for `codex` 0.169.0 or later.

Codex runs a project's config and hooks only after you trust them, and nodrail never does that for you. Until you have, Codex runs your agents without the policy. Once `apply` has written the files:

1. Open `codex` in the folder and trust it.
2. Run `/hooks` in Codex and trust nodrail's hook.

`plan` and `apply` ask Codex whether it runs nodrail's hook here, through `codex app-server`, without changing anything. Until it does, `plan` and `apply` explain which trust step is missing. `apply` succeeds once the files are written and leaves Codex stopped until you trust the hook. Use `plan --require-active` to require a current, enforcing hook. In watch mode a trusted hook records decisions and lets ordinary calls continue. The hook names the policy by its full path, because Codex runs hooks in the folder you started it in; after moving the project, run `apply` again and trust the hook again. When Codex can't run `nodrail` at all, the hook answers with a deny, so Codex blocks the call rather than letting it through. Codex reads files through its shell (`cat`, `sed -n`, `rg`): the hook judges those as the file reads they are, so a policy that allows reading files lets Codex read them, and the same secret rules hold. Codex on Windows isn't set up yet.

For `runtime: copilot` (GitHub Copilot CLI) it plans:

| File                                                | What it holds                                                                                                                                                                                      |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.github/agents/<name>.agent.md`                    | Each member: name, description, tools and instructions. Start the session as the entry agent with `copilot --agent <entry>`.                                                                       |
| `.github/skills/<skill>/`                           | Each member's skill folders, copied                                                                                                                                                                |
| `.github/mcp.json`                                  | The connections, as MCP servers nodrail starts, when there are any                                                                                                                                 |
| `.github/hooks/nodrail.json`                        | A `preToolUse` hook running `nodrail policy hook --host copilot` on the policy, the session-start observer, and the other events the policy needs (see [Hook events](#hook-events-apply-installs)) |
| `.nodrail/effective.yaml`, `.nodrail/protected.txt` | The locked policy and the protected files, the same as for the other hosts                                                                                                                         |

- **How calls are judged:** the hook reads each of Copilot's calls as the Claude Code call it is, so the same rules decide. `bash` is `Bash`, `view` is `Read`, `create` is `Write`, `edit` is `Edit`, `rg` is `Grep`, `task` is a subagent, and `<server>-<tool>` is the connection's tool. An `apply_patch` is judged once per file it names, and the first deny wins.
- **No asking:** a review is a deny, because Copilot's hook can't ask.
- **Failures:** a hook that fails denies the call. A hook that times out lets it through, so the hook allows itself 20 seconds.
- **Agent identity:** Copilot doesn't say which agent made a call, so every call, a subagent's included, is judged as the entry agent's.
- **Plugins** aren't set up for Copilot yet.
- **Version:** it checks for `copilot` 1.0.114 or later.

Copilot runs a project's hooks and MCP servers only in a folder you trust, and nodrail never trusts it for you. Open `copilot` in the folder and choose to remember it. `plan` and `status` read Copilot's trusted folders (`trustedFolders` in `~/.copilot/config.json`) to say whether it runs nodrail's hook here. A `disableAllHooks` in `.github/copilot/settings*.json`, `.claude/settings*.json` or `~/.copilot/settings.json` is shown as `!`. Copilot also runs a project's Claude Code hooks: nodrail's then judges Copilot's calls the same way.

### Hook events apply installs

`apply` installs only the events the locked policy needs; `plan` lists the hook file with the rest. Every one runs `nodrail policy hook`, except the session-start observer, which runs `nodrail observe`. Only the call event decides: none of the others is ever refused.

| Event (Claude Code, Codex, Copilot)                                                         | Installed when                                                                                                                                 | What the hook does with it                                                            |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `PreToolUse`, `PreToolUse`, `preToolUse`                                                    | always                                                                                                                                         | Judges the call                                                                       |
| `SubagentStart` and `SubagentStop`, the same on Codex, `subagentStart` and `subagentStop`   | the policy has gates, budgets or receipt contracts, or the project is connected (`decide: cloud`)                                              | Records a run's steps and reads each step's receipt                                   |
| —, `UserPromptSubmit`, —                                                                    | Codex, the same as the subagent events                                                                                                         | A re-tasked agent's later turn is a step of its own                                   |
| `PostToolUse` and `PostToolUseFailure`, `PostToolUse`, `postToolUse`                        | numeric budgets, a `failures` loop guard or local dispatch limits, or a connected project (Codex: no loop guard, as it has only `PostToolUse`) | Settles budget reservations, counts failed calls and gives a counted call's slot back |
| `SessionStart`, `UserPromptSubmit`, `Notification`, `Stop`, `SessionEnd` (Claude Code only) | a connected project, or a run limit counted locally                                                                                            | Heartbeats; gives back the run slot, path locks and key leases when the session ends  |
| `SessionStart` (policy hook, Claude Code only)                                              | telemetry budgets                                                                                                                              | Tells a session that starts with one used up                                          |
| `SessionStart`, `SessionStart`, `sessionStart` (observer)                                   | unless `observe: { sessionStart: false }`                                                                                                      | Records what is set up, for `status` and the inventory                                |

Copilot's hooks run with a 20 second limit, because a hook that times out there lets the call through. Claude Code's and Codex's run with the host's default. What each host can enforce is in [Compatibility](compatibility.md#capabilities-per-host).

#### Revision, activation and the other host

`plan` starts with the reviewed revision it sets up, from the lock: `Revision: workspace 0d3971b91508, policy 2e28ae1c4035`. `apply` records it for the host in `.nodrail/setup-state.json`, so `plan --json` shows both the revision it would set up (`revision`) and the one each host here was last applied from (`applied`).

Whether apply _could_ go ahead (`ready`, the exit code) is one question; whether the host enforces the policy is another. `plan` reports whether the hook is installed and active and whether the locked policy revision is pending. `Policy hook: <state>, <why>` gives the activation detail, also available as `activation` with `--json`:

| State        | Meaning                                                                                                                                                                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verified`   | The host said it runs nodrail's hook here. Codex is asked.                                                                                                                                                                                                                                        |
| `configured` | The hook is in place and no settings file turns hooks off: `disableAllHooks` in `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR`), `.claude/settings.local.json` or the managed settings, or `allowManagedHooksOnly` in the managed settings. Claude Code has no trust step and can't be asked. |
| `inactive`   | It doesn't run yet; the reason says what to do, such as trusting the hook in Codex or running `apply`.                                                                                                                                                                                            |
| `unknown`    | The host couldn't be asked, such as `codex` missing from `PATH`.                                                                                                                                                                                                                                  |

With `connect:` and `decide: cloud` (see [Connect to Nodrail](playbooks.md#connect-to-nodrail)), `plan` also compares the policy live in that environment with the lock, using your own token for that address (`nodrail login --url <address>`). It reports one of:

- **in sync**
- **apply publishes** the lock, with what it adds, changes and removes
- **drift:** the live policy differs from the lock. Review the rules and bring any changes you need to keep into the repo before applying.
- **takeover:** a different project owns the environment's live policy. Review the owner and enrolled hosts with `nodrail plan --replace-live`, then use `nodrail apply --replace-live` to confirm. This applies even when the rules are identical.
- **enrollment:** the original enrolling user can use `apply` to recover a lost credential. When a workspace admin revokes an enrollment, they must explicitly rotate its credential in Agents to reactivate it.

Workspace admins can grant or revoke another policy writer's project-level access via `POST /api/v1/projects/access?workspace=<slug>` with an `agents:manage` token. Send `action` as `grant-apply` or `revoke-apply`, with `project_id` and `user_id`. To bind an existing agent explicitly, send `action` as `bind-agent`, with `project_id` and the `agent` key.

Connected plans show the project and destination, policy version and counts,
agent changes and the number of setup files that would change. Use
`nodrail plan --details` to expand the checks and every rule and file change.

Use `nodrail connect <url> --workspace <slug> --environment <slug>` to set the
destination, sign in if needed, update the lock and run plan. Add `--runtime`
to choose a host in a project that supports several.

`apply` publishes before it writes any file, and only what `plan` previewed. A change made in between is refused.

`plan` exits with 0 whenever apply could go ahead, whatever the activation. With `--require-active`, `plan` also exits with 1 unless the installed hook matches the plan, is in enforcement mode and is `verified` or `configured`. For Claude Code and Copilot, `configured` is inferred from settings. Exercise an allowed and a denied call to verify live behavior. For connected Claude Code projects, use **Verify the first check-in** in **Agents → Connect a project** and look for the matching decision in Activity. The `active` key stays as before: `true` or `false` for Codex, `null` for Claude Code.

When both hosts are set up in the folder, a change to the shared policy reaches the other host's open sessions at their next tool call; `plan` says so before you apply. If the other host's agents and skills were applied from an older revision, `plan` names the `apply --runtime` that brings them up to date. If `.nodrail/setup-state.json` is missing while nodrail's files are there, `plan` says so: nodrail takes none of them for its own, and overwrites nothing, until you restore the state from a local backup or move the files aside. A damaged state stops `plan` with what to do.

## Upgrade to connect

Install the [published CLI from Get started](https://nodrail.com/docs/get-started#install)
for this workflow. It covers existing standalone plugins, CLI 0.4 projects and
source-built CLI 0.5 projects.

1. Keep the existing workspace, environment and reviewed policy. If resource
   files use `apiVersion: apf.nodrail.com/v1alpha1`, change it to
   `nodrail.com/v1alpha1`. Review any policy that relied on a person clearing a
   tool call. Change those rules to `deny` until the conditions for an explicit
   `allow` are in place. Remove the retired form and notification fields
   flagged by the compiler.
2. For each repository, add [the connect block](https://nodrail.com/docs/get-started#connect)
   for the workspace and environment you already use. Sign in once with
   `nodrail login --url <address>`. Apply enrolls the machine in that
   environment. Keep the standalone credential only for installations that
   still use it.
3. Run these commands from the repository, replacing the runtime for each host
   you use. Resolve any reported live-policy drift in the repository and
   review the plan before applying.

   ```sh
   nodrail policy lock
   nodrail plan --runtime claude-code
   nodrail apply --runtime claude-code
   ```

   If the live policy already belongs to the standalone installation, pull it
   with `nodrail rules pull live-rules.yaml` and review its decisions against
   the locked project policy. When you intend the repository to take ownership,
   rerun both `plan` and `apply` with `--replace-live`.

   This replaces the source-built 0.5 project hook in place. For an offline
   project that stays offline, use `plan` to check whether it needs to be
   relocked before reapplying.

4. Trust the new folder and hook when the host asks. Before opening a new
   session, disable the standalone Nodrail plugin for that host. Use
   `/plugin disable nodrail@nodrail` in Claude Code or
   `codex plugin remove nodrail@nodrail` in Codex. If the plugin protects other
   repositories, migrate those before disabling it globally.
5. Restart existing sessions. Run the configuration check and exercise one
   allowed and one denied call. In the connected environment, look for the two
   corresponding decisions in **Activity**.

   ```sh
   nodrail plan --runtime claude-code --require-active
   ```

### `apply` (preview)

```sh
nodrail apply
nodrail apply ./project --runtime claude-code
nodrail apply --yes
```

`apply` shows the same plan, asks before changing anything, and makes exactly those changes. It refuses while anything is marked `!`, and changes nothing then. Without a terminal it needs `--yes`, which you give once you have read `nodrail plan`; `--json` needs `--yes` too.

It runs as the project's only writer, like `add` and `lock`: a second `nodrail` waits its turn and names the one at work. Inside, it plans again, and if anything differs from what you were shown, it stops without changing anything. Every change is staged first in a journal in your home folder, then made one file at a time, with `.nodrail/setup-state.json` last. If it stops partway, the next `nodrail apply` or `nodrail policy lock` finishes it. A file someone changes while it runs is left alone and named.

A host file `nodrail import` took over as a link is replaced by the file `apply` writes, and `destroy` puts the link back. With `links: write-through` in `nodrail.yaml`, `apply` writes through the link instead, only to the file it led to at import, and `destroy` puts that file's content back and keeps the link. See [Links you keep](import.md#links-you-keep).

Run it again after changing a resource, a skill or a binding, and lock the policy first: it updates only the files that changed and removes the ones no longer needed, such as a member who left the team. With nothing to change it leaves the files as they are. In a connected project, `apply` sends the first setup report to Inventory with the enrolled machine credential. Session starts refresh the report.

The CLI and hook share `~/.nodrail/machine-id`. Upgrades preserve existing
legacy hex and UUID files. If the file is damaged, run
`rm ~/.nodrail/machine-id` (PowerShell: `Remove-Item ~/.nodrail/machine-id`)
and then `nodrail apply` to enroll with a new ID.

With `start: true` in `nodrail.yaml` and a terminal, it then opens the host. Otherwise run `claude` or `codex` in the folder: it starts as the entry agent, behind the policy hook. For Codex, `apply` is done only once Codex runs nodrail's hook; see above.

A session that is already open keeps the agent files, skills and settings it started with, and `apply` says when it changed any: start a new session to use them. The policy is different: the hook reads it at every tool call, so a policy change applies to open sessions from their next call.

To go back to an earlier setup, put back the resources, skills and policy files as they were, for example with `git checkout <commit> -- nodrail.yaml nodrail.lock.yaml resources skills policies`, then run `nodrail apply`. The setup is made from those files alone, so `apply` writes the earlier files back exactly. Files that were yours before nodrail never changed, so there is nothing of yours to restore.

The policy has to cover every call your agents make, including the ones your own instructions ask for. If your user-wide instructions, such as `~/.codex/AGENTS.md` or `~/.claude/CLAUDE.md`, have agents run a command at the start, that command is blocked like any other until a rule allows it.

### `destroy` (preview)

```sh
nodrail destroy
nodrail destroy --runtime codex
nodrail destroy ./project --yes
```

`destroy` takes out what `apply` set up, for every host it set up here, or only the one `--runtime` names. It shows each file and what happens to it, asks, and then makes exactly those changes, as the project's only writer, like `apply`. It reads `.nodrail/setup-state.json`, not `nodrail.yaml`, so it works even when the setup no longer reads.

- **Removed:** the files nodrail wrote that still hold what it wrote, and nodrail's entries in `.claude/settings.json` and `.mcp.json`: the agent it set, its hook, its servers, marketplaces and plugins. A settings file left with nothing is removed, and so is a folder left empty.
- **Put back as they were:** a `.claude/settings.json` or `.mcp.json` you already had, byte for byte (formatting, key order, line endings), while it still holds exactly what `apply` last wrote. If you edited it since, `destroy` never writes over your edit: it takes out only nodrail's entries and keeps every value of yours, but the JSON is written out again with two-space indentation. The file keeps its own permissions, or tighter ones you gave it since. [Where the copies are](#the-copies-destroy-puts-back) says what is kept.
- **Kept:** your own entries and files; any file you edited since nodrail wrote it (marked `!`, and yours from then on); `nodrail.yaml`, `nodrail.lock.yaml` and the files they name; what `nodrail import` recorded in `.nodrail/adopted.json` and `.nodrail/adopted/`, so `apply` can take those files over again (remove both to keep them yours; one you delete after `destroy` isn't put back); each connection's data, which `destroy` names. A file the other host still needs stays for it.
- **Yours to do:** a plugin you installed with `codex plugin add` is installed for every folder, so `destroy` names the `codex plugin remove` to run and doesn't run it.

### The copies destroy puts back

The first time `apply` adds its entries to a settings file you already had, it keeps the file as it was in your home, in `~/.nodrail/originals/<project>/`, readable only by you. They are never in the repository: git is offered no copy, and nothing a commit brings is put back as yours. The setup guard refuses an agent's file tools and shell commands that name the folder. `plan` stops, before anything is written, when the folder or anything in it is a link or is open to other accounts.

- **A copy is deleted** once it is put back, and by the next `apply` or `destroy` after you edited or removed the file, so a secret you took out of the file doesn't stay in the copy longer than that.
- **When the file is no longer JSON**, `destroy` can't take its entries out. It leaves the file, keeps the copy and prints where it is. Delete the copy when you are done with it.
- **The copies belong to one project folder**, by its real path. Each worktree and clone has its own. After you move or rename the folder, `destroy` there takes out only nodrail's entries, and the copy stays under the old path: it is used again if you move the folder back. Deleting a project leaves its copy too: run `nodrail destroy` first, or delete its folder in `~/.nodrail/originals/` (`project` in its `record.json` says whose it is).
- **An older nodrail** (0.13.2 or before) knows nothing of the copies. Its `destroy` takes out its entries, writes the file out again with two-space indentation, and leaves the copy; the next `apply` or `destroy` of this version deletes it. A project an older nodrail set up has no copies, so only the entries come out.

For an enrolled project, `apply` records the enrollment in your home directory so `destroy` can disconnect it even after `.nodrail/connect.json` is edited or removed. This affects every runtime sharing the machine credential. The live policy and audit history stay available. If the control plane cannot confirm revocation, `destroy` exits with code 1 and keeps the credential. Run `nodrail destroy` again after restoring connectivity, or use the console link it prints to revoke the credential. Use `nodrail logout --url <control-plane-url>` to end the personal CLI session.

Sessions already open keep what they started with. Run `nodrail apply` to enroll the machine and set everything up again.

### `status` (preview)

```sh
nodrail status
nodrail status ./project --runtime codex
nodrail status --json
```

For each host `apply` set up here, `status` shows:

- **The revision** it was applied from, and whether the lock has moved on since.
- **The policy hook**: `verified` (Codex says it runs it), `configured` or `inactive`, as `plan` reports it.
- **What changed since apply**: a file nodrail wrote that was edited (`~`) or removed (`-`), and nodrail's entries in Claude Code's settings that are gone or switched off (`!`).
- **What nodrail doesn't manage**: agents, skills, MCP servers, plugins and hooks the host also loads, in this folder or for you in every folder. The hook still decides their tool calls, but not what another hook runs, or a command a skill runs when it loads. They aren't part of the reviewed setup.

When you are logged in to the Nodrail this project uses, it also says when your token expires (in `--json`, under `login`: the `url`, `expiry` as `known`, `never` or `unknown`, and `expires_at`). `nodrail login` and `nodrail whoami` save that date in `~/.nodrail/cli.json` when the server gives it, so `status` asks no server; for a token neither has read yet, or one in `NODRAIL_TOKEN`, it says to run `nodrail whoami`. It never prints any part of the token, and an expired one doesn't change the exit code.

It also says whether the session-start observation is on, and when it last recorded (stale after 24 hours); see [Observation](playbooks.md#observation-preview).

It compares source files with the lock and shows enforcement mode. For a connected policy, it shows when the hook last verified the policy, used its cache or found no usable policy. This is a local record of the last check. For Codex, it asks Codex which hooks it runs. Use `--json` in scripts. Exit code 0 means every host is in step and configured to enforce, the source matches the lock and any connected policy was last verified with the server.

### `plugin fetch` (preview)

```sh
nodrail plugin fetch
nodrail plugin fetch desk-kit --yes
nodrail plugin fetch --check
```

For each plugin `nodrail.yaml` says comes from git (`from: { git, commit, path }`), or the one named, `plugin fetch` reads the plugin's files at that commit and shows what it would add, change and remove in its folder. After you agree, the folder holds exactly those files. Then run `nodrail policy lock` to review them. `--check` writes nothing and exits 1 when a folder differs from its commit. It needs `git`. See [A plugin from git](playbooks.md#a-plugin-from-git).

### `evidence` and `budgets` (engine level 5)

```sh
nodrail evidence run ci-tests -- npm test
nodrail evidence show ci-tests
nodrail evidence submit ci-tests --result result.json --workspace <id> -e production   # in GitHub Actions
nodrail evidence submit approval --for ENG-1 --result result.json --workspace <id> -e production   # about a key
nodrail budgets status
nodrail budgets reconcile claude-code:toolu_01… --released --note "the outbox has no such message"
```

Offline except `submit`, and run by a person, never an agent: the setup guard refuses `nodrail` to agents. `evidence run` records what a check wrote to `$NODRAIL_EVIDENCE_OUT` about the current revision; `submit` sends a CI result to the control plane with the job's OIDC token. `budgets status` reads the local run ledger, and lists telemetry budgets as counted by the control plane; `reconcile` settles a reservation whose outcome is unknown. See [evidence.md](evidence.md) and [budgets.md](budgets.md).

## Policy commands

`nodrail policy <command>` is [`nodrail-policy <command>`](../../sdk/docs/cli.md), the command line of the open-source engine: the same commands, flags, output and exit codes. It uses no token.

| Command                                      | Reference                                                  |
| -------------------------------------------- | ---------------------------------------------------------- |
| `policy init <pack>`                         | [Commands and exit codes](../../sdk/docs/cli.md)           |
| `policy validate`, `compile <rules>`         | [Commands and exit codes](../../sdk/docs/cli.md)           |
| `policy eval <rules>`                        | [`eval`](../../sdk/docs/cli.md#eval)                       |
| `policy test <rules> --cases <file>`         | [`test`](../../sdk/docs/cli.md#test)                       |
| `policy check`, `exec <rules> -- <program>`  | [`check` and `exec`](../../sdk/docs/cli.md#check-and-exec) |
| `policy hook <rules>`                        | [`hook`](../../sdk/docs/cli.md#hook)                       |
| `policy runs [list \| show <run> \| report]` | [`runs`](../../sdk/docs/cli.md#runs)                       |

```sh
nodrail policy init repo-work > rules.yaml
nodrail policy validate rules.yaml
nodrail policy eval rules.yaml --command "git status"
nodrail policy check rules.yaml -- git status
nodrail policy --help
```

`nodrail-policy` keeps working. Hooks and plugins that run it by name need no change, and both answer Claude Code byte for byte alike. Installing `@nodrail/cli` doesn't put `nodrail-policy` on your path: install `@nodrail/sdk` too if something on your machine calls it.

To use `nodrail` in the Claude Code hook, write `nodrail policy hook` where the [quickstart](../../sdk/docs/getting-started.md#connect-claude-code) writes `nodrail-policy hook`.

## Control plane commands

These work with your workspace on the Nodrail control plane, self-hosted or Nodrail Cloud, and need a personal API token, which starts with `ndp_`. They use the [management API (preview)](https://nodrail.com/docs/api).

> **Never give a token that can publish to an agent Nodrail governs.** One holding `rules:write` could rewrite the rules that hold it back. Agents and assistants get `read` tokens.

| Command                                | What it does                                                                                                                                    |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `login`                                | Saves a personal token; `--token-stdin` to pipe it. Warns, as `whoami` does, about a token that never expires or can change the workspace       |
| `logout`                               | Forgets the saved token                                                                                                                         |
| `whoami`                               | The person, workspace, role and scopes behind the token; warns about a token that never expires or can change the workspace                     |
| `activity`                             | Events; `--q`, `--agent`, `--outcome`, `--kind`, `--range`, `--run`                                                                             |
| `runs`                                 | Runs, each with its shared keys, job and job outcome; `--q`, `--agent`, `--outcome`, `--range`, `--key issue=ENG-123`, `--job`, `--job-outcome` |
| `runs query [<name>]`                  | Counts finished steps by any field or key; no token needed (see [Querying steps](#querying-steps))                                              |
| `run <id>`                             | One run and its timeline                                                                                                                        |
| `insights`                             | Decision and rule numbers; `--days 7`, `30` or `90`                                                                                             |
| `rules pull [file]`                    | The rules file, to stdout without a file                                                                                                        |
| `rules push <file>`                    | Previews, shows the difference, asks and publishes                                                                                              |
| `workspace publish [folder]` (preview) | Makes the lock here the revision your team should run, after asking; digests only (`rules:write`)                                               |
| `workspace show [folder]` (preview)    | The team's intended revision, next to the lock here and each host                                                                               |
| `mcp`                                  | Serves these reads, and the one console's, to an MCP client over stdio; see [MCP](mcp.md)                                                       |

```sh
nodrail login
nodrail activity --outcome denied --range 24h
nodrail rules pull rules.yaml
```

`workspace publish` needs the project's stable `id:` in nodrail.yaml: without it, two projects with the same folder name would share one intended revision, so it stops and suggests one. It sends the id, the project's name (its folder's), the lock's workspace and policy digests, and the lock's file paths with their digests. It never sends a file's contents: git carries those. The **Inventory** page then marks each machine applied from another revision as behind. To have machines report there, see [Observation](playbooks.md#observation-preview).

The token comes from `NODRAIL_TOKEN` when it is set, else from `nodrail login`. Tokens, scopes and what each command sends are described in the [management API (preview)](https://nodrail.com/docs/api).

### Options

| Option                 | Meaning                                                             |
| ---------------------- | ------------------------------------------------------------------- |
| `--json`               | Machine-readable output on stdout; notes and questions go to stderr |
| `-e`, `--environment`  | An environment's slug; the workspace's default otherwise            |
| `--url`, `NODRAIL_URL` | Nodrail's address, for self-hosting                                 |
| `-y`, `--yes`          | Don't ask before deciding or publishing                             |
| `--limit`, `--cursor`  | Page size, from 1 to 100, and the next page's cursor                |

Exit codes: `0` done, `1` failed, with the error's code and request ID, `2` the command line was wrong.

## Agent usage telemetry (preview)

| Command                           | What it does                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `otel-headers [<project folder>]` | Prints `{"Authorization":"Bearer <credential>"}` for Claude Code's `otelHeadersHelper`, and nothing else |

With your yes, `nodrail apply` sets this up for Claude Code in your own Claude Code user settings (`$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`), since Claude Code ignores telemetry switches in a repository's settings: its own metrics and events go to the Nodrail the project is connected to (or reports to), so runs show what they really cost. `apply` asks once at a terminal and remembers the answer; `--usage-telemetry` or `--no-usage-telemetry` answer for it, and without a terminal or a flag it skips. `plan` shows the change on its own line, outside the project. `destroy` takes the entries out once no other applied project on this machine relies on them.

Claude Code runs `otel-headers` with no folder at start and every 29 minutes, in the folder the session runs in. It finds the nearest project above that folder and prints its connected machine's credential (`ndr_`), or the personal reporting token (`ndp_`) of local reporting, and writes nothing. Outside a project that said yes, or when the exporter would send to another Nodrail, it prints nothing, and Claude Code exports nothing from that session. Given a folder, it prints that project's header, or exits `1` with a one-line reason. No prompt, response or tool content is ever sent. See [Agent usage telemetry](telemetry.md).

## Stopping a run

`nodrail stop` and `nodrail resume` are a kill switch for one local run. A person runs them, never an agent: the setup guard refuses every `nodrail` command to agents.

```sh
nodrail stop --reason "it keeps rerunning the same failing test"
nodrail resume
nodrail stop billing-fix --reason "wrong branch"   # a run by its key, as nodrail-policy runs lists it
```

| Command                        | Does                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------- |
| `stop [<run>] --reason <text>` | Records `run.stopped` in the run's ledger; every call in the run is then denied |
| `resume [<run>]`               | Records `run.resumed`; the rules decide the run's calls again                   |

- Without a run (or `--run`), they use the run of the current folder and branch, as the hook names it. On the default branch, where runs are per session, name the run.
- A run you name must already be in this folder's ledger (`nodrail-policy runs` lists them). A name it doesn't have is refused and nothing is written, so a typo can't report a stop while the real run goes on.
- The reason is required, one line of at most 500 characters. It stays in the ledger on this machine: reports say a person stopped the run, never why. Stopping a run that is already stopped keeps the first reason.
- The hook checks the stop before the rules, so not even an allow rule passes it. The agent is told `Nodrail: run <key> was stopped (person): <reason>. A person can resume it in the console or with nodrail resume.`
- A [loop guard](../../sdk/docs/rules.md#loop-guards) with `then: stop_run` stops a run the same way, as `guard`. `nodrail resume` resumes it too.
- In a folder connected to a control plane, the control plane holds the run's stop: stop or resume the run in the console (**Activity → Runs**, from the run's row or its page), or with `PATCH /api/v1/runs/{id}/stop` and `/resume`. The commands say so and change nothing. The one exception: when a loop guard stopped the run and the control plane refused the stop (a control plane without the route yet, a token without the scope), the console never saw it and the ledger alone holds it, so `nodrail resume` lifts it there.

## Running a job (preview)

`nodrail job run <name>` runs a job declared under `jobs:` in `nodrail.yaml`: it fills the brief from an event file, names the run and sets the job's keys, and then, for a `runs_on: local` job (and a `github-actions` job in its workflow), starts the host headless with nothing to prompt (`claude -p --permission-mode dontAsk`, where the hook approves what the policy allows, or `codex exec` in its `workspace-write` sandbox with approvals `never`; the brief on stdin); for a `runs_on: command` job it hands the brief to the job's own launcher. It ends what it started at the timeout and retries as declared. A person or CI runs it, never an agent: for example `nodrail job run fix-issue --event issue.json`, or with `--dry-run` to print the brief, run, environment and command line without starting anything. See [Jobs](jobs.md).

| Command                                                                    | Does                                                                                                                                                                              |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `job run <name> [--event <file.json>] [--github-event <name>] [--dry-run]` | Runs a job; exits 0 succeeded, 1 failed or stopped, 3 refused, 4 not started, 124 timed out                                                                                       |
| `job report started\|finished <name>`                                      | In a connected job's workflow, its reporting jobs send the attempt's start, and its end with GitHub's result (see [jobs](jobs.md#in-the-control-plane)); exits 0 whatever is sent |

It runs from the locked setup only, and, unless the host runs on a launcher's side, only where the host enforces the locked policy (as `nodrail plan --require-active` reads it). Without `--github-event` the job needs a `manual` trigger. `--github-event` is for the workflow `nodrail apply` writes for a `runs_on: github-actions` job (`.github/workflows/nodrail-job-<name>.yml`, which `plan`, `status` and `destroy` treat like any setup file): it names the GitHub event, which must start one of the job's triggers. Each attempt records `run.started` and `run.finished` in the run's ledger; `nodrail-policy runs` and `nodrail runs query --list` show the job and its outcome, and what its [inputs](jobs.md#inputs-saved-queries-in-the-brief) read.

## Recipe: group work by issue key

Nothing in Nodrail knows what an issue is. To add up runs, spend and PR outcomes by your tracker's key (`ENG-123`), declare it once in `nodrail.yaml`:

```yaml fragment
keys:
  issue:
    # Tried in order: the first that gives a value wins.
    from:
      - env:NODRAIL_ISSUE # set by a person or a launcher
      - brief:issue # a dispatch brief's reported, unclassified field
      - "branch:([A-Z][A-Z0-9]+-\\d+)" # fix/ENG-123-login gives ENG-123
    share: cloud # leave out to keep it on this machine
```

`nodrail policy lock` checks it: a `branch:` expression needs exactly one capture group and, like `pattern`, the [narrow grammar](../../sdk/docs/runs.md#keys) that keeps matching fast, and a `brief:` source a field some agent's brief reports. `nodrail apply` carries it to the hook, which pins each run's value in its ledger (`nodrail-policy runs show`). With `share: cloud`:

```sh
nodrail runs --key issue=ENG-123
```

lists the runs on one issue, and `GET /api/v1/insights/spend?by=key.issue`, `/insights/outcomes?by=key.issue`, `/runs/steps?group_by=key.issue`, or the MCP tools `get_spend` (`by: "key.issue"`) and `query_steps` (`group_by: "key.issue"`), add them up. A limit can keep one session per issue:

```yaml
- required_engine_version: 6
- run_limit: One session per issue
  id: solo
  max_active_runs: 1
  per: key.issue
```

**Migrating from `runs:`.** Earlier releases had one built-in issue key, set with `runs.issue_pattern` and `runs.issues`, and limits `across: issue` with `require_issue`. They are gone, with no alias: a nodrail.yaml with `runs:` doesn't lock. The declaration above is what `NODRAIL_ISSUE`, a brief's `issue` and the default branch pattern did; for `runs.issue_pattern: 'gh-(\d+)'` write `"branch:(gh-\\d+)"` (the one capture group is the value); for `runs.issues: false`, declare no key. Write `per: key.issue` for `across: issue`, and `missing: deny` for `require_issue: true`. A key leaves the machine only with `share: cloud`; reads take `key.issue` for `issue` (`--key issue=ENG-123`, `by=key.issue`).

## Run limit leases

Without a control plane, a [run limit](../../sdk/docs/rules.md#run-limits-and-path-locks) that counts sessions, dispatches or calls across the project keeps its leases in this Git clone, and one `across: machine` in `~/.nodrail/leases/<repository>/` (`--machine`). A session's lease is given back at its end, a dispatch's at its outcome or at the end of its session's turn (`Stop`, the next prompt, `SessionEnd`, or a resume), and a counted call's the same, except that on Codex a turn's end gives none back, and Copilot reports no end of a turn or a session. A session's lease runs out 10 minutes after its last sign of life, a dispatch's an hour after its session's, so a live session silent for 10 minutes loses its place too: a permission prompt left waiting, a long shell command, or a laptop asleep. These are the places kept on the machine: one the control plane counts isn't listed, and [stopping its run in the console](objects/run-limits.md#calls-counted-across-machines) frees it. To free a place sooner, a person (never an agent) lists the leases and releases a session they have checked has ended:

```sh
nodrail leases list
nodrail leases release 3f9a0c2e7b41 --confirm-ended   # the short session ref a refusal and the list show
```

| Command                                    | Does                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `leases list`                              | Lists each lease: its session ref, whether a session, a dispatch or a call holds it, limit, start, last sign of life and expiry; then, by limit, the calls of this clone that waited for a slot in the last 7 days and how long its calls take. `--machine`: this machine's leases for the repository (limits `across: machine`) |
| `leases release <session> --confirm-ended` | Releases every lease of that session, named by its short ref or its full host session id; `--machine` in this machine's store                                                                                                                                                                                                    |

A release frees everything that session holds, including the slot of a command still running, so check first that none is. It works while the session is still open too, such as to free the slot of a call rejected on Codex.

## Querying steps

`nodrail runs query` counts finished steps: filtered by agent, any field of a step's record, a declared key and a window; grouped by a field path or `key.<name>`; measured by `count`, `first_pass`, `gate_fail_rate`, `sum(<path>)` and `per_merged(<path>)` (see [`query_steps`](mcp.md#querying-steps) for what each measure answers). It reads this machine's run ledger, so it needs no login, unless `--source cloud` asks the control plane (`GET /api/v1/runs/steps`, with the same parameters).

```sh
nodrail runs query --group-by agent --measure count --measure first_pass --since 7d
nodrail runs query --group-by value.team --where verdict=fail --where verdict=blocked --key issue=ENG-123
nodrail runs query --agent qa --list 20 --json
```

| Option                        | Meaning                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `--group-by <path\|key.name>` | One row per value: `agent`, `verdict`, `state`, `revision`, `value.<field>`, `usage.<field>`, `key.<name>`               |
| `--measure <m>`               | Repeat for more; `count` when none                                                                                       |
| `--where <path>=<value>`      | Only steps whose field has this value, compared as text; repeat the path for more values, another path for another field |
| `--agent <name>`              | One agent's steps, by any spelling of its name                                                                           |
| `--key <name>=<value>`        | Only runs with this value of a declared key                                                                              |
| `--since <span>`              | `30m`, `24h`, `7d`, up to `90d`; `30d` by default                                                                        |
| `--list <n>`                  | Also the newest `n` matching steps (1 to 100), with their records and declared receipts' values                          |
| `--source local\|cloud`       | This machine's ledger (default) or the control plane                                                                     |
| `--json`                      | The answer as `query_steps` gives it                                                                                     |

`per_merged` needs Cloud: the run ledger knows no pull requests, so locally it is null and the answer says why. Locally a gate covers every call of its tool and operation; Cloud matches a call as the gate does (see [`query_steps`](mcp.md#querying-steps)).

A team saves the queries it reads often in `nodrail.yaml`, by name, and runs them with `nodrail runs query <name>` or `query_steps` with `query: "<name>"`; flags add to a saved query. A scorecard is one:

```yaml
queries:
  scorecard:
    group_by: agent
    since: 30d
    measures:
      [count, first_pass, gate_fail_rate, sum(usage.usd), per_merged(usage.usd)]
  failing-by-team:
    group_by: value.team
    where: { verdict: [fail, blocked] }
```

Nothing a local query reads is sent to Nodrail. A connected hook sends a step's verdict, findings and usage, and for a declared receipt its state and what its contract shares: each field's `share`, where free text is local unless it says `share: cloud`, and shared text is redacted and capped at 500 characters a field and 2 KB a value. A hook from this release never sends the receipt block as written. The control plane keeps only what the contract shares, whatever a hook sends, and `--source cloud` reads only what it keeps. See [what leaves the machine](../../sdk/docs/contracts.md#what-leaves-the-machine-share).

### By the agent's revision

Each finished step records `revision`: the digest of the definition of the agent that ran it (`sha256:<hex>`): its Agent resource with its instructions and every file of its skills and of the project's plugins (which the host loads for every agent), hashed as the lock hashes them, and what nodrail composes into its agent file: its receipt contract's digest and the briefs of the agents it starts. `nodrail apply` installs each team member's in `.nodrail/revisions.json`, beside the effective policy, and the hook records it when the agent's step finishes. The same definition gives the same revision on any machine; editing a Skill, a plugin, the instructions, the Agent resource, its receipt's contract or a brief it hands on gives a new one, after `nodrail policy lock` and `nodrail apply`. Steps recorded before, or by a policy read from elsewhere, have none (`(none)` in a grouping). Upgrading nodrail needs no `apply` for the hook to go on trusting what was applied: a folder applied by an earlier release records no revision until the next `apply` writes `.nodrail/revisions.json`.

Group or filter by it like any field, to compare an agent before and after a change to its Skill:

```yaml
queries:
  qa-by-revision:
    agent: qa
    group_by: revision
    since: 30d
    measures: [count, first_pass, sum(usage.usd)]
```

```sh
nodrail runs query qa-by-revision
nodrail runs query --agent qa --where revision=sha256:3f0c… --list 10
```

A revision is a digest and says nothing of the work, so a connected hook sends it with the step (`nodrail.agent.revision` on a reported step, `revision` on a connected one, to a control plane that lists `step.revision` in `GET /api/v1/runtime/capabilities`), and `--source cloud` groups by it too.

**Migrating.** `nodrail runs receipts` is `nodrail runs query --list <n>` (`--verdict fail` is `--where verdict=fail`; steps without a verdict group as no value under `--group-by verdict`). An agent scorecard is the saved query above.

## PR outcomes (preview)

| Command          | What it does                                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `outcome submit` | From a GitHub Actions job on the default branch: what happened to each merged PR, as counts, sent with the job's OIDC token |

Git computes, in the job, whether each PR merged unmodified, whether it was reverted, the lines it added and removed, and how many of its added lines changed again within `--churn-days` (7) of the merge. The control plane puts them next to the measured cost of the run that worked on the PR's branch: cost per merged PR and per surviving PR, by agent, person, repo, model, or a declared key (`key.issue`: the value the run shared, or the one the PR's branch gives with the key's own `branch:` sources; see [keys](../../sdk/docs/runs.md#keys)). A person runs this in CI, never an agent. See [PR outcomes](outcomes.md) and the example workflow [`examples/workflows/nodrail-outcomes.yml`](../examples/workflows/nodrail-outcomes.yml).
