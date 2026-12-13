# Changelog

## 0.15.0

### Minor Changes

- 99e0d8b: `nodrail policy lock` lists a check with `subject: none` as a permission change when it is added, changes or is removed, compared with the last lock, which now records these checks in a comment line. It says so when the last lock has no such line, one it can't read, or one that matches a `nodrail.yaml` nobody locked.

  Every lock gains this line once, `# checks: {}` when there are no such checks: the next `nodrail policy lock` or `nodrail add` writes it, and you commit the lock. Other versions skip it, and a lock without it still works. `nodrail plan` prints the command that gives the host the check tool when a gate waits for a declared check. The SDK adds `checkChanges`, and `PermissionChange.entry` can be `check`.

- b2c7aa2: Engine level 13. A rule file or a lock that asks for it is refused by an earlier engine, and by that engine's hook, which then blocks every call. The level adds no syntax by itself: what it is for is refused until the change that reads it.

  `@nodrail/sdk/protocol` names the features a control plane may list for shared limits, verified evidence about a key, unanswered calls and signed answers (`evidence.keyed`, `limit.retry_after`, `run.unanswered`, `access.signed`). `apply`, `rules push` and the MCP `publish_rules` tool refuse to publish a policy that needs one to a server that doesn't.

- 540244c: A run's key is fixed once set, and a step counts for the key it was made under. **This changes how runs are grouped:** a run that got a second value for a key, from a source listed earlier in `from`, used to move to it with all its steps. It now keeps the first one, in runs you already recorded too.

  - The first value a run gets for a [key](https://github.com/Nodrail/nodrail/blob/main/packages/cli/docs/objects/keys.md) stands, whatever source gives another later. The other is recorded as ignored, and the hook warns. Run limits per key, budgets, queries and reports read the first value, and the control plane keeps it the same way.
  - A step counts for the value its run had when the step started. It counts for none if the run had no value yet, if the step's brief named another, if the branch or environment in the step's folder gives another when it starts or finishes, or if no recorded dispatch could have started it.
  - A session that starts on a branch with no value, such as `main`, gets one from the branch it moves to.
  - A gate on a query `per: key.<name>`, or on evidence with `subject: key.<name>`, reads the branch and the environment again at the call, and holds while they give another value than the run's, trying the sources in their declared order. The deny names both values, where each comes from and what to do. A value that only a dispatch's brief gave groups and limits the run, and meets no gate. Other calls and run limits don't check.
  - For a key with a `branch:` source, such a gate also asks that the command runs where the key was read: switch branch in a call of its own, before the one that pushes. After a `cd` to a folder of the same repository, the key is read there.
  - `nodrail plan` notes a gate that reads a key and nothing about the code. The recipes now pair the two.
  - When steps of the key's runs don't count, the deny and `nodrail runs query` say how many and why.
  - When the control plane refused a report of a run, reviews have to be repeated: a gate on a query counts only the steps started after it, in every run of the same key value. The deny says how many it left out.
  - Recording evidence about a key is refused while the run's value and the branch disagree.
  - Connected hooks send each finished step with its key values to a control plane that lists `step.keys`, and the gate's count reads those. Upgrade the control plane first: its migration adds nullable columns.
  - `publish_rules` in `nodrail mcp` shows the preview's warnings when it asks the person to confirm.

  A run that was open during the upgrade and whose key had changed before it counts for neither value from then on: start a new session.

  One run covers one issue. A lead that works on several needs one run for each, and a branch renamed during a session needs a new session.

- dace24b: In a project connected with `decide: cloud`, the control plane now counts the saved query a gate requires (`requires[].query`, preview), so a review finished on one machine opens the gate on another.

  - The count covers the steps that every machine of the project sent in that environment. The hook no longer reads its own run ledger for such a gate in a connected project, not even when the control plane doesn't answer: the gate holds, and the deny says whether the control plane was unreachable, doesn't offer `gate.query`, or couldn't count the query within its limits.
  - The hook asks by the gate's id, the requirement's position and the run's value of the key. It sends nothing about the command.
  - `plan`, `apply`, `rules push` and the MCP `publish_rules` tool refuse a gate whose query reads a key that isn't `share: cloud`, or a receipt field that stays on the machine, and name it.

  - A finished step is sent with how long ago it finished, so one that waited for a connection counts from when it finished, not from when it arrived.
  - The hook takes a count only when the answer names the policy, gate, requirement and key value it asked about.

  The control plane must list `gate.query`; `apply` refuses to publish the gate to one that doesn't. A hook from `@nodrail/sdk` 0.17.0 or earlier decides such a gate from its own ledger and doesn't say so: put `required_engine_version: 13` in the file with the gate, so that such a hook blocks until it is updated. `plan` and the control plane's preview warn while the file asks for less.

- ddc2bcf: Remote MCP servers that sign in with OAuth: `sign_in: host` on a connection has Claude Code or Codex connect to its `url` and do the sign-in itself. `plan` prints the command you sign in with. Nodrail never sees the token, and the hook still judges every call: an operation you didn't declare is denied. Such a connection can't declare `input` or `output`, a bearer or an `Authorization` header, and its lock asks for engine level 13. Copilot isn't supported yet.

  `nodrail policy lock` now shows every change to a remote connection, not only its URL: headers by name, operations and the resource each names, who connects to it, and one that is gone. It compares with the `nodrail.yaml` the committed lock was made from, so a change committed before it was locked shows too, and a change locked but not committed shows again. When that `nodrail.yaml` can't be found, such as in a shallow clone or without git, it says so. Control and invisible characters are written out in `policy lock`, `plan`, `status` and errors.

  A connection's `url` must now be written in printable ASCII, `https://` first, with no space or `\`; a host in other letters goes in its `xn--` form. Nodrail keeps the address as it is read, so `https://MCP.Example.com:443/mcp` becomes `https://mcp.example.com/mcp`. This applies to every remote connection, and `policy lock` says when one has to be rewritten, with the host's `xn--` form. A connection already applied with such a URL stops and says to rewrite it and run `apply`; the others keep running.

  `nodrail plan` and `nodrail status` warn when your own Claude Code or Codex settings have a server with a connection's name.

- 99e0d8b: `nodrail import --plugin` copies the plugin's skills that no agent preloads to `.claude/skills/`, so they stay once the plugin is uninstalled. It lists each with its files, and names what it leaves out.

  Import no longer copies a skill that has `hooks`, `allowed-tools` or commands of its own, also one an agent preloads, unless every host `nodrail.yaml` is for already loads it in this project: it lists what each has, and `--allow-skill <name>` copies it. A plugin whose manifest names a path outside its folder stops the import, and a link in a plugin to anything outside it, your project's other files included, isn't followed. A `SKILL.md` is found in any letter case. Names in the output are escaped.

- f327ace: Waits for a run limit's slot are recorded, and a refusal's retry-after is an honest estimate.

  - A call that waited under a limit's `wait` is recorded in the run ledger as `run.waited`: the limits that held it, how long it waited and whether it was `admitted` or `denied`. It never has the command, an argument or a key's value, and it decides nothing. Earlier releases skip it, and a field or an outcome a later release adds doesn't stop the ledger from being read. A run keeps 1,000 of them at most, and they don't count toward its 20,000 events.
  - A full limit that counts calls or dispatches now says when a slot probably frees, estimated from how long the last calls under it took: `retry after about 4 min, an estimate from how long 12 recent calls under this limit took`. For a limit that counts calls, it is never later than the end of the holder's lease. It used to repeat the limit's `wait`. With fewer than 3 calls that ran as long as the holder has, it says it doesn't know. Limits without `wait` get the estimate too.
  - The times are kept in `durations.json` beside the limit's leases: the limit, how long and when, at most 20 for each limit. No call is let in or denied on them, and the file is read safely whatever is in its place.
  - `nodrail runs audit` and `nodrail leases list` show, by limit, how many calls waited, how it ended, the typical and longest wait, and how long its calls take. `--json` has them as `waits`; `leases list --json` also has `notes`. Both note the ledger files they couldn't read, and a run that keeps no more waits.

- 49440a1: A connected hook tells the control plane, once it answers again, the calls that went ahead past entries marked `unreachable: allow`, so the run's page lists them. Only the run's hash, the tool and operation names, the entries' ids and the time are sent, to a control plane that lists `run.unanswered`. They are the machine's own report: no call is decided, and no budget or limit counted, from them. `nodrail status` counts the reports the control plane doesn't have, with why and when last, and says how many wait and the last error when sending them fails.

  A call is recorded and told as gone ahead only once the host's whole call is answered. A Copilot patch refused for one of its files, or a call refused because its shared budget's lease ran out, no longer leaves a `run.unreachable` entry, which `nodrail runs audit` counted, and the decisions of a refused patch's other files are reported as denied. A line of the report queue that can't be read is dropped and counted, where it held back everything behind it.

- b59d3c2: Run limits with `count: calls` work in a project connected with `decide: cloud`: at most two heavy test suites at a time, on every machine.

  - The control plane counts calls `across: project` and `across: environment`. Calls asked about at the same moment, from any machine, never pass the limit, and the same call asked twice holds one slot. The hook sends the ids of the limits a call matches, never the command or its arguments.
  - A slot is given back at the call's outcome, also when another hook rewrote the call; on Claude Code also at its turn's or session's end; or 10 minutes after the call started. Stopping the run in the console frees it at once, denies the run's calls until a person resumes it, and leaves the running command running. `nodrail leases release` frees only slots kept on the machine, and now says so when it finds none.
  - If the control plane doesn't answer, a matching call is denied unless the limit says `unreachable: allow`.
  - A limit `across: machine` works in a connected project too. The hook counts it on the machine, also for a call that goes ahead while the control plane can't answer.
  - A refusal names the holding run as a person can find it: by its branch, or by a link to its page in the console.
  - The hook waits a second at most for the control plane to take a call's outcome.
  - When such a limit is too busy to count a call, the call is denied and told to retry, with `unreachable: allow` too.
  - The server must list the feature `limit.calls`. `apply` refuses to publish such a limit to one that doesn't, and the hook denies a matching call that the server doesn't say it counted.
  - `count: calls` with `across: environment` now compiles. Without a control plane, the hook denies the calls it matches, and `plan` says so.

- 6ed79af: `wait` works on run limits the control plane counts (`decide: cloud`): a call that finds the limit full waits up to 10 seconds for a slot, on whatever machine it is held, and is then let in or denied.

  - The hook asks again every 1 to 2 seconds and holds nothing meanwhile: no slot, lock or open request. There is no queue and no order. A try that finds the limit busy, the first one too, is asked again like one that finds it full. Audit mode doesn't wait.
  - A control plane process decides at most 6 counted calls at once, and at most 3 under one limit. Calls behind one stuck limit no longer hold up stops, heartbeats and the console.
  - The refusal names the run that holds the slot and, for a limit that counts calls, when a slot frees at the latest: the end of the first call's lease. A run of another project in the environment is no longer named, with or without `wait`.
  - Waiting ends 4.5 s before the hook's own 15 s are over, so a slow control plane shortens it. If the control plane stops answering, the call is denied unless the limit says `unreachable: allow`.
  - Each wait is recorded as `run.waited`, with a new outcome, `unanswered`, when the control plane stopped answering.
  - On a limit only a control plane can count (`across: environment`, or runs across the project), `wait` needs `required_engine_version: 13`. The server must list the feature `limit.retry_after`; `apply` refuses to publish a shared `wait` to one that doesn't.
  - In a connected project, `wait` with `across: machine` is still refused.
  - With `unreachable: allow`, a server that is slow or busy no longer counts as one that can't answer. The server answers a call that asks to start within 2.2 s. One that says it is busy has the call denied, under any run limit or shared budget. After a time-out, calls that a limit or budget counts still get their full time, so in an outage where nothing answers each can take up to 3 seconds a request.
  - A machine past its requests a minute is told so, instead of to restore connectivity.

- df3de59: The control plane signs its "neither stopped nor paused" answers, so a file on the machine can no longer keep `unreachable: allow` going in an outage.

  - `nodrail apply` pins the workspace's public keys in `.nodrail/connect.json` (`signing_keys`) when the policy uses `unreachable: allow`. `nodrail plan` shows them, and says `KEY CHANGED` for one the project never pinned.
  - In an outage, a call then goes ahead only on an answer signed less than 30 seconds ago for its own workspace, environment, project, machine, run, session, agent, policy and lock. A forged, expired or altered one, or one for anything else, counts for nothing. The machine's clock must be within 5 seconds of the server's.
  - A server that signs with a key nobody pinned is refused, and the message says to run `nodrail apply`.
  - Self-hosted control planes sign once `SIGNING_SECRETS_KEY` is set. Without it, or with an older server, projects that pin no key work as before.
  - `/api/v1/signing-keys` lists the keys and changes them with an overlap, so no project is cut off.

- 99e0d8b: `nodrail status` shows when your saved token expires, offline. `nodrail login` and `nodrail whoami` save the date; for a token neither has read yet, `status` says to run `nodrail whoami`. No part of the token is printed.
- 665ff56: A gate can require `externally-verified` evidence by key, age or count (engine level 13): `subject: key.<name>`, `max_age` and `count`. The control plane holds the evidence and judges it by its own clock, so an approval CI sends for an issue opens the gate for that issue's runs, on every machine, and for no other issue's.

  - `nodrail evidence submit` sends evidence about a key. `--for <value>` says which value; without it, the CLI reads it from the branch the job runs on, or from the environment. For a key with a `branch:` source, the control plane accepts only the value that the branch in GitHub's signed token gives.
  - The control plane checks that again whenever a gate asks, so evidence sent before a key was declared more strictly stops counting.
  - A deny for `externally-verified` evidence, about a key or a revision, says that a person starts the verifier's workflow (on the key's branch, when it has one) and gives the exact `nodrail evidence submit` command, with the workspace's id, the environment and, for a control plane of your own, `--url`. `apply` writes the id to `.nodrail/connect.json` when a gate needs such evidence.
  - When the control plane can't be reached, the deny says to check the connection, not to send the evidence again.
  - A requirement the control plane can't answer is unmet, whatever the policy says about `unreachable`. A control plane that doesn't list `evidence.keyed` isn't given such a policy, and a hook that asks one anyway says why the gate stays closed.
  - A key a verified requirement reads must be declared `share: cloud`.
  - What this machine records (`runtime-observed`) is read here alone, as before.
  - When the control plane answers that it doesn't find a requirement, the deny says it can't read it and to run `nodrail apply`, not that the workspace revision isn't published.
  - A control plane address must be a plain host name. The address in `evidence.json` is reduced to its origin.
  - The hook reads a verifier's name and the day it was revoked only when they are a name and a date. Any other answer leaves the requirement unmet.

### Patch Changes

- Security: deny rules and gates stay in force when a command cannot be read safely. Path checks have a bounded amount of filesystem work.

- Security: policy checks, stops and accounting stay tied to the appropriate runs when a call works in another folder. Host settings and local enforcement state have stronger write protection.

- File reads and hook waits are bounded. A file that is temporarily unreadable is kept intact.

- 51c4c73: `nodrail plan`'s audit-mode hint prints the command that works in this project: with `--runtime <host>` when `nodrail.yaml` sets up more than one host.
- b555c74: Audit mode (`enforce: watch`) no longer blocks or waits on a full run limit, and says which calls it would have denied.

  - A call past a full run limit goes ahead at once and is recorded as `run.watched` with the new reason `limit` and the limit's id. A change a path lock would refuse, which already went ahead, is now recorded with the reason `path_lock`. `nodrail runs audit` and `nodrail plan` count both.
  - `nodrail runs audit` names the calls, with counts: a command's program and subcommand, a file's path in the project, a subagent or skill, a web address's host. `--json` has them as `what`. Of a command, only its first word and a known program's subcommand are kept, and the name never leaves the machine.
  - A run stopped with `nodrail stop` is now denied in audit mode without a server too. It went ahead before. So is a call whose run ledger can't be read, as it can't say the run isn't stopped.
  - So is a connected run that a loop guard stopped, while the control plane hasn't taken the stop yet.
  - A subagent started without the brief its contract asks for, and a connection call off its input contract, went ahead unrecorded. Both are now recorded with the reason `contract`.
  - `nodrail runs audit` names a rule or gate by the id you declared, and counts it once. A gate on a command prefix was listed under the compiler's own id too, such as `review-first-args`.
  - A call that goes unrecorded, as in a run of 20,000 events, is said on stderr.

  `nodrail stop` and `nodrail resume` work on a run of 20,000 events or more. `nodrail policy runs` shows control characters in file, branch and step names as plain text.

  `run.watched` has three new reasons and a new optional field, `call`; records without it still list. From this version on, a reason or a field that a later version adds to `run.watched` or `run.unreachable` doesn't stop the ledger from being read. Builds of 0.17.0 (`@nodrail/sdk`) and 0.14.0 (`@nodrail/cli`) from before this change can't read the new records; earlier releases skip them.

- e010ca8: On Codex, a run limit with `count: calls` no longer frees the slot of a command that is still running. Codex lets a command outlive its turn, and the session's next prompt, or the subagent's stop, gave the slot back while it ran, so another session got in. There a slot now ends only with the call's own outcome or 10 minutes from its start. Codex reports no outcome for a call that is rejected, interrupted or can't start, so that call holds its slot for the 10 minutes; `nodrail leases release <session> --confirm-ended` frees it sooner, with everything else that session holds. `plan` and the docs now say so. Before, they said a failed call's slot was freed when its turn ended.
- 99e0d8b: `nodrail destroy` puts a `.claude/settings.json` or `.mcp.json` you already had back byte for byte, with its permissions, when it wasn't edited since `apply`. An edited one keeps your edits, with only Nodrail's entries taken out. `apply` keeps the first copy in your home, in `~/.nodrail/originals/`, readable only by you and never in the repository. `apply` also keeps the permissions of every file it writes over: a settings file only you could read became readable by others.
- 99e0d8b: The setup guard refuses a shell command that names `~/.nodrail` through a variable or a joined path, such as `$HOME/.nodrail/…`, `"$(echo ~)/.nodrail/…"` or a script's `HOME + '/.nodrail/…'`. It refused only the forms with `~` or the whole path. It can't tell a path from a mention, so it now also refuses a command that only says `/.nodrail`, such as in a commit message or a search: reword it, or run it yourself. The folder holds run limit leases, staged writes and, now, the settings files `destroy` puts back.
- f12377f: Clarify package roles, host coverage and the installation paths for repository setup and SDK integrations.
- 90b3700: A call or step with text the control plane can't store is recorded instead of holding the report queue: a NUL is sent as its visible symbol (U+2400), and half of a character pair as the replacement character (U+FFFD). The connect docs say what is replaced, and that a server fault holds the queue in order.
- 61f12ff: A tool call under a run limit costs less. The hook asks git once for the repository's folders and its HEAD commit, not once per use (a call under a limit `across: machine` started 11 git processes, now 1), and keeps the root commit that names the repository in `.git/nodrail/root`, found again only when HEAD moves: finding it walks the whole history, 0.2 s in a repository of 100,000 commits.
- 9dec676: A file that can't be read isn't taken for an empty one. On Windows, a file another program has open can refuse a read for a moment: Nodrail now tries again instead of writing the file anew without what it held. If run limit leases from an older Nodrail can't be read, the refusal says which file to delete.
- 8369ff3: On Windows, hooks running side by side no longer fail when one replaces a file another has open. The run limit store, the saved policy and its last check, saved evidence, stored credentials, the setup record and the telemetry status are tried again for a moment. A run limit store that can't be written still refuses the call, and no slot is lost or freed.
- 94538b8: On Windows, a call is much less likely to be refused when several other hooks read the run limit store at the same time. The tries to replace a file another hook has open could all fall on the moment the others read it, as pauses on Windows end on the same clock tick. They now also run between ticks. A slot whose release finds the store open in another program is tried again, in the same 600 ms in all, so it is much less likely to stay taken until it expires. A store that can't be written still refuses the call.
- Updated dependencies [b555c74]
- Updated dependencies [99e0d8b]
- Updated dependencies [e010ca8]
- Updated dependencies [b2c7aa2]
- Updated dependencies [540244c]
- Updated dependencies [dace24b]
- Updated dependencies [99e0d8b]
- Updated dependencies [ddc2bcf]
- Updated dependencies [f12377f]
- Updated dependencies [f327ace]
- Updated dependencies [90b3700]
- Updated dependencies [49440a1]
- Updated dependencies [61f12ff]
- Updated dependencies [b59d3c2]
- Updated dependencies [6ed79af]
- Updated dependencies [df3de59]
- Updated dependencies [9dec676]
- Updated dependencies [665ff56]
- Updated dependencies [8369ff3]
- Updated dependencies [94538b8]
  - @nodrail/sdk@0.18.0

## 0.14.0

### Minor Changes

- 5a19772: Agents take `maxTurns`, and `nodrail import` brings Claude Code plugins.

  - **`maxTurns` on an Agent:** the most turns it takes before it stops, from 1 to 10000. `apply` writes it to Claude Code's agent file as `maxTurns`. Codex and Copilot have no per-agent turn limit, so `plan` says it isn't set there. It is a host-native limit: the policy hook, budgets and loop guards still judge every call. An agent revision changes only for an agent that sets it. `nodrail import` and an Agent read `from` a Claude Code file now carry `maxTurns`, and `nodrail eject` writes it.
  - **`nodrail import --plugin <folder>`:** reads a Claude Code plugin's agents, skills and MCP servers as the project's own. A tool named as Claude Code names a plugin's (`mcp__plugin_<plugin>_<server>__<tool>`) is renamed as its connection names it. A server run from `${CLAUDE_PLUGIN_ROOT}` gets the plugin's folder in its place when the plugin is in the project, and isn't carried from one outside it. The plugin's hooks, commands and other parts are each named under "Can't carry over"; its hooks keep running beside Nodrail's hook while the plugin stays installed.
  - **Every field import drops is named, with why:** `permissionMode` (what an agent may do is the policy's to decide), an agent's own `hooks` (put what they check in rules or checks) and `mcpServers` (declare them under `connections`), and any other field an Agent has no place for.

- 8819c9a: Audit mode with no server. `connect: { decide: local, enforce: watch }` lets every call go ahead and records what the policy would have denied:

  - The run ledger has a new `run.watched` record, with the rule, gate, budget or guard that would have denied the call, and why (`rule`, `gate`, `budget`, `guard` or `unmatched`). Readers from before this release skip it.
  - `nodrail runs audit [--since 24h|7d|30d] [--json]` groups those records by rule, with counts, agents and operations.
  - `nodrail import --watch` writes a `nodrail.yaml` that is already in audit mode. It also takes a repository with hooks or MCP servers and no agents: the Team it writes has no members.
  - `nodrail connect --local [--watch]` connects a project with no server.
  - `nodrail connect <url> --watch` sets `enforce: watch`.
  - `nodrail plan` prints the audit-mode commands in a repository that has host setup and no `nodrail.yaml`, and on a watched project, how many calls would have been denied in the last 7 days.
  - A Team may now have no members (`members: []`).

  The setup guard still denies in audit mode, the lock still pins the mode, and `plan --require-active` still fails.

  Fix: a call that went ahead in watch mode was recorded in the ledger as denied, with `change: false` and no budget use. Later gates and budgets therefore read a history that hadn't happened. It is now recorded as what happened: `outcome: allow`, its real `change` and its reservations. Runs reported to a server from watch mode now show these calls as allowed. The decision report still says `would_deny`.

- 16d6cf8: A gate can require a saved query of the runs' steps: "the reviewer said ship for this issue in the last 7 days", with no custom hook (engine level 10, preview).

  - **`requires: [{ query: <name>, per: key.<name>, where: { count: { min: 1 } } }]`:** `query` names a query under `queries:` in nodrail.yaml; `per` binds one of its key filters to this run's value of the key; `where` sets the least each measure must reach (default: `count` at least 1). The query reads one row: no `group_by` or `list`, only `count` and `sum(<path>)`. Only a lower bound is accepted, so a run the ledger lost can only keep the gate shut. It reads receipts, so it is agent-reported.
  - **The hook reads only what the window needs:** run files written inside the query's `since`, each read whole; a line it can't read in any of them leaves the gate shut. A deny names the query, the key and its value, what it counted against the minimum, and `nodrail runs query <name> --key <key>=<value>` to see the steps.
  - **`plan` carries only the queries a gate names** to the hook, in a generated `queries` entry, so a project that saves queries only to read them keeps its engine level. The lock asks for engine level 10 once a gate reads one. `contracts explain <gate>` says what the query counts and its authority.
  - **`policy test --cases`:** a case gives its run's `keys`, and `history` lists earlier runs, each with `keys`, `ago` and `run`.
  - **A control plane decides such a gate only once it lists `gate.query`.** None does yet: `apply`, `rules push` and the MCP `publish_rules` tool refuse to publish one to it, and each machine's hook decides it from its own ledger.

- cc1ee78: Gates on fresh evidence by history (engine level 10). Evidence can be about a declared key (`subject: key.issue`), so "an approval for this issue" is a result the check runner or `nodrail evidence run` records for the run's own value. A check with `subject: none` reads it from `NODRAIL_KEY_<NAME>`. An evidence requirement takes `max_age` ("newer than 1h") and `count` ("two passing runs on this revision"). Each deny for missing or stale evidence now names what produces it: the MCP tool `nodrail_run_check` for a check's evidence, `nodrail evidence run` for other local evidence, and `nodrail evidence submit` with its flags for CI.
- 3ff700e: `nodrail <command> --help` prints that command's lines and flags. `nodrail contracts test --cases <file>` runs contract test cases against the project offline and exits 1 when one fails. `login` and `whoami` warn about a token that never expires or can change the workspace. `nodrail plan` notes two declared Agents or plugin agents that runs and gates would read as one name.
- a865916: Stability tiers. Stable: rules, receipt gates, the lock, `plan`, `apply`, `destroy` and the Claude Code hook; everything else is preview, and the contract grammar's memory, files, inventory, views and insights are grammar only. `nodrail plan` names each preview object the project uses, and the host when its hook is preview. Every object page, the objects README and `nodrail --help` say each one's tier.
- dfade04: Connections can be remote MCP servers.

  - **`connections.<name>.url`:** a remote MCP server at an `https://` URL, over streamable HTTP, in place of `command`. Every host starts `nodrail connection run <name>` as for a local connection; Nodrail carries its messages to that URL alone, follows no redirect, and the hook judges every call by the connection's name, so an operation you didn't declare is denied. No host file holds the URL or a header.
  - **`headers` and `bearer`:** headers sent to the remote server, plain or secrets by reference (`fromEnv`, `fromKeychain`), read only when the host starts it; `bearer` sends one as `Authorization: Bearer <secret>`. `plan` names each secret and whether it is set.
  - **A permission change:** `nodrail policy lock` lists a new remote server, or a new URL for one, under "Remote servers" with its operations, and a lock with one asks for engine level 9. `apply` checks the server's tools over HTTP before writing anything. A remote server's operations can't declare `input` or `output` yet.
  - **`nodrail import`** carries an `https://` remote server from Claude Code, Codex or Copilot with its headers, each read from the variable it names, instead of listing it as not carried. An `http://` or SSE server is still listed, with why.

- 008eb04: A run limit can count tool calls (engine level 12): `count: calls`, with a rule's matcher (`command`, or `tool`, `operation` and `resource`, with `condition`) saying which calls hold a slot.

  - **Counted by the hook on this machine,** across the project (every worktree of this clone), in the same lease store as limits per key. A slot is held from the call's start to its outcome, or until its session's turn ends; a call whose outcome never comes holds it for 10 minutes. A full limit denies the call, naming the session that holds the oldest slot.
  - **Per host:** Claude Code and Copilot give the slot back at every outcome. Codex has no failure event, so a call that fails keeps its slot until its turn ends; `plan` says so. A background call can't be counted, so the limit blocks it (or warns, with `mode: warn`).
  - **`apply`** installs the outcome and turn hooks the hook gives slots back on, and the lock asks for engine 12.
  - **Subagents:** a main agent's turn ending gives back only its own calls; a subagent's are given back by their outcomes or its stop. A call's lease is never renewed: it runs out 10 minutes after the call started.
  - **A guard against mistakes:** the matcher sees commands as the agent spells them, so it can't stop an agent set on getting past it. A command sent to the background with `&` is blocked like `run_in_background`.
  - **Older engines:** a nodrail before this one that rewrites the lease store drops the `kind` and `agent` it doesn't know, so such a lease is then renewed and given back as a dispatch's: keep every hook on one version.
  - **Connected projects can't use one yet:** the server refuses a rules file with one, `plan` refuses it with `decide: cloud`, and `apply`, `rules push` and the MCP publish tool refuse to give it to a control plane that doesn't list `limit.calls`.

- 101744a: A run limit can count across this machine (engine level 12): `across: machine` counts in every clone and worktree of the repository on it, whatever `count` says.

  - **Kept at home:** `~/.nodrail/leases/<repository>/leases.json`, the repository named by a digest of its first root commit (before one, its origin, case ignored on GitHub, GitLab and Bitbucket; else its git folder), so no remote setting moves it, with the same lock and whole-file writes as a clone's store. The setup guard keeps agents' commands out of `~/.nodrail/leases`, and a store that can't be read refuses every call it counts.
  - **One admission across stores:** a call refused by a limit across the machine gives back what it took in the clone, and the other way round, also when a store can't be read.
  - **`nodrail stop`** gives back the stopped run's leases in the clone's store and the machine's.
  - **`nodrail leases list --machine`** and **`nodrail leases release <session> --confirm-ended --machine`** read and free this machine's leases; `leases list` now says when a call holds a lease.
  - **Connected projects can't use one yet:** `plan` refuses it with `decide: cloud`, and no control plane that doesn't list `limit.calls` is given it.

- f8e8f92: A run limit can hold a call for a few seconds while another call holds its slot (engine level 12): `wait: <seconds>`, from 1 to 10.

  - **Bounded, never for a person:** the hook looks at the lease stores every 250 ms without their locks, before it takes the run's lock, and asks for the slot only once every store looks free. A waiting call holds nothing. When the time is up it denies, naming the holder: `This call waited 5 s for a slot; retry after about 5 s.`
  - **The cap fits every host:** the whole check keeps to its wait plus 1 s, lock waits included; with the run lock's 5 s that stays under Copilot's 20 s hook limit, past which a call goes through.
  - **Only a limit the hook counts that denies:** sessions, dispatches or calls across the project, or anything across the machine, without `mode: warn`. A call refused by several limits waits for the least `wait` among them, and not at all when one doesn't wait.
  - The docs now say "nothing waits for a person" where they said "nothing waits".

- f892d6c: A failure policy for connected projects. By default a connected call the control plane can't answer is still blocked. Now a rule file can mark run limits, and budgets the control plane counts (`across: environment`, or telemetry), with `unreachable: allow` (engine level 11):

  - While the control plane can't answer (no network, a time-out, an HTTP 5xx), a call those entries cover goes ahead uncounted. Every run limit that can deny, and every shared budget the call needs, must say `allow`.
  - Stops and pauses can't be marked. A call goes ahead without an answer only within 30 seconds of the control plane last saying its run isn't stopped and its agent isn't paused. Path locks always block.
  - The run ledger records each such call as a new `run.unreachable` entry, naming what it went past. `nodrail runs audit` lists these calls and `nodrail status` shows the last one. Readers from before this release skip the entry.
  - A breaker: after a request that can't connect, or an access check that times out, each request for the next 10 seconds gets a 300 ms limit, so calls aren't each slowed by a full time-out. Every call is still asked, so a server that answers always reports a stop or a pause. It is kept in `~/.nodrail/reach/`, which no command an agent runs may write.
  - A 3xx or 4xx is an answer and blocks. A reservation the control plane made, with a start it didn't answer, blocks.
  - `plan` and `policy lock` list each entry that newly goes ahead unanswered. A lock with one asks for engine level 11.

### Patch Changes

- e6795ca: Doc links work from the installed package: a link to a file the package doesn't ship (another package's docs, a test fixture) is made absolute, pinned to the release's tag, when it is packed, and the pack check fails on any relative link that leads nowhere. The CLI ships `examples/otel-collector/strip-identity.yaml`, an OpenTelemetry Collector config that strips the email and account ids from Claude Code's and Codex's telemetry before it leaves the machine; telemetry.md says that without it the email leaves. The docs list every hook event `apply` installs per host, a capability matrix per host, and how to turn on audit mode (`connect: { decide: local, enforce: watch }`) with no server.
- Updated dependencies [5a19772]
- Updated dependencies [8819c9a]
- Updated dependencies [16d6cf8]
- Updated dependencies [cc1ee78]
- Updated dependencies [e6795ca]
- Updated dependencies [dfade04]
- Updated dependencies [008eb04]
- Updated dependencies [101744a]
- Updated dependencies [f8e8f92]
- Updated dependencies [f892d6c]
  - @nodrail/sdk@0.17.0

## 0.13.2

### Patch Changes

- d43c5c0: JSON Schemas for `nodrail.yaml`, resources files, rules files and `module.yaml` in `schemas/`, generated from the schemas `nodrail` validates with, for editors and agents (`# yaml-language-server: $schema=…`).
- 91f1fe8: Docs by object: a reference page for every object a project can declare (fields, examples checked against the schema, enforcement, commands), "How Nodrail works" on the components and what runs where, an "Authoring with an AI" guide, and package descriptions that name the CLI, engine, hook and server.
- Updated dependencies [91f1fe8]
  - @nodrail/sdk@0.16.1

## 0.13.1

### Patch Changes

- a0f8ec7: Fixes from an end-to-end run of the jobs docs.

  - **A chained command that names a job's listed Skill** is still refused, and the refusal now names that file and the lone command to run instead: `run \`git add .claude/skills/x/SKILL.md\` as a call of its own, not chained and not after cd` (`loneLiftedCommand`, which returns `{ command, file }`). It does so only when that command, run alone from the session's folder, is one the lift takes; otherwise the refusal is the usual one. The learnings curator's instructions in `docs/learnings.md` say to run each command on its own.
  - **`nodrail plan` and `apply`** say when a file that already matches wasn't written by nodrail (`already there, not written by nodrail: destroy leaves it`), so a later `destroy` leaving it is no surprise. Nodrail still never takes ownership of a file it didn't write, including one an earlier `destroy` left as yours.
  - **Schema errors name the rule and the fix:** "at most 20 items: list fewer" instead of "Too big: expected array to have <=20 items", `use one of "local", "cloud"` (`use "revision"` for a single value), a record key that isn't a valid name, the nearest branch of a union, and `unknown key "x": remove it, or check the spelling against the docs`, in `nodrail.yaml`, rules files and contracts alike. A webhook notification's `fields` with a key that isn't shared gives one error instead of two.
  - **`@nodrail/sdk/budgets`:** where a numeric budget stands (`covers`, `explainLimit`, `limitState`, `dayWindow`, `isTimeZone`, `localDate`), with no file, git or process code, for a server to import instead of `@nodrail/sdk/ledger`. A new public subpath, hence the SDK's minor version.
  - **Docs:** `jobs.md` headings for the two runners are "On GitHub Actions" and "On your own launcher", so links to them work on GitHub and on the site; `--dry-run` reads the control plane for Cloud inputs; job lines in a `decide: cloud` plan are under `--details`; which Claude Code version a workflow installs and which one the permission notes were checked with. `webhooks.md` documents the test route (`POST /api/v1/webhooks/{id}/test` with a `{}` body), what `WEBHOOKS_ALLOW_LOCALHOST` allows, and that retries wait for the scheduler. `learnings.md` says `first_pass` needs a gate on qa.

- a0f8ec7: **Security: the setup guard follows cd in a chain.** From a subfolder, `cd .. && rm nodrail.yaml`, `cd .. && rm agents/skills/qa/SKILL.md`, `git -C .. rm nodrail.yaml`, `git --work-tree=.. checkout -- nodrail.yaml` and `env -C .. rm nodrail.yaml` passed the setup guard, which read every word from the session's folder. The guard (and the guard on a connection's data) now reads each word from every folder the line can be in. It finds moves in each simple command as the shell splits it, redirections aside, by the command's name however it is quoted or wrapped (`c\d`, `"c"d`, `$'cd'`, `command cd`), and in lines a shell on the line runs (`bash -c`, `eval`, `| sh`, heredocs): `cd`, `pushd`, and folder options, attached or not (`-C`, `-C..`, `-chdir`, `--chdir`, `--directory`, `--dir`, `--cwd`, `--prefix`, `--git-dir`, `--work-tree`, `sudo -D`), each from every folder before it, in loops and functions as often as they could run, at most 32. `cd "$(git rev-parse --show-toplevel)"`, `$PWD`, `$HOME`, `~` and a bare `cd` resolve to their folders unless the line sets `HOME` or `PWD`. After a move whose folder can't be known (a variable or `$(…)`, `-`, `~user`, two folders, `popd`, an expanded command name, a link made on the line, zsh's AUTO_CD, or `cd name` with CDPATH set on the line, in zsh's `cdpath` or around the hook), the line is denied only when a word could reach the setup from any folder: `.` or `..`, an expansion or wildcard, a path segment a protected path has, or an absolute path onto a protected place; the folder word and the line's assignments are checked for what they name. On Windows, moves are read as Git Bash reads them: `C:/x`, a quoted `'C:\x'` and `/c/x` are drive paths, and another path from `/` is a folder Git's mounts decide. The hook names the word. `cd "$(git rev-parse --show-toplevel)" && pnpm test` and `git -C "$D" status` still run. Update the hook on every machine that relies on the setup guard.
- Updated dependencies [a0f8ec7]
- Updated dependencies [a0f8ec7]
  - @nodrail/sdk@0.16.0

## 0.13.0

### Minor Changes

- d502e99: Jobs (preview) in the control plane: in a project connected with `decide: cloud`, each attempt's start and end reach the control plane (job, trigger, runner, invocation, attempt, times, outcome and exit code; never the brief, the event, the environment or a secret).

  - **On a machine**, `nodrail job run` sends them through the hook's queue with the host's credential (`POST /api/v1/runtime/runs/lifecycle`), with the run's keys declared `share: cloud`, before it exits; a control plane that doesn't list `run.lifecycle` in its capabilities is sent none. What can't be queued or sent is said on stderr, never thrown into the job. The SDK adds `lifecycleItem` and `lifecycleReporter` (`@nodrail/sdk/ledger`) and the `run.lifecycle` feature.
  - **For a `github-actions` job**, the job that runs the agent gets no OIDC token. `nodrail apply` writes two reporting jobs around it in a connected project's workflow, each with only `id-token: write` (and `contents: read` to name the run, for the first), running only nodrail, pinned and signature-checked: `started` (`nodrail job report started <name>`) before it, under the job's filter, and `finished` (`nodrail job report finished <name>`) after it, whatever its result, sending GitHub's result for it (`needs.run.result`) with the outcome and exit code it reported as hints the control plane keeps only when they are valid and agree. The start's deadline allows twice the workflow's minutes, for a run queued behind its last one. `NODRAIL_WORKSPACE: ${{ vars.NODRAIL_WORKSPACE }}` names the workspace. In a workflow, a job without fields names its run by the GitHub run attempt (`job:<name>:github-<run id>-<attempt>`), so both jobs name the same run. An unconnected project's workflow is unchanged.
  - Reporting never changes the job's outcome or exit code: a failure is said on stderr, and each request (the OIDC token's too) has its own timeout.
  - **`nodrail runs`** shows each run's `JOB` and `OUTCOME` and takes `--job` and `--job-outcome`.

- e7c8179: Job inputs, provenance and agent revisions (preview).

  - **Saved queries as brief inputs:** `jobs.<name>.brief.inputs: { <name>: { query, limit, since, source } }` runs a saved query (`queries:`) at `nodrail job run`, as `nodrail runs query` runs it, over this machine's ledger (`source: local`, the default) or the control plane (`source: cloud`). `{{ inputs.<name> }}` places what it read as untrusted text (single pass, control, bidirectional and tag characters removed, strings cut at 2,000 characters, 20,000 per input and 60,000 for all), `{{ inputs.<name>.ids }}` the steps it showed and `{{ inputs.<name>.count }}` how many. `limit: 0` reads a scorecard's rows alone. `nodrail policy lock` refuses an input whose query isn't saved, an undeclared `{{ inputs.x }}`, an input named in `brief.fields`, `source: cloud` without `connect:` or over 100 steps, and `source: local` on a `github-actions` job. A `command` job gets only what may leave the machine: runs by their ref, a receipt's `share: cloud` fields only from a value read under the agent's contract now (the step records its contract digest) and valid against it, and no rows by a field kept here or by usage; the ledger and reports keep the runs' names, reports hashing each once; `nodrail plan` says so. Queries come from the locked `nodrail.yaml`. `NODRAIL_TOKEN`, which Cloud inputs are read with, is withheld from the host's environment unless the job lists it under `secrets` (hygiene, not isolation: use a read-only token), and `nodrail plan` says when the hook's remote evidence then lacks it; a job's workflow passes the repository secret `NODRAIL_TOKEN` to `nodrail job run`. `{{ inputs.<name>.ids }}` lists one JSON string a line.
  - **Provenance:** each attempt's `run.started` records each input's query, digest, source, count and up to 50 step ids; `nodrail-policy runs show` and `nodrail runs query --list` show them. A connected job sends them (ids only, every run as its report ref, up to 20 per input, step ids up to 100 characters) to a control plane that lists `run.inputs`.
  - **Agent revisions:** each finished step records `revision`, the digest of its agent's definition (Agent resource, instructions, skill and plugin files, hashed as the lock hashes them, its receipt contract's digest and the briefs it hands on), which `nodrail apply` installs in `.nodrail/revisions.json`. `nodrail runs query`, saved queries, `query_steps` and Cloud group and filter by it; a connected hook sends it to a control plane that lists `step.revision` (`forServer`, `CONTROL_PLANE_FEATURES`).
  - **Shared values:** `cloudValue` keeps a scalar only when it is a value of its declared property (type, range, enum), so what leaves the machine never carries a value of another type an older contract allowed. A record of an applied hook written by an earlier release stays trusted while the files it didn't list, `.nodrail/revisions.json`, don't exist.

- 26e7a87: Learnings (preview): a recipe for a job that improves a Skill from your runs, and the general pieces it needed.

  - **`jobs.<name>.changes`:** the setup files a job's own session may change, which the policy hook otherwise keeps from every agent. `nodrail policy lock` takes only Markdown files in a declared Agent's skills folders, written from the project folder and there as written (no `./`, `..`, leading `/`, dot folder, wildcard or link; never an Agent's instructions, `nodrail.yaml`, the lock, the rules or a workflow), at most 20, and refuses `changes` on a `runs_on: command` job. `nodrail job run` records the list in the attempt's `run.started` (`changes`, kept on the machine, never sent to the control plane), with a digest of every protected file as the attempt starts (`guarded`).
  - **What the hook lifts, and only there:** in a session it verified as that attempt by its token, while it runs and while the protected files still match `guarded`, the setup guard no longer refuses Write, Edit and MultiEdit on exactly a listed file, named as it is (not with `..`, through a link, by a hard link's second name or a wildcard, nor once the listed name has become a link), and, in the shell, only `cat <file>`, `git add <file>`, `git add -- <file>` and `git diff -- <file>`, each alone. Every other command naming the file, its folder or the setup is refused as in any session: chains, commands after `cd`, `ln`, `cp`, `mv`, `rm`, `git mv`, `git checkout`. Deletes, notebook edits and patches are never lifted. The rules still decide each call, and every deny wins.
  - **If the guard is got around anyway:** before each of the job session's calls the hook compares the protected files with `guarded`; once anything else on the protect list changed, or a listed file is no longer a plain file with one name, every call is refused. When the host exits, `nodrail job run` compares once more and ends the attempt `failed`, saying why, whatever the host's exit code, and never retries it. This detects a change; it doesn't undo it: with `runs_on: local`, what the session wrote stays in the working tree. A protect list that can't be read, or names more than 5000 files and folders, gives no digest, and the attempt lifts nothing, saying why. The list's files (`nodrail.yaml`, the lock, the rules) are read before its folders, and what Claude Code writes on its own and no policy reads (`.claude/agent-memory`, `.claude/agent-memory-local`, `.claude/worktrees`) isn't compared unless the list names something in it.
  - **The setup guard and wildcards:** a shell word with a wildcard that names a setup path on disk now (`agents/lea*.md`, `skills/q*/SKILL.md`) is refused like the path itself. Before, only wildcards reaching git's folders, the ledger or a setup dot folder were. This holds in every session, not only a job's: in the project folder, where `*` matches `nodrail.yaml`, `ls *` and `grep -r foo *` are now refused. Use `rg foo .`, `ls`, or a folder that holds no setup file (`grep -r foo src/*`).
  - **The session keeps its start-time policy** after the Skill changes; the change takes effect only once a person locks it, and a job's next run refuses to start on a clone whose lock doesn't match.
  - **Declared checks in a job:** in a project that declares `checks:`, where a rule allows some agent `tool: checks`, `nodrail job run` gives the headless host the check runner as its MCP server `checks` (`nodrail mcp --allow-checks`, this nodrail) for that launch: Claude Code with one word, `--mcp-config=<json>`, so the flag's list of values takes nothing after it; Codex with `--config mcp_servers.checks.*` (TOML values). Codex in a read-only sandbox never gets it, as the server runs outside the sandbox. A job on a fresh GitHub Actions runner can now meet a gate on runtime-observed evidence. A check runs your project's commands, so allowing it to an agent that can change code lets that agent run code it wrote.
  - **The push credential is the workflow's:** a `runs_on: github-actions` job with `contents: write` gets a step before the agent's that runs `gh auth setup-git` with the job's token, so `git push` uses that token and no rule has to let an agent change git's credentials. The checkout still keeps none. This applies to every job with `contents: write`, not only learnings: its agent can now push where before it had no credential to. The rules still decide each push; a job whose rules allow no `git push` pushes nothing.
  - **`@nodrail/learnings` 1.0.0** (catalog): the limits of a `curator` role, with no names of yours. It may edit only `SKILL.md` files in place, inside its folder, start a branch (`git checkout -b`), commit and push. A push may name only branches: one with any option, a forced or mapped refspec, `main`, `master`, `HEAD`, `@…` or a full ref name anywhere in it is denied (the shared push guard below). It never writes new files, patches, deletes, starts agents, merges, approves, marks ready, runs `gh auth`, `gh api`, `gh workflow` and the like, or opens a pull request for another repository or head (`-R`, `--repo`, `-H`, `--head`) or in the browser (`--web`). Rules read the command's words, not what the remote does: the recipe's first step is a ruleset on the default branch that blocks deletion and force pushes and requires a pull request.
  - **Docs:** `docs/learnings.md` in `@nodrail/cli`, the whole project (protecting the default branch first; saved queries of rework verdicts and a scorecard by `revision` as inputs; a weekly `schedule` job on GitHub Actions; the curator's instructions; the Skill it may change; the gate that allows exactly `gh pr create --draft --fill --base main` only once the declared check passed on the current revision), what to map, how to measure the effect and the safety model; a "What you can build" overview in the jobs docs and the READMEs. The package descriptions name jobs.

- 6ad57d9: Jobs (preview): declare work under `jobs:` in `nodrail.yaml` and run it on this machine with `nodrail job run <name> [--event <file.json>] [--dry-run]`.

  - **`jobs:`** says, per job, what starts it (`on`: `manual`, `github` events or `schedule`), where it runs (`runs_on`: `local`, `github-actions` or `command`), who works (`agent` or `team`), the `host` (`claude-code` or `codex`), the `brief` (a `{{ path }}` template and `fields` that give declared keys their values), `secrets` by name, `timeout_minutes` and `retry`. `nodrail policy lock` refuses a job whose agent, team, host or fields don't match the setup, naming the job; `nodrail plan` says where each job runs and what starts it.
  - **`nodrail job run`** runs only from the locked setup and only where the host enforces the locked policy (as `plan --require-active` reads it). It fills the brief by plain substitution (values are untrusted text: one pass, control characters removed, each value and the brief capped; a missing path is an error), names the run `job:<name>:<field values>` and sets each key's `env:` variable so the keys' run limits apply, and starts the host with the brief on stdin and nothing to prompt: `claude -p --permission-mode dontAsk`, where the hook answers `allow` for each call the policy allows and Claude Code refuses everything else; or `codex exec` in its `workspace-write` sandbox (kept `read-only` when Codex's config sets it) with approvals `never`. The hook treats a session as a job's only when the run's ledger shows an attempt of that job still running with the session's per-invocation token (`NODRAIL_JOB_TOKEN`, stored as a digest), so the environment alone grants nothing. It ends the whole process tree at the timeout (and on an interrupt, killing it on a second one), retries as declared, giving back the ended attempt's run limit leases first, and exits 0 succeeded, 1 failed or stopped, 3 refused (a run limit on the job's key was full, before the host started or for a call while it ran), 4 not started (including a job the locked setup doesn't run here), 124 timed out. A reader of its output that goes away (`| head`) doesn't end it.
  - **Run lifecycle:** each attempt records `run.started` (`job`, `trigger`, `invocation`, `attempt`) and `run.finished` (`job`, `invocation`, `attempt`, `outcome`, `exit_code`) in the local run ledger, the job's key values as `run.key`, and the hook records `run.session` for each session that joins an attempt and `run.limited` when a run limit refuses one of its calls; a retry gives back only the leases of the ended attempt's sessions. An attempt left past its `deadline` shows `unknown`. `nodrail-policy runs` and `nodrail runs query --list` show a run's job and outcome, per attempt. From this release, the ledger reads past `run.*` event types it doesn't know, and the listings report and skip a run file they can't read. The SDK adds `jobState`, `jobStateAt`, the jobs schema and brief rendering, `startRefusal` and `releaseAttempt` (`@nodrail/sdk/ledger`), and the hook's `allow` answer for a job's Claude Code session; `listLeases` takes an optional limit and value to read only the leases on it.

- b87dc48: Jobs (preview) run on GitHub Actions or your own launcher.

  - **`runs_on: github-actions`:** `nodrail apply` writes `.github/workflows/nodrail-job-<name>.yml` for the job and owns it like its other files (`plan`, `status`, `destroy`); the hook keeps it from agents. The job's triggers become GitHub's own `on:`: `github` events (`issues`, `issue_comment`, `pull_request`, `pull_request_review`, `workflow_run` with its `workflows`, each with activity types GitHub sends), `schedule` (cron) and `manual` (`workflow_dispatch`). A `github` trigger's optional `if` matches event fields against declared values (`if: { label.name: agent }`), with no expressions; the workflow turns it into GitHub's job filter, with each `workflow_run` trigger's own workflows and, for a job with secrets, a skip of other repositories' pull requests, and `nodrail job run` checks it again with GitHub's `==` semantics and case-insensitive field names. `nodrail policy lock` refuses an `issues`, `issue_comment` or `pull_request_review` trigger anyone could fire on a public repository unless its `if` keeps it to the authors the repository chose (`author_association` OWNER, MEMBER or COLLABORATOR, or a labelled issue with a `label.name`), or the job says `github: { outsiders: true }`. A `workflow_run` trigger takes only runs of this repository's own branches (`head_repository.full_name` is `github.repository`) started by push, pull_request, schedule, workflow_dispatch or merge_group, and a job with secrets only pull requests from this repository; `nodrail job run` checks both strictly against `GITHUB_REPOSITORY`. The workflow asks for empty permissions and gives the job's token `contents: read` plus only what the new `github.permissions` declares, pins `actions/checkout` and `actions/setup-node` by commit, groups runs by the job's key values (`concurrency` on the job, under its `if`, never cancelling), times out after every attempt plus 15 minutes, passes `secrets` by name, installs this nodrail and Claude Code at exact versions (`tested:` first) with no scripts, checks every installed package's registry signature (`npm audit signatures`), then runs Claude Code's install script, puts only `nodrail` and `claude` on `PATH`, runs `nodrail apply --runtime claude-code --yes`, then `nodrail job run <name> --event "$GITHUB_EVENT_PATH" --github-event "$GITHUB_EVENT_NAME"`. No event text is ever written into a script, and the workflows pass zizmor. `nodrail job run` refuses such a job outside a workflow (`--dry-run` shows it), and in one still requires the host to enforce the locked policy. Codex isn't a workflow's host yet: Codex runs project hooks only once a person trusts them.
  - **`runs_on: command`:** `command: [./launch.sh, …]` is the team's own launcher, started as an argument list with no shell; each argument that is a file in the project is kept from agents. `nodrail job run` gives it the brief on stdin and `NODRAIL_JOB`, `NODRAIL_RUN`, the key variables and `NODRAIL_JOB_INFO` (JSON) in its environment, ends it at the timeout, retries as declared, and maps its exit code to the outcome (0, 3, 4, 124 as `nodrail job run` exits; anything else failed). No job token is passed on, so no session is the job's: the other side runs its host with nodrail's hook (`nodrail apply` there) for the rules to apply.
  - **`nodrail policy lock`** refuses a `github` or `schedule` trigger on a job that isn't `github-actions`, a `command` without `runs_on: command` (and the reverse), `github` on another runner, Codex on GitHub Actions, and a workflow that would run past GitHub-hosted runners' 360 minutes. `nodrail plan` says, for each job, where it runs and what starts it.
  - **`run.started`** records the trigger that started the run (`manual`, `github` or `schedule`); `{{ job.trigger }}` in a brief is the same.

- 6a2b4e1: Webhooks (preview): `notifications:` in `nodrail.yaml` can send the control plane's own events to your HTTPS endpoint, signed.

  - **Events as a source:** `source: { event: job.attempt.finished | gate.held | budget.reached | run.stopped }`, with `where` on the event's data and `fields` naming exactly what is sent: the event's own fields and `keys.<name>` for keys declared `share: cloud` (a key that isn't shared is refused). `to: { webhook: <name> }` names a webhook an admin added in the console; its URL and signing secret are never in `nodrail.yaml` or git. The SDK adds `EVENT_TYPES`, `eventShape`, `compileEventNotification`, `keysRead` and `eventData`.
  - **`nodrail policy lock`** checks each notification against its event; it refuses one `to: { role }` or on a receipt, evidence or memory, which nothing sends yet. **`nodrail plan`** lists the webhook notifications it publishes, and **`apply`** publishes them with the project's revision. A control plane that doesn't list `notifications.webhook` in the `features` of `GET /api/v1/rules/live` is sent none, and `plan` says so (`forServer`, `CONTROL_PLANE_FEATURES`).

- 26e7a87: Rules can judge any word of a command, and every push guard uses it.

  - **`op: matches`** (engine version 8): a condition that holds when a text, or any text of a list, fits a pattern or any of a list of up to 50 (`*`, `?`, `[…]`, `[!…]`; case kept; matched in linear time, never by a regular expression). `{ field: …, op: matches, list: name }` reads the patterns from a list as one condition. A file using it needs `required_engine_version: 8`, so an older engine refuses it rather than ignore the condition; rendered policies say so too.
  - **`words`:** for a simple shell command (`command.run`), the engine reads its words, as its program gets them, from the command itself, whatever a caller sends; each part of a chain gets its own. With `command: { prefix: git push }`, a rule now judges an option or refspec wherever it is in the command.
  - **One push guard, shared:** the `repo-work` starter pack, `@nodrail/learnings` and the new **`@nodrail/dependency-updates` 1.0.1** deny any push with an option (`-*`: force, delete, mirror, all, tags, prune, push options and git's shortened spellings), a forced or mapped refspec (`+feat`, `feat:main`, `HEAD:refs/heads/main`, `:main`), `main`, `master`, `HEAD`, `@…`, a full ref name, or any word with a character outside a plain ref name (letters, digits, `.`, `_`, `/`, `-`), which the shell could expand into one of those before git reads it (`ma?n`, `[+]feat`, `~x`; braces, `$VAR`, `\` and substitutions are judged whole, so no rule allows them), anywhere in it, from one list (`PUSH_GUARD_WORDS`, `pushGuardRules` in `@nodrail/sdk/yaml`). What is left is `git push origin <branch>…`. Before, a rule read how the command started, so `git push origin feat:main`, `git push origin feat --force` and `git push origin -d main` were allowed. `@nodrail/dependency-updates` 1.0.0 stays as published, and a project's lock keeps the version it holds: if you use it, move to 1.0.1 with `nodrail add @nodrail/dependency-updates@1.0.1` (it updates the lock), or its push rule still allows `git push origin feat --force`. A new `nodrail add` takes 1.0.1. Rules read words, not what the remote does: protect the default branch on GitHub with a ruleset that blocks deletion and force pushes and requires a pull request.
  - **Commands the rules can't judge word by word**, those run through a wrapper (`sudo`, `env`, `xargs`, `sh -c`), `git -C <dir>`, or with shell syntax (`$(…)`, backticks, `$VAR`, braces, `\`), get no rule's allow. With the hook's `unmatched: allow` they go to the host's own permissions; keep the default `deny` if they must be refused.

### Patch Changes

- Updated dependencies [d502e99]
- Updated dependencies [e7c8179]
- Updated dependencies [26e7a87]
- Updated dependencies [6ad57d9]
- Updated dependencies [b87dc48]
- Updated dependencies [6a2b4e1]
- Updated dependencies [26e7a87]
  - @nodrail/sdk@0.15.0

## 0.12.0

### Minor Changes

- 86ace11: One capability handshake replaces the per-feature retries against an older control plane. The decision sender asks `GET /api/v1/runtime/capabilities` what the server reads (`run.keys`, `receipt.checked`), keeps the answer for an hour beside its queue, and sends each decision and step in that form: without the run's `keys`, or with a checked receipt's verdict, findings and usage instead, to a server that doesn't list them. A server without the route (404) is taken to read what every server since `@nodrail/sdk` 0.12.0 reads; any other answer leaves the queue for the next sender. A request refused for its input (`INVALID_INPUT`) makes the sender ask again once: when the server now reads less, as after a rollback, what it refused goes again in that form; otherwise the refusal is final. An upgraded server may get the older form for up to an hour.

  A role's property (`verdict`, `findings`, `usage`), or any part of one, that says `share: local` stays on the machine on every path: the step, a step's telemetry span and an older server's reading go without it, and the control plane derives nothing from it. `nodrail plan` names each gate in a connected project that waits on a verdict kept local, and each reported value that isn't text yet says `share: local`. Telemetry spans carry no free text, even text that says `share: cloud`. The Cloud hook client no longer resends a call without `run.subject`, a permit's `subject` or a report's `measured` when a server refuses them: every published server reads them. `@nodrail/sdk/protocol` exports `CONTROL_PLANE_FEATURES`.

  Migration from earlier builds of this release line, which were never published to npm and are changed with no aliases:

  | Before                                                                   | Now                                                                                             |
  | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
  | `connect.receipt_text: cloud` in `nodrail.yaml`                          | Refused. Mark each field that may leave `share: cloud`, or set `share: cloud` on its shape      |
  | `receipt_text` in `.nodrail/contracts.json`                              | Not written or read; run `nodrail apply`                                                        |
  | `share: cloud` only on free text (`share-type`)                          | Any field takes `share: cloud` or `share: local`; a shape takes `share` as its fields' default  |
  | A fixed receipt's `reason` and `lesson`, kept in the local ledger        | Notes like any other key, kept nowhere. Declare them as text fields of a receipt contract       |
  | `reason`, `lesson` on a ledger `step.finished` line and on a step record | Removed; a ledger line with them no longer reads: start the run again or remove its ledger file |
  | `SHARED_TEXT.receipt`                                                    | `SHARED_TEXT.value`                                                                             |
  | `cloudValue(shape, value, text)`, `checkedReceipt(reading, shape, text)` | `cloudValue(shape, value, { text })`, `checkedReceipt(reading, shape)`                          |
  | The sender's retry without keys, and its `no-keys.json`                  | The capability handshake; the file is no longer read                                            |
  | The sender's retry with a text-free step, and its `fallbacks.json`       | The capability handshake; the file is no longer read                                            |

- 72db115: The check runner (`nodrail mcp --allow-checks`) runs only what a committed, locked `nodrail.yaml` declares, in a copy built from git's raw objects, and records what it observed instead of a status of its own. Every reading of the work's revision runs git hardened.

  - **Committed, locked manifest only.** The server refuses to register checks when `nodrail.yaml` or `nodrail.lock.yaml` is a link, resolves outside the git work tree, or differs from HEAD as git compares them (line endings converted as the person's config says); when the manifest's sha256 differs from the lock's; or when the folder isn't in a git work tree. Each event records `observed.definition`, the sha256 of the check's definition as it ran.
  - **A copy from raw objects.** HEAD's files come from `git cat-file --batch`, with no checkout, hook or fsmonitor. With the new `checks.<name>.subject: work` (the default), the tracked changes (hidden ones included) and untracked, not-ignored files are copied byte for byte from the live tree, and so are files Git LFS stores. With `subject: commit`, the check runs only on a clean tree, about the commit. Ignored files are never copied. A submodule, a file reached through a linked folder, or a link whose target leaves the copy is refused. Every file is hashed against its expected blob after the copy is made, after setup and after the command; if one changed, nothing is recorded. The copies live in `~/.nodrail/checks`, outside every work tree, which the setup guard protects; the server refuses to start when a folder above it holds a `node_modules`, and checks run with `GIT_CEILING_DIRECTORIES` set to it. Each copy's marker records its server and check process group with their start times; at start, copies of servers no longer running are removed and the check groups they left are killed. A stopped server removes its copy.
  - **Setup.** The new optional `checks.<name>.setup: { command, timeout_seconds }` runs in the copy first, for dependencies (for example `pnpm install --frozen-lockfile --offline`). It may add files, not change the revision's.
  - **Processes.** On POSIX a check and its setup run in their own process group, killed whole on timeout, and what's left in it once the command exits. On Windows `taskkill /T /F` kills the tree on timeout while the command runs; a process left after it exits isn't found, and an exited PID is never killed. Checks see `PATH`, `PATHEXT`, `HOME`, the temp folders, `LANG`, `CI`, and on Windows `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `SystemRoot` and `ComSpec`, plus `GIT_CEILING_DIRECTORIES`.
  - **Generic observation.** A run records `{ exit_code, started_at, finished_at, definition }`. The value validated against the team's contract holds the observed fields its shape declares, plus fields the new `checks.<name>.record` derives with a declared mapping (`from: exit_code`). Nodrail no longer records `status: passed|failed`. The tool answers with what it observed, the validation, and a redacted tail of stdout and stderr (at most 4 KiB each), which stays in the answer and is never recorded.
  - **Only the check runner counts.** A new rule-file entry, `sources: { evidence: { <name>: <producer id> } }` (engine level 5 in its own file), pins evidence to the one local producer whose events meet a gate; the compiled evidence contract carries it as the producer's `id`. `plan` writes one for each declared check (`runtime:check`). `nodrail evidence run` refuses a pinned name. A producer id is only as strong as the ledger guard.
  - **Hardened revision.** `workRevision`, which the hook, `evidence show` and the check runner share, treats the repository's own config as untrusted and the person's system and global config as theirs. It drops the caller's `GIT_*` variables and replace refs, and runs no fsmonitor, hook, textconv or external diff from any config, with `--ignore-submodules=none`. The person's `safe.directory`, `core.excludesFile` and line endings apply. The only filter driver that runs is Git LFS's, exactly as `git lfs install` (or `git lfs install --skip-smudge`) writes it, from any config level, so a clean Git LFS tree reads as its commit; when tracked files use any other driver, or Git LFS's with a value changed, the revision is unknown and the reason names the driver. The revision is unknown too when the repository's own config includes other files. Reading it needs git 2.31 or later (`git config --show-scope`, and the `GIT_CONFIG_*` variables through which drivers are turned off, so no config value reaches git's command line); an older git makes the revision unknown. Files the index hides (assume-unchanged, skip-worktree, sparse checkout) are read from the work tree as their own part of the revision. `readWorkRevision` and `readWorkRevisionAsync` (off the event loop, with its own time budget) return why a revision can't be read, and the hook's denials, the simulator and `nodrail evidence show` say it with what to do.
  - **Guarded git config.** With the protect list, the hook denies `git config --global`, `--system`, `--file`/`-f` and `--edit`/`-e` (after `-C` or `-c` chains, behind prefixes, in chains and in `sh -c` lines), and any write to `~/.gitconfig`, `~/.config/git/config` or `$XDG_CONFIG_HOME/git/config`. It also protects `~/.nodrail/checks`.
  - **Plan notes.** `plan` notes each gate on a check whose contract accepts a non-zero exit and whose requirement has no `where`. It also notes each gate whose contract refuses even a run that exits 0, a gate that never opens.

  Migration, for projects that use checks from an earlier build of this release line:

  - A contract that declares `status` gets it only through the check's mapping. Add `record: { status: { from: exit_code, map: { "0": passed, "*": failed } } }` to each such check, or change the contract to read `exit_code` and gate on `where: { exit_code: 0 }`. Until then, `plan` notes that the gate never opens, and every run is recorded as invalid evidence.
  - Commit `nodrail.yaml` and `nodrail.lock.yaml` before starting `--allow-checks`; review changes to checks in pull requests.
  - A check whose name isn't declared as runtime-observed evidence in the policy now fails `nodrail policy lock`. Before, it failed only when the MCP server started.
  - The lock of a project that declares checks changes: run `nodrail policy lock` and commit it. Evidence recorded for a check by `nodrail evidence run` no longer counts. Run the check through `nodrail_run_check` again.
  - A check that needed ignored files from the live checkout, such as installed dependencies, or that ran git, fails in the copy until it declares a `setup`. A check that rewrites a tracked file, such as a formatter with `--write`, is no longer recorded.
  - For a gate on a push or a pull request, declare `subject: commit`.
  - The tool's answer no longer has `status`, and `revision-changed` is gone. Read `observed.exit_code` and `validation.state`.
  - Revisions of a dirty tree in a repository with textconv or external diff config may read differently than before: rerun local evidence for such work. A work tree whose index hides a changed file (assume-unchanged, skip-worktree) now reads as changed.
  - A repository whose tracked files use a filter driver other than Git LFS's as `git lfs install` writes it, or whose own config includes other files, has no revision, so revision-bound gates stay closed there: remove the driver (or run `git lfs install`), and move the include to your global git config.
  - Git 2.31 or later is needed to read a revision.
  - Agents under the setup guard can no longer run `git config --global`, `--system`, `--file` or `--edit`, or write the person's git config files; set those yourself.
  - The checks folder moved to `~/.nodrail/checks`. A `node_modules` in or above the home folder keeps `--allow-checks` from starting; move it.

- 4df1ea8: Receipt gates work on Codex. Each agent Codex starts with `spawn_agent` is a step of the run: `nodrail-policy hook --host codex` records Codex's `SubagentStart` and `SubagentStop` (Codex 0.169 or later), with the child's thread id and the type it was spawned as, and reads the receipt its final message ends with, as on Claude Code. An event that doesn't read that way records nothing, so a gate waiting for it stays shut; `wait_agent`'s result and the root's own `Stop` never finish a step. With gates, budgets or contracts, `nodrail apply` adds both events to `.codex/hooks.json`, without the deny fallback a tool call has, and `status` says which of them Codex doesn't trust yet; the Codex plugin's hooks (`codexHooks()` in `@nodrail/sdk/setup`) record them too. A child given another turn (`send_input`, `followup_task`) stops again with the same id: the local hook makes that turn a step of its own, so the latest turn's receipt decides, as on Claude Code. The turn starts at the child's own `UserPromptSubmit` (added to `.codex/hooks.json` with the step hooks) or at the parent's `send_input`, `followup_task` or `resume_agent` naming its thread id, unless the child acted since its last finish (a turn nobody saw is then running, and the input joins it); `send_message` only queues a message and starts no turn. A turn whose start nobody saw counts only if nothing happened since the child's last finish. If recording the handed turn fails, the call stays allowed and the hook only warns. **Known limitation:** with the Codex plugin and Cloud, the first turn's receipt is the one kept: a later turn's receipt is not read, so a gate a first `ship` opened stays open after a later `fix-first`. Until that is fixed, put `since:` on gates that check another agent's work. The starter packs allow starting, handing work to, waiting on, listing, interrupting and closing Codex agents, as they allow Claude Code subagents. `plan` now says why Codex usage telemetry isn't set up: Codex reads `[otel]` only from the person's own config.

  **Upgrading (`@nodrail/sdk/actions`):** `describeToolCall` without a host no longer reads Codex's agent tools: pass the host as its fourth argument, `describeToolCall(name, input, cwd, "codex")`, for `spawn_agent`, `send_input` and the rest to describe as `codex` calls.

  **Upgrading (Codex plugin):** starting an agent and handing work to one (`spawn_agent`, `send_input`, `send_message`, `followup_task`, `resume_agent`, with or without Codex's `collaboration` or `multi_agent_v<n>` namespace in front; a tool in a custom `features.multi_agent_v2.tool_namespace`, or a dynamic tool such as `crm_send_message`, isn't read as one) are now governed, so a gate can hold them. They are tool `codex`, operation `agent` (the spawned type as a resource of type `agent`) or the tool's own name. Until a rule allows them, each is denied.

- 3366270: Declared keys: a team names the values it groups and limits runs by, such as its tracker's `ENG-123`, a customer or a release train, and where each is read from. Nothing is built in.

  ```yaml
  keys:
    issue:
      from: [env:NODRAIL_ISSUE, brief:issue, "branch:([A-Z][A-Z0-9]+-\\d+)"]
      pattern: "[A-Z][A-Z0-9]+-\\d+" # optional
      share: cloud # optional; the default, local, keeps it on the machine
  ```

  - Sources are tried in order and the first that gives a value wins: an environment variable, a dispatch brief's reported, unclassified field (checked when the policy is locked), or a branch expression with exactly one capture group. A name matches `^[a-z][a-z0-9_]{0,31}$`; a value is at most 128 characters of a safe charset and is never used in a path.
  - The hook pins each run's value in its ledger as a `run.key` event with its name, value and source; `nodrail-policy runs` shows it.
  - Only keys declared `share: cloud` leave the machine: as `nodrail.key.<name>` on reported spans, as `run.keys` with a connected run's decisions and steps, and as `key.<name>` in each access check. `nodrail outcome submit` reads each merged PR's head branch in CI with nodrail.yaml's shared keys' `branch:` sources and sends `keys` with it; the control plane never runs a team's expression.
  - Reads filter by `key.<name>=<value>` and group by `key.<name>`: `GET /api/v1/runs`, `/insights/spend` and `/insights/outcomes` (`by=key.<name>`), `/runs/steps` (`group_by=key.<name>`), the MCP tools `list_runs`, `get_spend` and `query_steps`, `nodrail runs --key name=value`, and the console's runs list and reports.
  - Run limits count live sessions per value with `per: key.<name>`; `missing: deny` refuses a run with no value (see the one-limit note).
  - `branch:` expressions and `pattern` use a narrow grammar, checked when the policy is locked or published and again wherever one runs: a group may only be made optional (`(...)?`), never repeated, and holds no `|` when it is; quantifiers apply to one character, escape or class; no backreferences or lookarounds; at most 1 repeat with no bound (`*`, `+`, `{n,}`) that can match what follows it, and at most 4 that can't (`[A-Z0-9]+-`, or `\d+` at the end); and the optional parts, ranges and alternatives together stay few. The refusal says what to change.
  - The control plane keeps only key names its live policy declares `share: cloud`, whatever a hook, report or CI job sends, and checks each value's length and characters. `nodrail plan` and `apply` refuse a connected project's limit per a key that isn't shared.
  - A control plane that doesn't list `run.keys` in its capabilities (`GET /api/v1/runtime/capabilities`; one without the route lists nothing) gets decisions and steps without their keys.

  Migration from the built-in issue key, removed before release with no aliases:

  | Before                                  | Now                                                      |
  | --------------------------------------- | -------------------------------------------------------- |
  | `runs.issue_pattern`, `runs.issues`     | `keys: { issue: { from: [...], share: cloud } }`         |
  | `nodrail-policy hook --runs`            | Removed: `nodrail apply` carries `keys` in the contracts |
  | `across: issue`, `require_issue`        | `per: key.issue`, `missing: deny`                        |
  | `run_limit.issue`, `missing_issue`      | `run_limit.value`, `missing_value`                       |
  | `run.issue` ledger events               | `run.key` events                                         |
  | `nodrail.issue` span attribute          | `nodrail.key.issue`                                      |
  | `run.issue`, `issue=` (connected hook)  | `run.keys`, `key.issue=`                                 |
  | `nodrail runs --issue`, MCP `issue`     | `nodrail runs --key issue=ENG-123`, MCP `keys`           |
  | `by=issue`, `?issue=` in API reads      | `by=key.issue`, `?key.issue=`                            |
  | `issue_key` in run and outcome payloads | `keys`                                                   |

  The SDK no longer exports `issueKey()`, `currentIssue()`, `pinIssue()`, `pinnedIssue()`, `ISSUE_KEY`, `issueKeyOf()` or `issueFromBranch()`; use `keyValues`, `extractKey()`, `pinKey()` and `pinnedKeys()` instead.

  The `issue` declaration above does what `NODRAIL_ISSUE`, a brief's `issue` and the default branch pattern did. For `runs.issue_pattern: 'gh-(\d+)'` write `"branch:(gh-\\d+)"`; for `runs.issues: false`, declare no key. A ledger with `run.issue` events no longer reads: start the run again (`NODRAIL_RUN`) or remove its ledger file.

- 8a0e868: `nodrail import --follow-links` reads, read only, an agent file in a host's own agents folder (`.claude/agents/*.md`, `.codex/agents/*.toml`, `.github/agents/*.agent.md`) that is a link to a regular file outside the project, such as a folder beside it. Every other link out, including a skill's files, stays skipped; each file read from outside the project is listed under its own heading. Without the flag, such a link is skipped and listed with a hint, and the import goes on; a link that loops, leads nowhere or to anything but a regular file or folder is skipped the same way instead of stopping the import. A note whose frontmatter isn't valid YAML and names no agent, and an agent file over 1 MB, are skipped and listed; a skill file over 1 MB is listed as something that can't be carried over. `--strict` still stops on any of these. With `links: write-through` in `nodrail.yaml`, `apply` writes in place through an imported link to the file it led to at import, never anywhere else, and `destroy` puts that file's content back and keeps the link. By default `apply` still replaces the link, and `destroy` now also puts back a link that leads outside the project. `.nodrail/adopted.json` becomes version 2 once it records a link that leads outside the project.
- 7665510: One run limit: every `run_limit` is the same shape and is counted one way, by (limit, value), on the machine and in the control plane.

  ```yaml
  - run_limit: One task per customer
    id: per-customer
    max_active_runs: 1
    across: project # project (the default) | environment
    per: brief.customer_ref # or key.<name>, a declared key; or leave out
    count: dispatches # runs | sessions | dispatches; implied by per when left out
    missing: deny # skip (the default) | deny
    mode: warn # optional
  ```

  - `per` partitions a limit by any declared key (`key.<name>`) or by a reported, unclassified scalar field of a subagent's brief (`brief.<field>`). With `per: key.<name>` a limit counts live sessions; with `per: brief.<field>` it counts dispatches; with no `per` it counts runs, as released limits always have. `count` sets the unit explicitly. A `brief.*` limit always counts dispatches.
  - `missing: deny` refuses a call that has no value for `per`, and says where a value comes from. With `skip`, the default, the call isn't counted.
  - The control plane now counts limits on brief fields too. Only a field the team already reports (`report: true`) can be counted by; a connected hook sends it as `brief.<path>=<sha256 of the value>` rather than the value, and the control plane keeps it salted by workspace. A digest is not a secret: a short value's digest can be guessed. The hook gives a dispatch's place back at its outcome. Codex and Copilot dispatches still can't be counted, because the hook doesn't see them end. A limit that counts dispatches refuses them there, or warns in `mode: warn`.
  - One lease policy, the same on the machine and in the control plane: each sign of life of a session renews what it holds, at most once a minute. A session's lease runs out 10 minutes after the last one (`ACTIVE_LEASE_SECONDS`), a dispatch's an hour after it (`DISPATCH_LEASE_SECONDS`): a dispatch ends explicitly, so its lease only frees what a crash left, and a long silent tool call inside it keeps its place.
  - A dispatch ends at its outcome or at the end of its session's turn: `Stop`, the next `UserPromptSubmit` (an interrupted turn fires no `Stop`), `SessionEnd`, or a resume (`SessionStart` with `source: resume`, which a connected hook now forwards as `resume=1`). A session no longer refuses its own next dispatch after an interrupt or a crash.
  - A session refused for a value it moved to gives back the value it held. A session whose key value changes or is dropped gives back the old value at once, on the machine and in the control plane alike.
  - Without a control plane, one lease store holds every local lease: `.git/nodrail/leases.json`, with the value only as a digest. Leases an earlier nodrail kept are carried in once, then their files deleted. A store that can't be read names the file to delete; fields a later nodrail adds are read past. `nodrail leases list` and `nodrail leases release <ref> --confirm-ended` show and free them.
  - A session whose run key changes keeps its place under a limit that counts runs, on the machine and in the control plane.
  - The ledger, telemetry and lease locks now share the hardened process lock, and the Windows handling of pending deletes is kept. A lock marker records its holder's start time as well as its id, so a reused process id doesn't hold it; a lock held for one short step is taken back after 15 seconds whatever its holder's id says. A lock file left by an earlier nodrail is taken over once it is 30 seconds old, only the one observed.

  Migration. Every shape below was unreleased, and is removed with no alias. Released limits (`max_active_runs` with `across: project | environment`) compile and count as before.

  | Before                                                                  | Now                                                                                          |
  | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
  | `across: key.<name>`                                                    | `per: key.<name>` (`across` stays project or environment)                                    |
  | `require_key: true`                                                     | `missing: deny`                                                                              |
  | `group_by: { brief: <field>, missing: <m> }`                            | `per: brief.<field>` and `missing: <m>`                                                      |
  | access reply `run_limit.key`, `missing_key`                             | `run_limit.value`, `missing_value`                                                           |
  | access reply `unsupported_group_by`                                     | Removed: the control plane counts the dispatch                                               |
  | `nodrail dispatch list`, `release`                                      | `nodrail leases list`, `release`                                                             |
  | `.git/nodrail/leases/key-*.json`, `dispatch-leases.json`                | `.git/nodrail/leases.json`; old leases are carried in once, then their files deleted         |
  | SDK `limitKey`, `runLimitGroupBy`, `RunLimitGroupBy`                    | `limitPer`, `limitCount`, `LIMIT_PER`, `runLimitCounts`, `runLimitMissing`, `countedLocally` |
  | `run-ledger` `listDispatches`, `releaseDispatchSession`, `DISPATCH_REF` | `listLeases`, `releaseLeases`, `LEASE_REF`                                                   |

  Upgrade the control plane in one step, not as a rolling deploy: servers before and after this release count limits differently (reserved windows, or the registry), so running both at once can admit past a limit. Then update hooks, and only then publish a policy with `per`, `count` or `missing`. An earlier server or hook reads the run limit with a strict schema, so it refuses such a policy and fails closed.

- f96bb6d: One read over finished steps, the same on this machine, in Cloud and over MCP: `nodrail runs query`, the MCP tool `query_steps` and `GET /api/v1/runs/steps`. A query filters by agent, by any field of a step's record (`where`), by a declared key (`key.<name>=<value>`) and by a window (`since`, up to 90 days); groups by a field path or `key.<name>` (`group_by`); and measures `count`, `first_pass`, `gate_fail_rate`, `sum(<path>)` and `per_merged(<path>)`. `list` also returns the newest matching steps with their records. Nothing is built in: a step's record is its agent, verdict, findings, usage, receipt state, contract name and declared receipt value, so `group_by: value.team` groups by a team's own receipt field.

  - A team saves queries by name under `queries:` in nodrail.yaml and runs them with `nodrail runs query <name>` or `query_steps` with `query: "<name>"`; flags and inputs add to a saved query. A scorecard is a saved query (see the CLI docs).
  - Locally the query reads the run ledger, with the locked policy's gates for `first_pass` and `gate_fail_rate`; it needs no login and sends nothing. The ledger keeps no call's resource or parameters, so there a gate in force covers every call of its tool and operation; a call is held when the hook recorded the gate that denied it. The ledger knows no pull requests, so `per_merged` is null there and the answer's `notes` say why.
  - Cloud aggregates steps in SQL over the window and reads only what it keeps: a declared receipt's reporting projection and text its contract marks `share: cloud`. A gate covers a call as it matches one when deciding (agent, installation, tool, operation, resource, conditions, expiry), and calls a host decided count with the ones Cloud decided. `per_merged` attributes each step to the first merge from its run's branch at or after it, per pull request (repository and number), and a base branch's runs merge none.
  - Report-only steps count only when their report names its project and machine; a step sent through connected mode and also reported counts once (the same run, step and agent from the project's enrolled installation, or, without an enrollment to compare, finished within five minutes).
  - Rows come in one order locally and in Cloud (booleans, numbers, text by code point, no value last), at most 500, and `truncated` says when there were more; the console says so too. Cloud reads the calls `gate_fail_rate` needs oldest first, in pages, for at most about 3 seconds: past that, the answer is `truncated` and its `notes` say the rate counts the window's oldest calls only.
  - Over the URL, `where.<path>` repeats once per value, and one value is taken literally, commas and all; every other parameter still comes once. `nodrail runs query --where` takes a value whole: repeat it for more values.
  - The hook records the gate that denied a call on its ledger `action` (`gate`): the ledger kept no decision reason or rule id before, so a local `gate_fail_rate` couldn't tell a gate's denial from a rule's. The reader stays strict, so an SDK from before this release refuses a ledger line with `gate`, and a run whose ledger has one blocks its next call there. That happens when two host plugins on different SDK versions (say the Claude Code and Codex plugins) write to one ledger, when an older global `nodrail` or `nodrail-policy` reads a ledger a newer hook wrote, and after a downgrade. To recover, update every host plugin and global CLI that uses the repository to this release (each host's plugin update, and `npm i -g @nodrail/cli` for a global `nodrail`; `nodrail --version` says which you run); until then, start a new run (`NODRAIL_RUN`) or remove the run's ledger file in `.git/nodrail/runs/` (its budgets and gate evidence start again).
  - `@nodrail/sdk` exports `stepQuery`, `queriesField`, `parseMeasure`, `stepQueryParams`, `stepQueryFromParams`, `stepRecord`, `sortRows`, `compareGroups` and the answer types; `@nodrail/sdk/ledger` exports `queryRuns`. `nodrail-policy runs report` is unchanged.

  Removed before release, with no aliases:

  | Before                                                  | Now                                                                             |
  | ------------------------------------------------------- | ------------------------------------------------------------------------------- |
  | MCP `get_agent_scorecard`                               | `query_steps` with `group_by` and `measures`, or a saved `scorecard` query      |
  | `GET /api/v1/insights/scorecard?by=…&field=…`           | `GET /api/v1/runs/steps?group_by=…&measures=…`; `field=x` is `group_by=value.x` |
  | MCP `list_receipts`                                     | `query_steps` with `list`                                                       |
  | `nodrail runs receipts --verdict v --limit n`           | `nodrail runs query --where verdict=v --list n`                                 |
  | `GET /api/v1/runs/receipts`                             | `GET /api/v1/runs/steps?list=n`                                                 |
  | `localScorecard`, `listReceipts`, `parseSince` (ledger) | `queryRuns` with `stepQuery`                                                    |
  | `field_coverage`, distinct agents and executions        | `count` grouped by the field: steps without a value group as `null`             |

  `nodrail runs query --source cloud` and `query_steps` with a token need a control plane with `GET /api/v1/runs/steps`; an older one answers 404.

- 1fd8579: Run any project-declared local check through `nodrail mcp --allow-checks`. The runtime records what it observed as revision-bound evidence under the project's named contract. The project's contract decides what is valid evidence.
- ee32e3b: `nodrail runs query --list` lists the receipts this machine's run ledger kept, newest first, with each declared receipt's values, and needs no login. Without a token `nodrail mcp` now starts with only `query_steps`, reading the local ledger, instead of refusing to start. `nodrail apply` writes each agent's receipt contract to `.nodrail/contracts.json` for the Cloud hook. `nodrail plan` lists, in a connected project, each gate `where` on a receipt value its contract keeps local (`share`), which is met locally and never in Cloud, and each exact comparison on shared text.
- 89e241c: Gates whose requirements decide on `where` alone, with no `verdict`, as `@nodrail/sdk` now allows (engine level 7):

  - **`nodrail contracts explain`.** Such a requirement reads "builder gives a valid receipt", followed by its `where` conditions. A receipt's readers list the conditions with no empty verdict list.
  - **`nodrail plan`.** A connected project is told that a gate needs the verdict the contract keeps local only when the gate names verdicts. A gate on `where` alone is told about each local field it reads, as before.
  - **Locks.** `nodrail.lock.yaml` asks for engine level 7 when the effective policy has a requirement without `verdict` or a receipt with no verdict role, including one declared in `nodrail.yaml`. An older `nodrail` then asks to be updated. Other projects keep their lock byte for byte.

### Patch Changes

- cffc446: `nodrail mcp --allow-checks` loads a check whatever its evidence contract accepts, instead of refusing to start unless the contract accepts a fixed result shape. The result is validated against the team's contract when the check runs: one it refuses is recorded as invalid evidence and meets no gate. What a check records, and how a contract written in its own words maps it, is described with the check runner's hardening in this release.

  Migration from `@nodrail/issue-runner@1.0.0`: the catalog module was removed before it was released, and there is no compatible alias. It hard-coded role names (`dev`, `qa`, `reviewer`, `gatekeeper`), evidence names and a per-issue session limit, which teams now declare themselves. A project that imports it no longer locks. Replace the import with its policy, renamed to your own agents and checks: declare `qa-tests` and `release-checks` as runtime-observed, revision-bound evidence whose contract reads `exit_code` (and write `where: { exit_code: 0 }` in each requirement, or accept only `exit_code: 0`), gate the reviewer's dispatch on `qa-tests`, and gate `git push` on both checks and a `ship` verdict from the reviewer. Declare each check under `checks:` in nodrail.yaml and run it with `nodrail mcp --allow-checks`. Declare an `issue` key and add `run_limit` with `per: key.issue` only if you still want one session per issue.

  Migration for issue keys read from a branch or brief: a build from earlier in this release line read them by default. Nothing is read by default now: declare the key under `keys:` in nodrail.yaml, as the declared-keys changeset shows, and run `nodrail apply`.

- a3ecbec: On Windows, a package manager's batch shim (`npm`, `pnpm`, `npx` and the like) started by its bare name now runs wherever `nodrail` starts a program: a declared check and its setup (`[npm, test]`), `nodrail evidence run -- npm …`, and a connection's `command` (`npx …`), served directly or through the MCP proxy. cmd.exe read such a shim's own folder (`%~dp0`) as the working folder, so npm failed with `Cannot find module …\node_modules\npm\bin\npm-cli.js`. `nodrail` now looks a bare name up in the absolute folders of the child's PATH, with its PATHEXT, and starts it by its absolute path. A command given as a path, and every command on macOS and Linux, starts as before.

  - **Checks and `evidence run` fail closed.** A bare name that isn't in an absolute PATH folder doesn't start: the check records exit code 127, and `evidence run` exits 127, as on macOS and Linux. Windows would otherwise look in the working folder first, so a `vitest.cmd` committed to the project, or planted in a check's copy, could stand in for the real one.
  - **Connections** keep a bare name that isn't found, for cmd.exe to run (one of its built-ins, say), as before.
  - `PATH` and `PATHEXT` are read as Node reads them on Windows: in any case, and when two spellings are set (`PATH` and `Path`), the one that sorts first. A PATHEXT entry that is only `.` or holds a `\` or `/` is ignored.
  - Finding the hosts' tools (`claude`, `codex`, `copilot`) on Windows uses the same lookup, so it too reads only absolute PATH folders.

- a3ecbec: The package descriptions, keywords, READMEs and docs now start from what a team declares in `nodrail.yaml`: its own receipt shapes, keys, limits, gates, checks and saved queries, which Nodrail plans, applies and enforces. A new [recipes page](https://github.com/Nodrail/nodrail/blob/main/packages/cli/docs/recipes.md) shows common needs as configuration (runs grouped by a ticket, one session per ticket, a scorecard as a saved query, opt-in sharing of reasons and lessons, gates backed by evidence or by your own receipt fields, one dispatch per brief field, receipts from Codex subagents, and agents imported through links), and the tests lock and plan every example on it. No behaviour changes.
- cb9d15b: Fixes from a self-hosted end-to-end run:

  - A connected project whose Team has no `entry` plans and applies: the session agent `main`, which the Team's rules let start any member, is declared to the control plane with the Agents. Without an `entry`, no Agent may be named `main`.
  - `apply` after `destroy` sets up a project made with `nodrail import` again, including links taken over with `--follow-links`. `destroy` keeps `.nodrail/adopted.json` and import's copies, so the project is as import left it, and says so; remove both to treat those files as yours again. An imported file or `.mcp.json` server you remove while nodrail holds none of it stays removed: `plan` names it until you restore it or take it out of `.nodrail/adopted.json`.
  - `nodrail status` no longer lists Nodrail's own Codex `SubagentStart`, `SubagentStop` and `UserPromptSubmit` hooks as set up by someone else: every hook `apply` writes in `.codex/hooks.json` is read from one place.
  - In a project that runs Claude Code and Codex or Copilot, `plan` and `apply` no longer refuse a run limit that counts dispatches on the other host: they note that it only warns there, and name the runtime that keeps it as declared. In a project where no runtime counts dispatches, they still refuse it unless it is `mode: warn`.
  - Codex agent files and config leave out a Claude Code model (an alias such as `haiku`, or a `claude-…` name), which Codex can't run, and `plan` says so. Any other model, including a provider's name such as `anthropic/claude-…`, is kept.
  - `plan` says that a check's evidence is recorded with the MCP tool `nodrail_run_check`, not `nodrail evidence run`, which refuses evidence the policy pins to the check runner.

- 9a05c12: `gate_fail_rate` counts the same calls from the local ledger and from the control plane: a call the hook refused before recording it (a paused agent, a stopped run, a full run limit, a held path lock, a used-up or unknown telemetry budget, an unnamed run, an unreachable control plane) is in no run's ledger, so neither counts it. A connected hook now marks such a call `recorded: false` when it reports it, only to a control plane that lists the `decision.recorded` feature (an older one gets the decision without it); the control plane reads that mark, or, from an older hook, the kind of refusal it names.
- e190126: On Windows, a local lock (enrollment, project writes, the secret store) no longer crashes with `EPERM`, `EACCES` or `EBUSY` when another nodrail is releasing or reclaiming it at the same moment. Windows keeps a file or folder that another process is deleting in place until its last handle closes. A lock that runs into one now waits for it, then reports that another nodrail is busy if it is still there. It never removes anything it couldn't read. One acquire, commit or release waits at most 1.5 seconds in all across the lock, its guard and their entries, and a lease heartbeat waits at most 50 ms. A process lock that can't be released in that time emits a warning that other nodrail processes will find it busy until this one exits. On other systems these errors, including `EBUSY` on a claim, are still reported as they are.
- Updated dependencies [86ace11]
- Updated dependencies [72db115]
- Updated dependencies [4df1ea8]
- Updated dependencies [a3ecbec]
- Updated dependencies [3366270]
- Updated dependencies [cb9d15b]
- Updated dependencies [9a05c12]
- Updated dependencies [8a0e868]
- Updated dependencies [7665510]
- Updated dependencies [f96bb6d]
- Updated dependencies [1fd8579]
- Updated dependencies [ee32e3b]
- Updated dependencies [89e241c]
- Updated dependencies [e190126]
  - @nodrail/sdk@0.14.0

## 0.11.0

### Minor Changes

- 8b9cba4: An Agent can be read `from` a host agent file in the project: `from: { path, format }`, with `claude-agent/v1`, `codex-agent/v1` and `copilot-agent/v1`. The file is resolved into the canonical Agent before anything else reads it. Fields set in nodrail.yaml win, and plan names what they replace. The flow is one way: the file is never a place nodrail writes or a file apply recorded, and it is followed through links only inside the project. plan shows each resolved Agent with the file's sha256, and the file is in the lock and the workspace revision. A field the file has that an Agent can't carry is a note, or a problem with `plan --strict` and `apply --strict`.

  `nodrail import` now references in-project agent files and skill folders where they are instead of copying them; `--copy` keeps copying. A `.claude/agents` file that is a link is taken over as a link: apply replaces the link itself, never writing through it, and destroy puts it back. `nodrail eject <agent>|--all` writes such an Agent out in full.

### Patch Changes

- 8b9cba4: `nodrail import` follows a link when where it leads stays inside the project or the folder it is pointed at, so `.claude/agents` files that link into the project come through, each read once. A link that leads elsewhere, loops, or reaches something that isn't a file or folder still stops it, naming the link. A `.md` file without agent frontmatter, such as notes kept beside agents, is skipped and listed instead of stopping the import; `--strict` refuses skipped files. A file outside the hosts' own agents folders is no longer reported as seen twice.
- c544a69: A Team of more than 12 members now compiles. Its start rules were one per pair of members and host, so a policy's 500 rules held 12 members at most. Above 12, each member gets one rule per effect and host, naming up to 50 members in each, and the rule count grows with the members. Every start decides as before. Teams of up to 12 members are written exactly as before, so existing locks don't change.
- Updated dependencies [8b9cba4]
- Updated dependencies [c544a69]
  - @nodrail/sdk@0.13.0

## 0.10.0

### Minor Changes

- 3867375: `nodrail import` brings the setup you already have into `nodrail.yaml`. It reads each host's agents, skills and MCP servers in the project: Claude Code (`.claude/agents`, `.claude/skills`, `.mcp.json`), Codex (`.codex/agents`, `.agents/skills`, `[mcp_servers]` in `.codex/config.toml`) and Copilot (`.github/agents`, `.github/skills`, `.github/mcp.json`). It also reads any folder, glob or file it is pointed at (`nodrail import <path>`, `--agents`, `--skills`, `--mcp`), and with `--user` your own agents and skills. It writes an Agent per agent, with its instructions, model, effort, tools, disallowed tools and preloaded skills copied into the project (`--into`, `agents/` by default), a Team with no start agent, and a connection per MCP server whose tools the agents name.

  The same agent on several hosts becomes one Agent. A difference between hosts stops the import, naming both files, unless `--prefer claude|codex|copilot` settles it. Everything it can't carry is listed, and `--strict` refuses any. It never follows a link. It shows its plan and asks; `--yes` skips the question, and `--dry-run` only prints.

  Host files stay as they are. The ones `nodrail.yaml` now describes are recorded, with a copy, in `.nodrail/adopted.json`: `plan` shows them as rewritten (not as conflicts), `apply` replaces them, and `destroy` puts them back.

  Agents' `tools`, `disallowedTools` and `effort` are written into each host's agent file where the host can say them, and `plan` names what a host can't. A team without an `entry` sets no start agent: no `agent` in Claude Code's settings (one nodrail set before is taken out), no `developer_instructions` in Codex's config, and no `--agent` for Copilot or in the hook.

### Patch Changes

- Updated dependencies [3867375]
  - @nodrail/sdk@0.12.0

## 0.9.0

### Minor Changes

- df737f1: Native agent telemetry becomes measured cost. `nodrail apply` turns on Claude Code's own usage metrics and events for a connected project, or one that reports to a Nodrail, with a new `nodrail otel-headers` command as its `otelHeadersHelper`, so no credential is written to a file; prompt and tool content logging stays off, `plan` shows the change and `destroy` removes it. `telemetry.agent_usage: false` in nodrail.yaml turns it off, and `telemetry` no longer needs `traces`. The SDK adds `decodeMetrics()` and `decodeLogs()` for OTLP metric and log exports and `sessionRef()`; the connected hook's access check names its run and hashed session, and local run events carry `nodrail.session`, so a session's usage joins its run.
- 4417eeb: Telemetry budgets: a `budget` with `spend: { source: telemetry }` (US cents) or `tokens: { source: telemetry, types, model }` limits what the agents' own usage telemetry measured, per run or per day, for a run, the environment or a person (`across: person`), at engine level 6 (document version 5). A connected hook asks the control plane where they stand on SessionStart (which `nodrail apply` now hooks in Claude Code when the policy has telemetry budgets), SubagentStart and before each call, by the run key's hash, reusing an answer for 10 s per run in memory, and denies further work once one is used up; a `models` lever denies starting subagents on a matching declared model past a share of the budget. Claude Code's model aliases (`opus`, `sonnet`, `haiku`, `opusplan`) match the lever of their family, and a subagent's model is read from the project's `.claude/agents`, else `~/.claude/agents`. Without a control plane the hook denies the calls they cover and `nodrail plan` fails their activation; `nodrail budgets status` and `nodrail contracts explain` list them. Agent-reported `usd` stays refused. Budget run events now report their budget, amount, unit, state and measured path, with the call's budget key hashed.
- 8a450d7: `nodrail outcome submit` sends what happened to merged pull requests, for the cost of each PR that survives. Run from a GitHub Actions job on the default branch (an example workflow ships in `examples/workflows/nodrail-outcomes.yml`), it computes with git whether each PR merged unmodified, whether it was reverted, the lines it added and removed and how many of them changed again within the churn window (`--churn-days`, 7 by default), follows files renamed or moved since, reads which PR each merge came from with the job's read-only `GITHUB_TOKEN` (listing the PRs closed into the branch 100 a page, and leaving out PRs from forks), and sends only those counts and states with the job's OIDC token. Submissions stay within the control plane's 100 PRs and 64 KiB, and `--since` must reach two days past `--churn-days`. `--dry-run` prints what would be sent. `nodrail evidence submit` and `outcome submit` now share the OIDC and retry code.
- 552b25c: Loop guards and a kill switch for runs (engine level 6). A `guard` entry denies a call repeated with the same input (`repeats`) or a call that keeps failing (`failures`), naming the repeat, and `then: stop_run` stops the run too; watch mode reports `would_deny`. A stopped run denies every call until a person resumes it: `nodrail stop [run] --reason <text>` and `nodrail resume [run]` for local runs, the console for connected ones, which the hook asks on each access check. The run ledger records each action's `input_sha256` and each call's `action.result`. A file with guards compiles to document version 5; files without them compile as before, and a lock asks for engine level 6 only when its policy uses level 6 syntax.

  `nodrail apply` installs the outcome hooks (PostToolUse, PostToolUseFailure) for a policy with a `failures` guard even without budgets, so its breaker can trip. On Codex, whose PostToolUse doesn't say whether a call failed, no `action.result` is recorded, so a `failures` guard neither trips nor closes there. A guard with `then: stop_run` tells the agent the run is stopped instead of asking it to retry. Connected, a guard's stop holds on the machine until the control plane confirms it, then is handed over (`run.resumed` with `by: control_plane`); if the control plane refuses it for good (a 4xx other than 408 or 429, such as a server without the route yet), the hook says so and `nodrail resume` lifts it in the connected folder. A call whose run key can't be computed is blocked instead of being checked without its run. `nodrail stop <run>` and `nodrail resume <run>` refuse a run the ledger doesn't have, so a typo never reports a stop.

- 727fbbe: Coordinate parallel agents (engine level 6): `run_limit` (`max_active_runs` per project or environment) and `path_lock` (`exclusive_paths` globs one active run may change) compile to a version 5 document. A connected hook sends each session's heartbeat with its run and session digest, denies a call when a run limit is full (or when the call's run can't be told), reports the sha256 digests of the repository paths a file change the rules allow touches, with its repository's digest, and denies a change to a path another active run holds in that repository. A call the rules, gates or budgets deny takes no lock. Without a control plane the hook denies what they cover and `nodrail plan` refuses them. `nodrail apply` adds the policy hook on SessionStart, UserPromptSubmit, Notification, Stop and SessionEnd for connected projects (heartbeats that are never refused, so a session waiting on its person stays active and reads idle once it has gone without a tool call past its environment's threshold), and a lock asks for engine level 6 only when its policy uses level 6 syntax.
- 7cca375: `nodrail mcp` reads the one console: `get_run_overview` (a run's measured usage by model, stop, live sessions, PR outcome, where telemetry budgets stand for it, what its loop guards did and the runs that changed the same files), `get_spend` (measured spend by model, person, project or agent), `list_active_runs` (runs with a live session, idle or not, their conflicts and a merge order), `list_pr_outcomes` (merged PRs with whether they survived and their run's cost) and `get_dashboard` (spend today, cost per surviving PR, active, stuck and stopped runs, conflicts). All five only read; stopping, resuming and pausing stay with a person in the console.
- fa68d73: Agent usage telemetry is now opt-in and set in your own Claude Code user settings. Claude Code ignores its telemetry switches in a repository's `.claude/settings.json`, so `nodrail apply` asks once at a terminal (or takes `--usage-telemetry` / `--no-usage-telemetry`) and, with a yes, merges only its `env` entries and `otelHeadersHelper` into `$CLAUDE_CONFIG_DIR/settings.json` or `~/.claude/settings.json`, keeping the rest of the file, its layout and its mode. Without a terminal or a flag it skips and says so. The answer is remembered per project in `~/.nodrail/usage-telemetry.json`. `plan` shows the change on its own line, outside the project, and reports a second project with another Nodrail as a conflict instead of overwriting the first. `destroy` takes the entries out once no other applied project on the machine relies on them. `nodrail otel-headers` without a folder finds the project from the folder Claude Code runs in, and prints nothing outside a project that said yes, or when the exporter would send elsewhere. The project's settings keep only `OTEL_RESOURCE_ATTRIBUTES`; what an earlier apply wrote there is taken out.

### Patch Changes

- e51c3c7: Fixes from live agent sessions. The Inventory report counts unmanaged items under the control plane's keys (`mcp_server`), so a machine with an MCP server nodrail didn't set up is reported instead of refused, and `apply` says when the control plane refused the report (with its error code) instead of calling it unreachable. `nodrail otel-headers` sends usage from a git worktree or second checkout of a project that said yes to usage telemetry, by the project's id, unless that folder said no itself.
- df737f1: Agent usage telemetry setup fixes. `nodrail otel-headers` now finds the project from any folder inside it, so Claude Code's headers helper keeps working when `CLAUDE_PROJECT_DIR` isn't set. `plan` and `apply` report a conflict when `.claude/settings.local.json` turns on an `OTEL_LOG_*` content switch, because it would win over the project's settings and send prompt or tool content to Nodrail. `destroy`, or turning `agent_usage` off, now leaves the `env` entries and headers helper you already had, even when nodrail would have set the same value.
- df737f1: Agent usage telemetry sends less about you. `nodrail apply` now also sets `OTEL_METRICS_INCLUDE_ACCOUNT_UUID`, `OTEL_METRICS_INCLUDE_VERSION`, `OTEL_METRICS_INCLUDE_ENTRYPOINT` and `OTEL_METRICS_INCLUDE_REPOSITORY` to `false` for Claude Code, so your account id and install details no longer leave the machine with its telemetry. `plan` reports a conflict when your settings, or `.claude/settings.local.json`, turn any of them back on. The telemetry page now says what Claude Code still sends that can't be turned off (such as `user.email`, `organization.id` and its other events) and that Nodrail discards it on arrival.
- eee4ea3: The READMEs and guides cover governance and observability together: the SDK's README, rules, runs, library and security model pages describe loop guards, stopped runs, run limits and path locks, telemetry budgets (now in the rules reference too), the OTLP decoders and what each of them sends; the CLI's README adds cost, loops and parallel agents, the new MCP reads and a guide index, and its CLI reference and playbooks name `stop`, `resume`, `outcome submit`, `otel-headers` and `mcp`, and the run event attributes and usage telemetry `apply` turns on.
- Updated dependencies [e51c3c7]
- Updated dependencies [df737f1]
- Updated dependencies [4417eeb]
- Updated dependencies [552b25c]
- Updated dependencies [727fbbe]
- Updated dependencies [eee4ea3]
- Updated dependencies [4417eeb]
  - @nodrail/sdk@0.11.0

## 0.8.2

### Patch Changes

- 323875e: Describe Nodrail as the open control plane for AI coding agents in the package description and README: the CLI declares and applies the whole agent setup, and the SDK builds on it from your own code.
- Updated dependencies [323875e]
  - @nodrail/sdk@0.10.1

## 0.8.1

### Patch Changes

- 43e93ee: Depend on @nodrail/sdk.
- Updated dependencies [43e93ee]
  - @nodrail/sdk@0.10.0

## 0.8.0

### Minor Changes

- a0740a3: Add `nodrail mcp`: Nodrail as an MCP server over stdio, which replaces the never-published `@nodrail/mcp` package. Read tools (`whoami`, `search_activity`, `get_activity_event`, `list_runs`, `get_run`, `get_rules_yaml`, `get_insights`), `preview_rules` when the token can publish rules, and `publish_rules` only with `--allow-publish`, the token's scope and the person's role, confirmed through MCP elicitation. Set up with `claude mcp add nodrail --env NODRAIL_TOKEN=ndp_… -- npx -y @nodrail/cli mcp`; see `docs/mcp.md`.

### Patch Changes

- d963ec8: Security hardening from the first CodeQL review of the public monorepo: local secret and evidence files are read through a checked file descriptor (no symlink or swap between check and read), receipt and Markdown parsing no longer use backtracking-prone patterns, and telemetry writes its status atomically and refuses redirects. First release built from Nodrail/nodrail.
- 4384aaa: Point package metadata and documentation to the unified Nodrail repository.
- Updated dependencies [d963ec8]
- Updated dependencies [4384aaa]
  - @nodrail/policy-engine@0.9.2

## 0.7.1

- Run Windows host and connector batch launchers even when PATH omits Windows system tools.

- Verify browser sign-in launch commands for Windows, macOS and Linux on every test host.

- Confirm browser CLI sign-in without prompting for workspace creation when the selected workspace is unavailable.
- Ship the support-desk example with ignore rules for generated host files and document how to verify Claude Code at runtime.

- Run connect preflight before updating project files. Protect local credentials with Windows DPAPI or private POSIX permissions, migrate older files on read, and fence credential publication against expired writers.

- Validate connect destinations before writing, distinguish hook configuration from host-confirmed activation, and provide teammate setup and teardown instructions. Destroy can reconcile an interrupted enrollment through personal CLI sign-in.

- Report hook activation and pending policy revisions separately. Use the same machine setup totals in plan and apply.

- Recover interrupted enrollments during destroy, preserve rotated credentials, and require explicit review before connecting a project with unlocked edits. Connect preserves file permissions.

- Add `nodrail connect` for browser sign-in, configuration and planning. Summarize connected plans and link applied projects to Activity → Runs.
- Apply host-only changes such as watch mode without publishing another version of the same policy.

- Keep applied enrollment bindings outside the project and retry an incomplete disconnect without losing the credential. Group removed catalog rules in concise plans.

- Show the next policy version and its published rule counts in connected plans. Expand catalog changes with `--details`.
- Send the first Inventory observation at apply time. On destroy, revoke and remove the enrolled credential and provide server-side cleanup instructions if it could not be revoked.
- Only show the legacy migration notice for detected legacy configuration.

- Make connect, plan, and apply accept legacy hex machine IDs. Preserve valid machine ID files and show how to repair malformed files.

## 0.7.0

Uses `@nodrail/policy-engine` 0.9.0, published with it. `nodrail login` opens
the browser once; `nodrail apply` registers declared agents and enrolls this
machine, so no credential is copied by hand.

- CLI 0.7.0 supports the console’s generated project setup for Claude Code, Codex and Copilot.

- Show takeover impact, refresh stale machine enrollment and publish locked contract and evidence bindings on apply.

- Sign in with the browser, then plan and apply agents, policy and machine enrollment from a locked project.
- Generate project IDs for copied examples and show control-plane additions and removals before confirmation.

- Apply writes a private record so the Claude Code plugin can step aside for the verified project hook. Credential preflight checks the configured issuer before sending a bearer.

- Connected observations write to Inventory with the machine credential. Additional OTLP export remains optional.
- Allow Codex setup to complete while reporting hook trust and watch mode separately. Share command argument validation with the public docs checks.

- Generate host hooks and MCP connections with the running CLI's absolute Node and entry paths, including connections declared as command: nodrail.
- Require a current, enforcing hook for plan --require-active. Add Copilot to the support desk.
- Show source drift and the connected hook's last policy check in status. Name session restart and live-policy behavior after destroy.
- Document the cutover from standalone plugins and CLI 0.4/0.5. Render Insights from the server's decision counters without relying on timing fields.

## 0.6.0

Uses `@nodrail/policy-engine` 0.8.0, published with it. 0.5.0 was never
published to npm; 0.6.0 includes its changes.

- Install the connected engine hook on Claude Code, Codex and Copilot.
  `decide: cloud` publishes and pins policy for host-side decisions, evidence
  reads and reporting. `decide: local` uses repository policy.
- Support `enforce: watch` and retire `nodrail connect hook`. Reapply the setup
  to replace an installed legacy hook.

## 0.5.0

Uses `@nodrail/policy-engine` 0.7.0, published with it. `connect:` and
`plan`/`apply` connect a project to a control plane; the effective policy
is `.nodrail/effective.yaml`; the approval commands are gone.

### Removed

- `nodrail approvals`, `nodrail approve` and `nodrail reject`, with
  `NodrailApi.approvals()`, `approval()` and `decide()`: nothing waits for a
  person, so there is nothing to approve. A rule allows or denies; gates,
  budgets and evidence say when a call is allowed.

### Changed

- The connected hook's timeout in `.claude/settings.json` is 30 seconds (it
  was 360, to wait for a person); a call Nodrail hasn't answered in 25 is
  denied.
- `@nodrail/dependency-updates`: the deps agent commits and pushes its own
  branch, and is denied changing package.json, pushes that name no branch or
  name main or master, and force pushes; nothing waits for a person.
  `@nodrail/merge-reviewed-pr` says to override its merge rule with `deny`
  to keep merging for people only. The support-desk example lets support
  publish to `help-center` only.
- The README leads with `nodrail.yaml`, `plan` and `apply`.

### Added

- `nodrail policy hook --report <file>` (from `@nodrail/policy-engine`):
  the engine's hook records each decision and outcome in Nodrail through
  `POST /api/v1/runtime/decisions`, queued on disk and sent by a detached
  process, never delaying a decision. `apply` doesn't install it yet.

- `plan` reads `connect:`. It says who decides, and with a
  credential it asks Nodrail's new `GET /api/v1/runtime/identity` whose it
  is, failing when it belongs to another workspace or environment; it never
  prints it. `decide: cloud` and `enforce: watch` are checked but refused
  for now (`!`), so `apply` doesn't set up a project that would silently
  decide on this machine. `decide: local` works as before. See "Connect to
  Nodrail" in `docs/playbooks.md`.
- With `decide: cloud`, `plan` compares the policy live in the environment
  with the lock, through Nodrail's new `GET /api/v1/rules/live`. It reports
  in sync, "apply publishes" (with its preview), or drift: rules changed in
  Nodrail or by another project, refused unless `--replace-live`. `apply`
  publishes the locked policy, tagged with the project's `id` and lock,
  before it writes any file.
- `decide: cloud` works for Claude Code (connected mode PR 3). `apply`
  installs `nodrail connect hook` on every event the plugin hooks. It runs
  the local guards first (protect list, setup, run ledger, connections'
  data), then asks Nodrail with `@nodrail/client`'s hook, using the
  credential `connect:` names. `.nodrail/connect.json` holds references
  only. `apply` refuses when the live policy can't be checked. `status`
  knows the connected hook.

## 0.4.0

Uses `@nodrail/policy-engine` 0.6.0, published with it: engine levels 4
and 5 (declared contracts, evidence and numeric budgets).

### Added

- Engine level 5 (Wave 3): evidence and numeric budgets in a project.
  - With numeric budgets, `apply` registers the policy hook on
    `PostToolUse` and `PostToolUseFailure` (Claude Code), `PostToolUse`
    (Codex) and `postToolUse` (Copilot), so reservations settle. A project
    without them gets byte-identical files and settings.
  - `nodrail evidence run <name> -- <cmd>`: reads the revision before and
    after the command and the JSON it wrote to `$NODRAIL_EVIDENCE_OUT`;
    nothing written is `missing`, a revision that changed is an unknown
    subject. `evidence show` lists the events and what each gate makes of
    them. `evidence submit` sends a GitHub Actions result to Cloud with the
    job's OIDC token (exit 0 stored, 3 refused, 4 unreachable). See
    `docs/evidence.md`.
  - `nodrail budgets status` and `budgets reconcile <key>
--consumed|--released --note`: the local ledger's numbers and the
    person's word on an unknown reservation, with the engine's `/ledger`.
    See `docs/budgets.md`.
  - `plan` lists each budget's label (enforced allowance, measured usage,
    agent-reported usage), window and scope, and each evidence
    requirement's authority and producers; it fails activation for
    `across: environment` in a local setup, for runtime-observed evidence
    without the setup guard, and for a missing or revoked verifier (checked
    with Cloud when there is a token). `contracts explain` says the same for
    a gate or a budget.
  - `apply` writes `.nodrail/evidence.json` (`{ url, workspace_revision }`)
    and gives the hook `--evidence` when a gate reads evidence a verifier
    produces, and `.nodrail/contracts.json` (the compiled brief and input
    contracts) for the Cloud hook to send `params.brief`.

### Changed

- Gates now use only each agent's latest finished step, per revision with
  `subject: revision` (engine). Existing gates change too, including
  level-3 gates without contracts: a QA `pass` followed by a QA `fail` now
  closes a gate that 0.3.2 left open.

### Fixed

- Evidence can be declared with nodrail.yaml's contracts: `evidence:` sits
  next to `shapes:` and `receipts:`, and the generated `nodrail.yaml
(contracts)` entry carries it, at engine level 5 only when there is some.
  A rule file's own evidence entry is refused while nodrail.yaml declares
  contracts ("declare them once"). Projects without evidence get the same
  files as before.
- The hook keeps agents out of the run ledger, and `plan` fails activation
  for runtime-observed evidence when that guard isn't on.
- `contracts explain evidence:<name>` explains the evidence (producers,
  subject, the gates that read it and with which authority), also when it
  is declared in a rule file.
- `plan` and `evidence show` list a command gate once, by its declared id.
- `status` sees `disableAllHooks` in the project's `.claude/settings.json`,
  as `plan` does, and lists it under "Since apply", as it does a policy
  hook removed, narrowed to some tools, or edited to drop its protect list.
- A project whose policy compiles to a version 4 document could not be
  locked: the effective policy was rendered back before the joined files
  were tried, and the engine can't render version 4 yet.

- Declared receipt contracts: `shapes:` and
  `receipts:` in `nodrail.yaml`, `spec.receipt` and `spec.brief` on Agent
  resources, compiled by the engine's contracts compiler. `apply` writes
  one marked receipt section, with an example that validates against the
  contract, into each generated agent file; source files are untouched.
- `nodrail contracts render <agent>`, `validate <target> <file>` and
  `explain <binding|gate>`: offline, side-effect free.
- The lock records the contracts' digests and the resolved bindings; `policy
lock` and `plan` classify a change as breaking, disclosure (a field newly
  reported), unknown or compatible. See `docs/contracts.md`.

- Receipts are enforced: the effective policy carries the receipts the
  agents end with as one `contracts` entry (engine level 4), so the hook
  reads each agent's final message against its contract, and a gate's
  `where:` on a receipt is checked. Claude Code and Copilot both run the
  hook on a subagent's start and stop whenever the policy has gates,
  budgets or receipts (Copilot had no step hooks before: its gates never
  opened). On Codex nothing captures a receipt yet, so a gate that waits
  for one stays closed.
- `nodrail contracts validate` reads a message with the engine's own
  receipt reader, fenced or `format: header`, and says the verdict and
  findings count it reads. Each generated example is read back the same
  way before it is written. A header receipt's example writes the verdict
  word in capitals, and its section says the verdict may be in any case.

### Changed

- The CLI imports the engine's public `@nodrail/policy-engine/contracts`
  subpath; no more source aliases, and no `canonicalize` dependency.
- A contracts entry in a rule file of a project whose `nodrail.yaml`
  declares contracts is refused: declare them once, in `nodrail.yaml`.

A project that declares no contracts is locked and set up byte for byte as
before, apart from the engine level its lock records (now 4).

### Briefs and operation inputs enforced by the hook

- The effective policy's `contracts` entry now also carries each Agent's
  brief, as declared, and each connection operation's `input`, with the
  shapes they need. The hook checks a dispatch's brief before the agent
  starts and a call's arguments before any rule; rules
  and gates read them with `where` on `brief.` and `input.`. On Codex the
  dispatch prompt is encrypted, so starting an agent that has a brief is
  denied. A project that declares a brief or an input gets a new effective
  policy: lock it again.
- The object form of `spec.brief` (`format: header` with aliases) is
  rendered as `key: value` lines, and `validate brief:` and the generated
  examples use the engine's `readBrief`, the hook's own reader.
- Header findings counts: render writes a findings object as
  `findings: 0 blocker / 1 major`, `validate` says `1 finding (0 blocker /
1 major)` (`findingsLine` in `--json`), and `explain` describes it.
- `plan` lists each `where` on a brief or input field the projection
  doesn't report: Nodrail Cloud never meets it (fail-closed); `explain`
  marks it.
- `validate input:` checks arguments with the engine's `checkInput`.

### Briefs (preview)

- An Agent's `spec.brief` is written into the files of the agents that
  start it (the Team's handoffs): one marked section with the
  `nodrail-brief` block to end the dispatch prompt with, each property, and
  an example that is validated and read back before it is written. Nothing
  checks a dispatch yet: that is the engine's brief reader.
- `nodrail contracts render <agent>` prints every section of an agent's
  file; `render brief:<agent>` the brief section alone. `validate
brief:<agent>` reads a dispatch prompt's final `nodrail-brief` block, and
  `validate`/`explain` take `input:<c>.<tool>` and `output:<c>.<tool>`.
- `policy lock` and `plan` classify brief and connection-shape changes: a
  narrowed brief, input or output is breaking; a newly declared input or
  output is breaking (calls or results that passed are now refused or
  withheld); a removed one is `unknown`, to review as a policy change.

### Connectors: mediated input and result contracts (preview)

- A mediated connection checks an operation's declared `input` before the
  provider is called (a refused call never reaches it) and its declared
  `output` before the agent may use the result. An invalid or unreadable
  result is withheld with the paths that fail; the provider is called once
  and never again by Nodrail. Each call is recorded with what the provider
  did (`succeeded`, `failed`, `not-called`, `unknown`) apart from whether its
  input and result conform (`valid`, `invalid`, `unsupported`). Errors and
  records never hold a value. Works for Nodrail's own connectors and for any
  MCP server on stdio behind a proxy. See `docs/connectors.md`.
- Wired: `nodrail.yaml` accepts `connections.<c>.operations.<tool>.input`
  and `output`, locks them, and `apply` writes each mediated connection's
  compiled contracts into `.nodrail/connections.json`. `nodrail connection
run` then serves that connection mediated: Nodrail's own connectors in
  process, any other provider through the proxy, each given exactly the
  environment the connection declares. Records go to
  `.nodrail/records/<connection>/calls.jsonl`, which `destroy` keeps. A
  connection that declares neither starts as before.
- MCP tool answers keep a provider's `content` blocks, `structuredContent`
  and `outputSchema`.

## 0.3.2

Uses `@nodrail/policy-engine` 0.5.2: a git that doesn't answer in time
blocks the call instead of moving the run ledger.

### Fixed

- Run gates never opened on Claude Code: `apply` didn't register the policy
  hook on `SubagentStart` and `SubagentStop`, so no step was recorded and
  every gate with `requires:` stayed unmet (it failed closed). With gates or
  budgets in the policy, `apply` now adds both; `destroy` takes them out.
  Codex has no such events, so a gate still denies there: see
  `docs/compatibility.md`.

## 0.3.1

Uses `@nodrail/policy-engine` 0.5.1: a machine id that can't be kept no
longer turns an allowed call into a block, and a cut OTLP answer is no
longer counted as delivered.

## 0.3.0

GitHub Copilot CLI as a runtime, the reporting contract v2, observation,
`nodrail status`, `destroy`, plugins, connections and the reproducible
workspace lock. Uses `@nodrail/policy-engine` 0.5.0.

### Security

- `nodrail plan` no longer starts a connection: it read the secrets a
  cloned `nodrail.yaml` named and ran the project's code with them before
  anyone accepted anything. `plan` now shows each connection's command
  line and the secrets it gets by name, and starts nothing; `apply` starts
  each once to check its tools only after the plan is accepted, and stops
  before writing when one doesn't match.
- Every project file a connection's command line names is locked and kept
  from agents, the command included, written with or without `./` or as
  `--flag=value`. Before, only `./` arguments were.
- A connection's data (`data:`, such as a memory file) is reached only
  through the connection. Before, an agent the policy kept from
  `support-memory` could still read `memory/support.jsonl` with `Read` or
  `cat`, as verified live on Claude Code 2.1.328. The hook now denies any
  file tool on it, and any shell command naming it, whatever the rules say.

### Changed

- Reporting contract v2:
  - **Auth:** `telemetry.traces.bearer` takes a raw token and sends `Authorization: Bearer`. Before, the docs had you put `Bearer ndp_…` in `NODRAIL_TOKEN`, which then broke the CLI's own use of that variable.
  - **Honest counts:** the sender reads OTLP partial success and counts kept, refused, unknown and dropped spans apart. Before, a 200 that refused spans counted them as sent. A 4xx is final; 408, 429 and 5xx retry with the same span ids.
  - **Project id:** `id:` in nodrail.yaml is the project's stable id for reports. `workspace publish` and `workspace show` need it.
  - **More reported:** decisions carry the policy's full SHA-256, the machine and the run. A run's steps and actions are reported as `nodrail.run.event`.

### Added

- GitHub Copilot CLI as a runtime (preview): `runtimes: [copilot]` and `--runtime copilot`.
  - `apply` writes `.github/agents/<name>.agent.md`, the skills in `.github/skills`, the connections in `.github/mcp.json`, and the policy hook and session-start observer in `.github/hooks/nodrail.json`. Start the team with `copilot --agent <entry>`.
  - The hook reads Copilot's calls as the Claude Code calls they are, so the same rules and modules judge them. An `apply_patch` is judged once per file it names, and a review is a deny.
  - Copilot runs the project's hooks once you trust the folder, and `status` says whether you have. `disableAllHooks` in any settings file Copilot reads makes `plan` show `!`.
  - Plugins aren't set up for Copilot yet.
  - Verified live with Copilot CLI 1.0.114: the desk's rules allowed and denied MCP connection calls per agent.
- Nodrail's Claude Code hook judges correctly when Copilot runs it. Copilot also runs a project's `.claude/settings.json` hooks.

- Observation (preview): `apply` adds a session-start hook on each host
  that runs `nodrail observe`, which records the project's latest status
  in `~/.nodrail/observations/`: counts by default, names only with
  `observe: { names: true }`, never contents or secrets. It starts apart
  and returns at once, and never fails a session. `observe: {
sessionStart: false }` leaves the hook out. `nodrail status` shows
  whether it's on and when it last recorded (stale after 24 hours). On
  Codex the new hook runs once you trust it in `/hooks`; the policy hook
  stays trusted.
- With `telemetry:` set, each observation is also sent, one
  `nodrail.observation` span per host, through the same bounded queue as
  the decisions: counts, revisions and activation; names only with
  `observe: { names: true }`; never the project's path.
- `nodrail workspace publish` (preview) makes the lock's workspace revision
  the one your team should run in a Nodrail Cloud environment: the project
  name, digests and file paths, never contents. `nodrail workspace show`
  compares it with the lock here and each host's applied revision.
- Observations carry `nodrail.machine`, a random id made once in
  `~/.nodrail/machine-id`, never the hostname.
- `nodrail status` (preview): each host as `apply` set it up, next to what
  is there now: the revision and whether the lock moved on, whether the
  hook runs, files and settings changed since apply, and the agents,
  skills, MCP servers, plugins and hooks the host loads that nodrail
  doesn't manage, here and for the user. Read-only and offline; names
  only, never contents or secrets. Exits 1 unless every host is in step
  and enforced.
- `nodrail destroy` (preview) takes out what `apply` set up, for every
  host or the one `--runtime` names, after showing what and asking: the
  files nodrail wrote and still hold what it wrote, and its entries in
  shared settings. Your entries and edits, `nodrail.yaml`, the lock, the
  resources and connection data stay; a Codex plugin install is named for
  you to remove.
- `plan` reads an administrator's settings and marks what wouldn't load:
  on Claude Code (`managed-settings.json` and `managed-settings.d/`),
  connections denied or not allowed, the project's marketplace not
  allowed, plugins turned off, agents or skills kept to plugins, another
  agent forced (`!`); on Codex, what `requirements.toml` may turn off
  (`?`). A configuration profile it can't read is marked `?`. The hook is
  also `inactive` when managed drop-ins turn hooks off or keep them to
  plugins.
- Plugins from git (preview): `from: { git, commit, path }` on a plugin
  pins it to a full commit id; a branch or tag is refused.
  `nodrail plugin fetch` copies that commit's files into the plugin's
  folder, read from git's objects so nothing in the repository runs, and
  refuses links and submodules. The lock then shows the files for review.
  `--check` compares and exits 1 when a folder differs; `plan` marks such
  a plugin `?` with that command.
- `data:` on a connection (preview) names what it keeps: never locked, kept
  from file tools and the shell, and never removed. `plan` shows it, and
  once a connection is gone from `nodrail.yaml`, says where its data stays.
- `plan` marks a connection `?` when `npx`, `bunx` or `uvx` fetches its
  package with no exact version, so each start may run another release.

- Plugins (preview): `plugins` and `agentPlugins` in `nodrail.yaml`
  declare plugin folders in the project, their MCP servers' operations, and
  who may use them. `apply` lists them in a project marketplace and switches
  them on for Claude Code and Codex, installing nothing. Claude Code loads
  them once the folder is trusted. For Codex, `plan` names the
  `codex plugin add` the person runs. The hook reads plugin tool calls as
  either host names them, plugin files are locked in the workspace and kept
  from agents, and members given a plugin may load its skills.
- `docs/compatibility.md`: the profile the workspace was verified on live
  (macOS, Node, Claude Code, Codex), what each host proves, migration notes
  for lock format 2 and the new Team rules, and the limits.
- The workspace digest also covers the effective policy, so the same files
  compiled by another engine into another policy are another revision.
  Setup locks change once: run `nodrail policy lock`.
- The support-desk example's agents can load their `cite-sources` skill on
  Claude Code (the engine's Team rules now allow it); the example is
  relocked.
- The support-desk example names the versions it was last run with
  (`tested:`), and its README checks both hosts with
  `plan --require-active` and explains the workspace lock. The package
  check now sets the example up from the installed tarball with stand-in
  hosts: plan on both starts no connector, apply starts the packaged
  connectors once, a second apply changes nothing, and Claude Code's hook
  is `configured`.
- `apply` also stops when the lock was remade after the plan was shown.
- `plan` separates whether apply could go ahead from whether the host
  enforces the policy. `Policy hook:` and `activation` in `--json` say
  `verified` (Codex said so), `configured` (Claude Code: the hook is in
  place and no settings file turns hooks off), `inactive` or `unknown`.
  `plan --require-active` also exits with 1 unless the policy is enforced;
  the default exit and the `active` key are unchanged.
- `plan` shows the reviewed revision it sets up, and `apply` records it
  per host (`revision`, `applied` in `--json`). With both hosts in one
  folder, `plan` says when a policy change reaches the other host's open
  sessions and which `apply --runtime` brings its agents and skills up to
  date. A missing `.nodrail/setup-state.json` is named, with what to do.
- The lock records a setup's whole workspace (`lock: 2`). Besides the
  policy, it hashes each agent's instructions and every skill file, and
  gives one digest over everything the setup is made from, the same on any
  machine. `plan` adds a `workspace` check that names each changed, added or
  removed file and blocks `apply` until `nodrail policy lock` reviews it.
  `policy lock` lists those changes. A policy-only project keeps `lock: 1`,
  and an older setup lock is upgraded by locking again.
- `tested` in `nodrail.yaml` (proposed): the exact `nodrail`, Node and host
  versions a workspace was tested with. `plan` shows `✓ tested` when they
  match and `? tested: unverified here: …` when not, without blocking;
  `plan --json` marks it `"unverified": true`.
- Memory through a connection (preview): a plain `env` value starting with
  `./` reaches the connection as an absolute path in the project, and `plan`
  shows it. A memory provider such as the reference MCP memory server keeps
  each agent's scope in a project file. See "Memory" in the playbooks.
- `nodrail example [name] [folder]` (preview) copies an example project out
  of the package. `support-desk` sets up marketing and support on Claude
  Code or Codex from one file: a skill, a handbook search, an outbox to
  publish to, and a policy where marketing can't search the internal
  handbook or publish and support publishes after a person's review. Its
  README walks through both hosts, counting reads and publications, and
  swapping the handbook for a search service.
- `nodrail connector http-search` and `nodrail connector files-search`:
  two MCP search connectors with one contract (`search` over a
  collection, passages with their source), so a connection swaps one for
  the other in its command line alone. `http-search` posts to a service of
  yours with `SEARCH_TOKEN`; `files-search` searches a folder of documents
  and can count reads with `--receipts <folder>`, never recording the
  query. `nodrail connector outbox` publishes texts as files, one per
  publication: an effect to count.

- Telemetry (preview): with `telemetry` in `nodrail.yaml`, `apply` writes
  `.nodrail/telemetry.json` and both hosts' hooks send each decision to
  that OpenTelemetry receiver. `plan` checks its header secrets and says
  how sending went, or that it is degraded and why.

- Tool connections (preview): `connections` and `agentConnections` in
  `nodrail.yaml` declare MCP servers and who may use them. `apply` sets each
  up natively, in `.mcp.json` (switched on in `enabledMcpjsonServers`) or in
  Codex's `[mcp_servers]`, started by `nodrail connection run`, and the hook
  judges each call as declared, before the server gets it. Secrets are
  `fromEnv` or Keychain references: no file, argument or state holds a
  value, and a connection gets only its own. `plan` names each secret's
  receiver and whether it is set, and starts each connection once to check
  it offers the declared operations.
- `nodrail connection run <file> <name>`, which hosts run to start one.

- `nodrail plan` and `nodrail apply` take the project folder, as in
  `nodrail plan ./project`, and `--runtime claude-code|codex`, which picks
  the host when `nodrail.yaml` lists both with `runtimes: [claude-code, codex]`.
  Without it, or with a host the file doesn't list, nothing is planned.

### Changed

- Each host keeps its own entry in `.nodrail/setup-state.json`, so one folder
  can be set up for Claude Code and Codex. A file both need is owned by both,
  and stays while either uses it. A state written by 0.2.0 is read as the
  one host it names.
- `.nodrail/protected.txt` lists every host's folders, whichever host is set
  up, so an agent on one can't write the other's config either.

## 0.2.0

### Added

- `nodrail.yaml` may point at setup resources (preview): agents, a team, your
  own policies and the bindings that give a module's roles to your agents.
  `policy lock` and `export --frozen` read them, folders included; see
  [Give the roles to your agents](docs/playbooks.md#give-the-roles-to-your-agents-preview).
- `nodrail plan` (preview) shows what `nodrail apply` would set up for the
  team on Claude Code: agent files, skills, the effective policy and the
  settings that start the entry agent behind the policy hook. It only reads,
  marks with `!` anything apply would refuse (a file it didn't write, one
  edited since, a link, a missing `claude` or `nodrail`, a stale lock), and
  exits with 1 then. `--json` gives the same for scripts.
- `nodrail apply` (preview) makes that plan, after showing it and asking (or
  `--yes`). It refuses anything marked `!`, re-plans as the project's only
  writer and stops if anything changed since you saw it, and journals every
  change so that a stop partway is finished by the next `nodrail`. It
  changes and removes only the files it wrote and that still hold what it
  wrote, records them in `.nodrail/setup-state.json`, and opens Claude Code
  with `start: true`.
- `nodrail plan` and `apply` set up Codex too (`runtime: codex`): the entry
  agent in `.codex/config.toml`, the other members in `.codex/agents/`, skills
  in `.agents/skills/` and the hook in `.codex/hooks.json`, which denies when
  `nodrail` can't run. Codex runs a project's hooks only once the person
  trusts the folder and the hook; nodrail asks Codex, read-only, whether it
  does, says which step is missing, and `apply` exits with 1 until then.
- `apply` writes `.nodrail/protected.txt`, every file the setup is made from,
  and both hooks pass it with `--protect-list`, so no agent can edit the
  resources, policies, instructions or skills and apply them. On Codex the
  hook's command changed: trust it again in `/hooks` after `apply`.
- `apply` never takes a file that merely matches what it would write: only
  files it created or updated are its own, so it never removes yours.
- `.claude/settings.json` behind a link, or with `disableAllHooks` on, is a
  conflict. The Codex hook runs with `--host codex`. The write lock is
  claimed whole, so two nodrail processes can't both hold it.
- `@nodrail/read-only` 1.0.1 is the updated read-only pack.
- `apply` says what an open session picks up: a new session for changed
  agent files, skills or settings; the policy from the next tool call.
- `@nodrail/open-reviewed-pr` and `@nodrail/merge-reviewed-pr` 1.0.1 declare
  the `dev` role their gates already use, so a binding names every role it
  must map. A project locked at 1.0.0 stays there until it adds 1.0.1.

### Changed

- `nodrail policy` is `@nodrail/policy-engine` 0.4.0's. Its hook judges each
  call as the agent the host says made it, not always as `--agent`; reads
  Codex's agent calls; judges shell reads such as `cat` and `rg` as the file
  reads they are; and adds `--protect-list` and `--host codex`. See the
  engine's changelog.

## 0.1.0

First release: your Nodrail workspace from the terminal, with a personal API
token (`ndp_…`).

- `nodrail login`, `logout` and `whoami`. The token is saved in
  `~/.nodrail/cli.json`, readable only by you; `NODRAIL_TOKEN` always wins.
- `nodrail approvals` (with `--watch`), `approve <id>` and `reject <id>`, which
  show exactly what is being decided and ask before deciding unless `--yes`.
- `nodrail activity`, `runs`, `run <id>` and `insights`, with the filters of
  the Activity page.
- `nodrail rules pull` and `rules push`, which previews, shows the diff and
  publishes exactly what was previewed.
- `nodrail policy`: the policy engine's offline commands (`init`, `validate`,
  `compile`, `eval`, `test`, `check`, `exec`, `hook`, `runs`), the same as
  `nodrail-policy`, with no account.
- `nodrail add`, `nodrail policy lock` and `nodrail policy export --frozen`:
  a repository's policy as `nodrail.yaml` and `nodrail.lock.yaml`, offline.
  Lock shows the permission changes since the last committed lock; frozen
  export prints one APF file only when every file, version and value matches
  the lock. Writes are staged in your home and can't be left half done.
- A catalog shipped in the package: `@nodrail/read-only`,
  `@nodrail/open-reviewed-pr` (also `@nodrail/pr_policy.yaml`),
  `@nodrail/merge-reviewed-pr`, `@nodrail/triage-issues` and
  `@nodrail/dependency-updates`.
- `--json` on every command, `--environment`, and `NODRAIL_URL` or `--url` for
  self-hosting.
- `@nodrail/cli/api`: the typed API client the command uses.
