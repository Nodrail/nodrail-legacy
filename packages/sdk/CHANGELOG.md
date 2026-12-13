# Changelog

## 0.18.0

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
- 99e0d8b: The setup guard refuses a shell command that names `~/.nodrail` through a variable or a joined path, such as `$HOME/.nodrail/…`, `"$(echo ~)/.nodrail/…"` or a script's `HOME + '/.nodrail/…'`. It refused only the forms with `~` or the whole path. It can't tell a path from a mention, so it now also refuses a command that only says `/.nodrail`, such as in a commit message or a search: reword it, or run it yourself. The folder holds run limit leases, staged writes and, now, the settings files `destroy` puts back.
- f12377f: Clarify package roles, host coverage and the installation paths for repository setup and SDK integrations.
- 90b3700: A call or step with text the control plane can't store is recorded instead of holding the report queue: a NUL is sent as its visible symbol (U+2400), and half of a character pair as the replacement character (U+FFFD). The connect docs say what is replaced, and that a server fault holds the queue in order.
- 61f12ff: A tool call under a run limit costs less. The hook asks git once for the repository's folders and its HEAD commit, not once per use (a call under a limit `across: machine` started 11 git processes, now 1), and keeps the root commit that names the repository in `.git/nodrail/root`, found again only when HEAD moves: finding it walks the whole history, 0.2 s in a repository of 100,000 commits.
- 9dec676: A file that can't be read isn't taken for an empty one. On Windows, a file another program has open can refuse a read for a moment: Nodrail now tries again instead of writing the file anew without what it held. If run limit leases from an older Nodrail can't be read, the refusal says which file to delete.
- 8369ff3: On Windows, hooks running side by side no longer fail when one replaces a file another has open. The run limit store, the saved policy and its last check, saved evidence, stored credentials, the setup record and the telemetry status are tried again for a moment. A run limit store that can't be written still refuses the call, and no slot is lost or freed.
- 94538b8: On Windows, a call is much less likely to be refused when several other hooks read the run limit store at the same time. The tries to replace a file another hook has open could all fall on the moment the others read it, as pauses on Windows end on the same clock tick. They now also run between ticks. A slot whose release finds the store open in another program is tried again, in the same 600 ms in all, so it is much less likely to stay taken until it expires. A store that can't be written still refuses the call.

## 0.17.0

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

## 0.16.1

### Patch Changes

- 91f1fe8: Docs by object: a reference page for every object a project can declare (fields, examples checked against the schema, enforcement, commands), "How Nodrail works" on the components and what runs where, an "Authoring with an AI" guide, and package descriptions that name the CLI, engine, hook and server.

## 0.16.0

### Minor Changes

- a0f8ec7: Fixes from an end-to-end run of the jobs docs.

  - **A chained command that names a job's listed Skill** is still refused, and the refusal now names that file and the lone command to run instead: `run \`git add .claude/skills/x/SKILL.md\` as a call of its own, not chained and not after cd` (`loneLiftedCommand`, which returns `{ command, file }`). It does so only when that command, run alone from the session's folder, is one the lift takes; otherwise the refusal is the usual one. The learnings curator's instructions in `docs/learnings.md` say to run each command on its own.
  - **`nodrail plan` and `apply`** say when a file that already matches wasn't written by nodrail (`already there, not written by nodrail: destroy leaves it`), so a later `destroy` leaving it is no surprise. Nodrail still never takes ownership of a file it didn't write, including one an earlier `destroy` left as yours.
  - **Schema errors name the rule and the fix:** "at most 20 items: list fewer" instead of "Too big: expected array to have <=20 items", `use one of "local", "cloud"` (`use "revision"` for a single value), a record key that isn't a valid name, the nearest branch of a union, and `unknown key "x": remove it, or check the spelling against the docs`, in `nodrail.yaml`, rules files and contracts alike. A webhook notification's `fields` with a key that isn't shared gives one error instead of two.
  - **`@nodrail/sdk/budgets`:** where a numeric budget stands (`covers`, `explainLimit`, `limitState`, `dayWindow`, `isTimeZone`, `localDate`), with no file, git or process code, for a server to import instead of `@nodrail/sdk/ledger`. A new public subpath, hence the SDK's minor version.
  - **Docs:** `jobs.md` headings for the two runners are "On GitHub Actions" and "On your own launcher", so links to them work on GitHub and on the site; `--dry-run` reads the control plane for Cloud inputs; job lines in a `decide: cloud` plan are under `--details`; which Claude Code version a workflow installs and which one the permission notes were checked with. `webhooks.md` documents the test route (`POST /api/v1/webhooks/{id}/test` with a `{}` body), what `WEBHOOKS_ALLOW_LOCALHOST` allows, and that retries wait for the scheduler. `learnings.md` says `first_pass` needs a gate on qa.

### Patch Changes

- a0f8ec7: **Security: the setup guard follows cd in a chain.** From a subfolder, `cd .. && rm nodrail.yaml`, `cd .. && rm agents/skills/qa/SKILL.md`, `git -C .. rm nodrail.yaml`, `git --work-tree=.. checkout -- nodrail.yaml` and `env -C .. rm nodrail.yaml` passed the setup guard, which read every word from the session's folder. The guard (and the guard on a connection's data) now reads each word from every folder the line can be in. It finds moves in each simple command as the shell splits it, redirections aside, by the command's name however it is quoted or wrapped (`c\d`, `"c"d`, `$'cd'`, `command cd`), and in lines a shell on the line runs (`bash -c`, `eval`, `| sh`, heredocs): `cd`, `pushd`, and folder options, attached or not (`-C`, `-C..`, `-chdir`, `--chdir`, `--directory`, `--dir`, `--cwd`, `--prefix`, `--git-dir`, `--work-tree`, `sudo -D`), each from every folder before it, in loops and functions as often as they could run, at most 32. `cd "$(git rev-parse --show-toplevel)"`, `$PWD`, `$HOME`, `~` and a bare `cd` resolve to their folders unless the line sets `HOME` or `PWD`. After a move whose folder can't be known (a variable or `$(…)`, `-`, `~user`, two folders, `popd`, an expanded command name, a link made on the line, zsh's AUTO_CD, or `cd name` with CDPATH set on the line, in zsh's `cdpath` or around the hook), the line is denied only when a word could reach the setup from any folder: `.` or `..`, an expansion or wildcard, a path segment a protected path has, or an absolute path onto a protected place; the folder word and the line's assignments are checked for what they name. On Windows, moves are read as Git Bash reads them: `C:/x`, a quoted `'C:\x'` and `/c/x` are drive paths, and another path from `/` is a folder Git's mounts decide. The hook names the word. `cd "$(git rev-parse --show-toplevel)" && pnpm test` and `git -C "$D" status` still run. Update the hook on every machine that relies on the setup guard.

## 0.15.0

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

## 0.14.0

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

- cb9d15b: Fixes from a self-hosted end-to-end run:

  - A key pinned from the environment that changes within the run is now recorded as ignored (`run.key` with `ignored: true`, shown by `nodrail-policy runs show`) and the hook warns once, as documented. The hook reads the environment sources from the pin's rank on as well; the branch is still not read again, so switching branch stays quiet.
  - A run limit that counts dispatches only warns on a host that can't count them (Codex reports no dispatch's end), whatever its `mode`. The same policy keeps denying on Claude Code, where a background Agent call, or any dispatch other than `Agent` or `Task`, is still refused.
  - A connected hook whose Team has no `entry` asks the control plane as the session agent, as the local hook names it, so the Team's rules for the session apply there too.
  - Redaction no longer hides the word after any "basic": a value after the `Basic` scheme, in any case, is hidden when it is base64 of text holding a colon, as `user:password` is. An `Authorization:` header still hides any scheme's value.
  - `@nodrail/sdk/protocol` exports `REDACTED_RESOURCE`, the resource id a call is described with when its arguments aren't sent, and `@nodrail/sdk/shapes` exports `sharedText` and `textBudget`, the redaction and caps `cloudValue` applies to shared text.
  - The session agent of a Team without `entry` (`SESSION_AGENT`) is `MAIN_AGENT`, the name runs give calls outside any step.

- 8a0e868: `nodrail.yaml` takes `links: replace | write-through`, read into the setup as `links` (default `replace`). A Markdown agent file whose frontmatter can't be read and has no `name` or `description` line is now read as not an agent, like a note, instead of as a broken agent file.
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
- ee32e3b: Every field of a contract says whether it leaves the machine: `share: cloud` or `share: local`, on the field, on the object holding it, or on its shape as a default for every field that says none. When nothing says, free text (a string or list of strings) stays local and every other value goes, as before, so no digest changes. There is no project-wide switch: the contract is the opt-in, field by field. Every shared string is redacted with the decision redactor and capped at 500 characters a field and 2 KB a value; a classified value never leaves. The hook applies this before sending, and the control plane again before keeping anything.

  The connected hook and the `@nodrail/sdk/hooks` Cloud hook now send each finished step as they read the receipt, never the block as written: a fixed receipt's verdict, findings and usage, a declared receipt's state, issues and what its contract shares (the Cloud hook reads it with the contract in `.nodrail/contracts.json`, else with the one it asks the control plane for and keeps a copy of, so `nodrail apply` is recommended but not required; when the control plane says its contract is out of date, it asks for the current one and sends the receipt again instead of refusing the agent's hand-back; when it can't get one, only verdict, findings and usage go and the person is told on screen). A fixed receipt keeps its verdict even when the hook's receipt checker can't load. `@nodrail/sdk/contracts` adds `cloudValue`, `isShared`, `checkedReceipt` and `readCheckedReceipt`.

  Compatibility: an older SDK refuses a compiled document whose contract says `share`. Declared receipts need a control plane from this release (see `apps/web/COMPATIBILITY.md`).

  The hook asks for a contract with `GET /api/v1/runtime/receipt-contract`, under the scopes that record a step (`decisions:write` or `actions:submit`), not `policy:read`, which a Cloud hook's credential may lack: it answers only what a hook reads a receipt with (name, format, header, digest, shape), never the rest of the policy. An enrolled installation's policy is pinned by digest, so there it answers `NOT_FOUND`, and its hook reads `.nodrail/contracts.json`. The hook keeps its copies apart per Cloud and credential (`receipt-contracts/<hash>/<agent>.json`), drops a copy once Cloud says the agent has no contract, and reads that receipt again as a fixed one.

- 89e241c: The forms released with `@nodrail/sdk` 0.12.0 now run on the general engine, as shortcuts for it, and decide exactly as before:

  - **Gates.** A requirement is evaluated as `where` conditions on the step's record, the same record `nodrail runs query` and `query_steps` read, on the machine and in Cloud. `verdict:` is the shortcut for the condition on the verdict role's word; a declared receipt's `where` paths are read under `value`. `requirementWhere` from `@nodrail/sdk` gives a requirement's conditions.
  - **Requirements with only `where` (engine level 7).** `verdict:` is now optional. With a declared receipt, a requirement can decide on `where` alone, as in `{ agent: builder, where: { status: done } }`, and it still needs the agent's latest valid receipt under the pinned contract, as current as any other. A receipt shape no longer needs a verdict role (it may have at most one). Both need `required_engine_version: 7` in their file, so an engine at 6 or lower refuses the file ("This file needs engine version 7; this is 6.") instead of waiting for a verdict that never comes; `ENGINE_VERSION` is now 7. A requirement without `verdict` compiles to `verdicts: []` with its agent's contract; one with `verdict` compiles to the same bytes as before. `renderPolicies` writes level 7 only for a document that uses it, and `usesGeneralForm` from `@nodrail/sdk/yaml` tells. Reasons and descriptions of such a requirement name its conditions and never a verdict: "a valid builder receipt where status is done". `describeWhere` from `@nodrail/sdk` gives a `where` in those words.
  - **Roles.** `verdict`, `findings`, `usage` and `kind` are found through one lookup, `roleProperty` from `@nodrail/sdk/contracts`, and a value's role is read with `roleValue`, which uses it, on the machine and in Cloud.
  - **Permission changes (released output changed).** `permissionChanges` and `renderPermissionChanges` name a requirement's `where`: "requires reviewer: ship where blocker is 0", and "builder: a valid receipt where status is done" for one without verdicts. A changed `where` is now `needs_review` with a warning; 0.12.0 named neither and could call it `narrower`.
  - **The receipt with no contract.** It is read with the default shape, shipped as data: `DEFAULT_RECEIPT` from `@nodrail/sdk/receipts` declares `verdict`, `findings`, `tokens` and `usd` and their roles. `parseReceipt` and the Cloud hook's fallback reader both read it. The same block gives the same reading, and nothing new leaves the machine. `fixedReading` reads a message with it and gives an empty reading when there is no receipt.
  - **Budgets.** `tokens` and `usd` on an agent-reported budget sum `usage.tokens` and `usage.usd` on the steps' records, the paths the step query sums. Cloud reads a numeric budget's `sum` path with the SDK's path reader.

  A conformance test pins this. Every rule file, contracts fixture and `nodrail.yaml` in the docs, catalog, examples and fixtures, and those 0.12.0 shipped, must compile to the same documents and digests, and decide the same on sample steps, receipts and runs.

  Nothing is removed or renamed, so nothing needs migrating. Files that compiled before compile to the same documents; only a receipt without a verdict role, or a requirement without `verdict`, both refused before, now compile.

### Patch Changes

- a3ecbec: The package descriptions, keywords, READMEs and docs now start from what a team declares in `nodrail.yaml`: its own receipt shapes, keys, limits, gates, checks and saved queries, which Nodrail plans, applies and enforces. A new [recipes page](https://github.com/Nodrail/nodrail/blob/main/packages/cli/docs/recipes.md) shows common needs as configuration (runs grouped by a ticket, one session per ticket, a scorecard as a saved query, opt-in sharing of reasons and lessons, gates backed by evidence or by your own receipt fields, one dispatch per brief field, receipts from Codex subagents, and agents imported through links), and the tests lock and plan every example on it. No behaviour changes.
- 9a05c12: `gate_fail_rate` counts the same calls from the local ledger and from the control plane: a call the hook refused before recording it (a paused agent, a stopped run, a full run limit, a held path lock, a used-up or unknown telemetry budget, an unnamed run, an unreachable control plane) is in no run's ledger, so neither counts it. A connected hook now marks such a call `recorded: false` when it reports it, only to a control plane that lists the `decision.recorded` feature (an older one gets the decision without it); the control plane reads that mark, or, from an older hook, the kind of refusal it names.
- e190126: On Windows, a local lock (enrollment, project writes, the secret store) no longer crashes with `EPERM`, `EACCES` or `EBUSY` when another nodrail is releasing or reclaiming it at the same moment. Windows keeps a file or folder that another process is deleting in place until its last handle closes. A lock that runs into one now waits for it, then reports that another nodrail is busy if it is still there. It never removes anything it couldn't read. One acquire, commit or release waits at most 1.5 seconds in all across the lock, its guard and their entries, and a lease heartbeat waits at most 50 ms. A process lock that can't be released in that time emits a warning that other nodrail processes will find it busy until this one exits. On other systems these errors, including `EBUSY` on a claim, are still reported as they are.

## 0.13.1

### Patch Changes

- 5dc366b: `simulate` checks a policy's rules once per call instead of twice. The document's own version already checked them, so the call costs about a third less.

## 0.13.0

### Minor Changes

- 8b9cba4: An Agent can be read `from` a host agent file in the project: `from: { path, format }`, with `claude-agent/v1`, `codex-agent/v1` and `copilot-agent/v1`. The file is resolved into the canonical Agent before anything else reads it. Fields set in nodrail.yaml win, and plan names what they replace. The flow is one way: the file is never a place nodrail writes or a file apply recorded, and it is followed through links only inside the project. plan shows each resolved Agent with the file's sha256, and the file is in the lock and the workspace revision. A field the file has that an Agent can't carry is a note, or a problem with `plan --strict` and `apply --strict`.

  `nodrail import` now references in-project agent files and skill folders where they are instead of copying them; `--copy` keeps copying. A `.claude/agents` file that is a link is taken over as a link: apply replaces the link itself, never writing through it, and destroy puts it back. `nodrail eject <agent>|--all` writes such an Agent out in full.

- c544a69: A Team of more than 12 members now compiles. Its start rules were one per pair of members and host, so a policy's 500 rules held 12 members at most. Above 12, each member gets one rule per effect and host, naming up to 50 members in each, and the rule count grows with the members. Every start decides as before. Teams of up to 12 members are written exactly as before, so existing locks don't change.

## 0.12.0

### Minor Changes

- 3867375: An Agent resource takes the host-native limits `tools`, `disallowedTools` and `effort` (`low`, `medium`, `high`, `xhigh` or `max`), and `SetupAgent` carries them. A Team's `entry` is optional (`SetupTeam.entry` is `null` without one): the session is then the person's own, which the hook calls `main`. That session may start any member, members still start only whom they hand off to, and a member can't be named `main`. `AGENT_EFFORTS` and `SESSION_AGENT` are exported from `@nodrail/sdk/yaml`. Manifests written before still read the same.

## 0.11.0

### Minor Changes

- df737f1: Native agent telemetry becomes measured cost. `nodrail apply` turns on Claude Code's own usage metrics and events for a connected project, or one that reports to a Nodrail, with a new `nodrail otel-headers` command as its `otelHeadersHelper`, so no credential is written to a file; prompt and tool content logging stays off, `plan` shows the change and `destroy` removes it. `telemetry.agent_usage: false` in nodrail.yaml turns it off, and `telemetry` no longer needs `traces`. The SDK adds `decodeMetrics()` and `decodeLogs()` for OTLP metric and log exports and `sessionRef()`; the connected hook's access check names its run and hashed session, and local run events carry `nodrail.session`, so a session's usage joins its run.
- 4417eeb: Telemetry budgets: a `budget` with `spend: { source: telemetry }` (US cents) or `tokens: { source: telemetry, types, model }` limits what the agents' own usage telemetry measured, per run or per day, for a run, the environment or a person (`across: person`), at engine level 6 (document version 5). A connected hook asks the control plane where they stand on SessionStart (which `nodrail apply` now hooks in Claude Code when the policy has telemetry budgets), SubagentStart and before each call, by the run key's hash, reusing an answer for 10 s per run in memory, and denies further work once one is used up; a `models` lever denies starting subagents on a matching declared model past a share of the budget. Claude Code's model aliases (`opus`, `sonnet`, `haiku`, `opusplan`) match the lever of their family, and a subagent's model is read from the project's `.claude/agents`, else `~/.claude/agents`. Without a control plane the hook denies the calls they cover and `nodrail plan` fails their activation; `nodrail budgets status` and `nodrail contracts explain` list them. Agent-reported `usd` stays refused. Budget run events now report their budget, amount, unit, state and measured path, with the call's budget key hashed.
- 552b25c: Loop guards and a kill switch for runs (engine level 6). A `guard` entry denies a call repeated with the same input (`repeats`) or a call that keeps failing (`failures`), naming the repeat, and `then: stop_run` stops the run too; watch mode reports `would_deny`. A stopped run denies every call until a person resumes it: `nodrail stop [run] --reason <text>` and `nodrail resume [run]` for local runs, the console for connected ones, which the hook asks on each access check. The run ledger records each action's `input_sha256` and each call's `action.result`. A file with guards compiles to document version 5; files without them compile as before, and a lock asks for engine level 6 only when its policy uses level 6 syntax.

  `nodrail apply` installs the outcome hooks (PostToolUse, PostToolUseFailure) for a policy with a `failures` guard even without budgets, so its breaker can trip. On Codex, whose PostToolUse doesn't say whether a call failed, no `action.result` is recorded, so a `failures` guard neither trips nor closes there. A guard with `then: stop_run` tells the agent the run is stopped instead of asking it to retry. Connected, a guard's stop holds on the machine until the control plane confirms it, then is handed over (`run.resumed` with `by: control_plane`); if the control plane refuses it for good (a 4xx other than 408 or 429, such as a server without the route yet), the hook says so and `nodrail resume` lifts it in the connected folder. A call whose run key can't be computed is blocked instead of being checked without its run. `nodrail stop <run>` and `nodrail resume <run>` refuse a run the ledger doesn't have, so a typo never reports a stop.

- 727fbbe: Coordinate parallel agents (engine level 6): `run_limit` (`max_active_runs` per project or environment) and `path_lock` (`exclusive_paths` globs one active run may change) compile to a version 5 document. A connected hook sends each session's heartbeat with its run and session digest, denies a call when a run limit is full (or when the call's run can't be told), reports the sha256 digests of the repository paths a file change the rules allow touches, with its repository's digest, and denies a change to a path another active run holds in that repository. A call the rules, gates or budgets deny takes no lock. Without a control plane the hook denies what they cover and `nodrail plan` refuses them. `nodrail apply` adds the policy hook on SessionStart, UserPromptSubmit, Notification, Stop and SessionEnd for connected projects (heartbeats that are never refused, so a session waiting on its person stays active and reads idle once it has gone without a tool call past its environment's threshold), and a lock asks for engine level 6 only when its policy uses level 6 syntax.

### Patch Changes

- e51c3c7: Fixes from live agent sessions. Loop guards compare the call as described (tool, operation, resource and parameters) instead of the host's raw input, so a repeated `git status` is caught even when Claude Code words each Bash call's `description` (or `timeout`) differently. A stopped run's denial now carries the control plane's admission, so it is recorded in its run instead of as a late, unverified report, and every denial the hook decides that isn't a plain rule's says what denied it (a stopped run and who stopped it, a run limit with its counts, a path lock, a telemetry budget, a gate, a budget, a loop guard, or no rule), by kind and id only, even without call arguments. A change's touches and the path locks it took are given back when the change never runs: the host reports it failed, the hook denies it, or the turn ends without an outcome (Claude Code's own permissions refused it).
- eee4ea3: The READMEs and guides cover governance and observability together: the SDK's README, rules, runs, library and security model pages describe loop guards, stopped runs, run limits and path locks, telemetry budgets (now in the rules reference too), the OTLP decoders and what each of them sends; the CLI's README adds cost, loops and parallel agents, the new MCP reads and a guide index, and its CLI reference and playbooks name `stop`, `resume`, `outcome submit`, `otel-headers` and `mcp`, and the run event attributes and usage telemetry `apply` turns on.
- 4417eeb: On Windows, storing a credential no longer fails when PowerShell is slow to start: writing a DPAPI-protected secret now waits up to 30 seconds. Reading one, which happens inside the hook, keeps its 10-second limit so the hook still answers in time. A timeout now says it was too slow instead of blaming the account.

## 0.10.1

### Patch Changes

- 323875e: Describe Nodrail as the open control plane for AI coding agents in the package description and README: the CLI declares and applies the whole agent setup, and the SDK builds on it from your own code.

## 0.10.0

### Minor Changes

- 43e93ee: `@nodrail/sdk` replaces `@nodrail/policy-engine` and `@nodrail/client`: one package with the same exports, subpaths and commands. Replace both imports with `@nodrail/sdk`.

`@nodrail/sdk` continues `@nodrail/policy-engine` and `@nodrail/client`, which it
replaces. Their changelogs up to 0.9.2 follow, and new versions go above.

## Before @nodrail/sdk: @nodrail/policy-engine

### @nodrail/policy-engine 0.9.2

#### Patch Changes

- d963ec8: Security hardening from the first CodeQL review of the public monorepo: local secret and evidence files are read through a checked file descriptor (no symlink or swap between check and read), receipt and Markdown parsing no longer use backtracking-prone patterns, and telemetry writes its status atomically and refuses redirects. First release built from Nodrail/nodrail.
- 4384aaa: Point package metadata and documentation to the unified Nodrail repository.

### @nodrail/policy-engine 0.9.1

- Exercise Windows DPAPI, POSIX permissions, Keychain and stale lock recovery on every test host.

- Read machine credentials through the shared secret store with per-user Windows DPAPI and private POSIX permissions.

- Attach the server's per-call admission evidence to connected hook decision reports.

- Report project check tokens and redacted pause denials from connected hooks. Paused calls leave the local run and session pin unchanged.

- Show the control plane’s named pause reason in connected hooks. Preserve catalog provenance when rendering effective policy.

- Support removing an origin-bound machine credential during destroy. Show a pause message that covers both machine and caller access.

- Keep UUID machine IDs intact in hooks and derive a matching enrollment and telemetry identity from legacy hex files.

### @nodrail/policy-engine 0.9.0

One login, then `apply`: connected projects enroll each machine with its own
origin-bound credential, detect the calling agent per session, and report to
Inventory without extra tokens.

- Use one validated control-plane origin for enrollment and hooks, and report when a different project takes over the live policy.

- Added an origin-scoped machine credential store and allowed local mode without control-plane coordinates.

- Connected hooks use the configured entry agent when caller metadata is absent, validate project and revision admission, and surface environment takeovers.

- Connected hooks use origin-bound enrollment, check pause on every covered call, and keep deciding with a verified lock during rollout. Decision reports omit arguments by default and distinguish would-deny verdicts.
- Record the connected hook's latest policy check locally for nodrail status, including when it used cache or could not obtain policy.

### @nodrail/policy-engine 0.8.0

The connected hook: a host decides with the control plane's published
policy, shared budgets and evidence, and reports what it decided. 0.7.0 was
never published to npm; 0.8.0 includes its changes.

- Recognize Windows drive and UNC paths in file-contract checks, including
  resolved project aliases, while preserving symlink protections.
- Defer reading the Git revision for remote evidence until a gate needs it.
- Match shell globs against connection data paths, including brace
  alternatives and recursive segments.
- Measure command performance regressions in CPU time so runner contention
  does not cause spurious failures.
- Add `hook --connect` with conditional policy fetches, SHA-256 verification,
  matching-cache fallback, runtime evidence reads and watch mode.
- Queue host decisions, step receipts and outcomes for the existing runtime API.
- Remove the legacy `connectedGuard` entry point.
- The connected hook reserves shared budget capacity on the control plane before
  taking the run lock. A failed or expired lease denies the call with the reason.
  Outcomes settle leases through the background report sender.
- Decision reports and heartbeats send the policy digest used by the host. The
  hook warns when the cached file differs from `nodrail.lock.yaml`.

### @nodrail/policy-engine 0.7.0

Nodrail is the open control plane for AI agent development. A rule
only allows or denies: approvals are gone. The format has no other
name than Nodrail: `apiVersion: nodrail.com/v1alpha1`.

#### Added

- `connectedGuard` in `@nodrail/policy-engine/command-line`: the local
  hook's guards alone (protect list, setup, run ledger and git's folders,
  connections' data), for a hook that asks Nodrail for everything else.
- `connect:` in nodrail.yaml: the Nodrail, Cloud or self-hosted, a
  project is connected to (`url`, `workspace`, `environment`), who decides
  (`decide: cloud | local`, required), `enforce: on | watch` and the agent
  `credential` by reference. Read into the setup as `connect`; a project
  without it is unchanged.
- `hook --report <file>`: records each call the hook decides, and
  each outcome it sees (PostToolUse, PostToolUseFailure), in Nodrail's runs
  and Activity through `POST /api/v1/runtime/decisions`, with the
  credential the file names (`{ url, credential }`, as
  `.nodrail/connect.json` has them). Nodrail never decides them again. The
  hook only appends to a bounded queue in `~/.nodrail/decisions` and wakes
  a detached sender (`decisions-send`), as `--telemetry` does, so its
  answer never waits on the network and is the same with or without it.
  Keys are per call (host, session and tool call id), so a retry is the
  same row. Each decision carries the policy file's SHA-256. Exported for
  `nodrail` as `decisionSink` and `sendDecisionQueue` from
  `@nodrail/policy-engine/command-line`.

#### Changed

- Gates and budgets only deny while unmet. `otherwise` is optional
  and defaults to `deny`; the denial says what is missing (the receipt,
  evidence or budget), so the agent gets it done and tries again. Nothing
  waits for a person.
- The `repo-work` starter pack blocks damage instead of asking about it:
  `git push origin <branch>` is allowed for feature branches; pushes that
  name `main` or `master`, name no branch, or force (`--force`, `-f`,
  `--force-with-lease` written first) are denied; writes and edits to build
  scripts (`package.json`, makefiles…) and to `.github` are denied.
- A call no rule covers is denied with how to fix it: add a rule that
  allows it. `hook --unmatched` is `deny` (the default) or `allow`, which
  leaves the call to the host's own permissions.

#### Removed

- `require_approval`: a rule only allows or denies. A rule file with
  `effect: require_approval` fails to compile and says to use `deny`, with
  a gate, budget or evidence requirement to say when the call is allowed.
  The evaluator's outcome is `allow`, `deny` or `none`, and cases files
  expect one of those.
- `otherwise: require_approval` on gates and budgets; a file that has it
  fails to compile and says to write `otherwise: deny` or leave it out.
- `hook --unmatched ask`, and the local hook asking the person at the
  keyboard (`askPerson`, the `canAsk` option): the hook stops with exit
  code 2 and says what to use instead.
- Approval forms and their routes (contract surfaces S08 and C04):
  `approvals:` in `nodrail.yaml`, `approval:` on a rule or gate, the
  `approval` notification source, the `approver` server role in
  notifications, and `approvalBinding`/`approvalStillBinds`. A file that
  still has them fails to compile and says they were removed.

### @nodrail/policy-engine 0.6.0

#### Added

- Engine level 4: receipts read against their declared contract, and gates
  on them. A rule file that asks for level 4 can hold one `contracts` entry
  (`shapes`, `receipts`, `agents`) and gate requirements with `where`,
  `authority` and `subject: revision`; it compiles to a version 3 policy
  document. Engines up to level 3 refuse such a file. A receipt is valid,
  invalid or missing, and only a valid one gives a step its verdict; the
  explicit header bridge reads `RECEIPT <agent>` blocks such as a team's existing reviewer receipts.
  Receipts are captured on the stop event and on Claude Code's
  `SubagentHandback`, where an invalid receipt is denied so the subagent
  resends, and on Copilot's `subagentStop`; a step finishes once. Rule
  files without contracts behave exactly as before. See "How a receipt is
  read" in `docs/contracts.md`.
- `@nodrail/policy-engine/contracts` (also `/shapes`): the contracts
  compiler, digests, projections and `readContractReceipt`, for the CLI and
  Cloud. `@nodrail/policy-engine/contract-values`: the strict validator and
  `where` matcher with no dependencies, for browsers.
- `receiptText` and `HANDBACK_TOOL` in `@nodrail/policy-engine/hook-runs`,
  for hooks that send a receipt on.
- `@nodrail/policy-engine/files`: the file-content contracts parser and
  write reconstruction (preview). `@nodrail/policy-engine/revision`:
  `workRevision`, and `cleanRevision(commit)`, the revision a clean checkout
  of that commit reads, so CI evidence for a commit ties to the local work.

- Engine level 5 and policy document version 4.
  - **Evidence requirements on gates.** `{ evidence, authority, subject: revision, where }`, with `evidence` contracts in the rule file's `contracts` entry. A `where` on a secret path is refused. Local runtime-observed events are read from the ledger folder; externally verified ones are asked of Cloud with `hook --evidence <file>` (token in `NODRAIL_TOKEN`). Old subjects never satisfy new work. Explanations follow a fixed order.
  - **Numeric budgets.** `count: { tool, operation }`; `sum` of an `input.` (reserved) or `result.` (measured) integer path with its `unit`; `tokens` with `source: measured`; `per: step | run | day` with an IANA `timezone` for a day; `across: run | environment`. Labels are derived from the source: enforced allowance, measured usage, agent-reported usage.
  - **Reserve and settle in the local hook.** Reservations are made under the run lock and keyed `host:tool_use_id`, and a repeated PreToolUse is idempotent. PostToolUse consumes a reservation. Only a mediated `failed`/`not-called` releases one; anything else is unknown and still counted. Measured usage with no reading is unknown and holds.
  - Engines up to level 4 refuse level 5 files, and readers of version 3 refuse version 4. Files that use no level 5 feature compile exactly as before.
  - `@nodrail/policy-engine/ledger`: the run ledger (`record`, `withRunLock`), budget settlement for connectors (`settleMediatedCall`) and local evidence.
- `connection.call` events may carry `input_sha256`.
- `walk` is exported from `/contracts`.

#### Changed

- Gates now use only each agent's latest finished step, per revision with
  `subject: revision`. This changes existing gates too, including
  level-3 gates without contracts: a QA `pass` followed by a QA `fail` now
  closes a gate that 0.5.2 left open, and a later invalid receipt closes a
  gate an earlier valid one opened.
- A chain that makes a link (`ln`, `link`, `cp -s`) and runs anything after
  it is judged whole, as `command.compound`.

#### Fixed

- Agents could forge local evidence: the run ledger (`.git/nodrail`, or
  `NODRAIL_LEDGER`) wasn't protected, so a rule allowing `Write` let an
  agent append a `passed` event and open a gate. With a protect list, the
  hook now always denies file tools that change the ledger and shell
  commands that name it.
- All of `.git` is protected the same way, and a shell word counts
  as the shell joins it (`".git/nod""rail/…"`) and when a wildcard could
  reach `.git`, the ledger or a setup dot folder (`.gi?/…`, `sub/alt*`).
  Wildcards that can't reach them (`cp src/*.ts dist/`) are left to the
  rules. `shellWords` reads a line's words as the shell hands them over.
- With a protect list, the hook also denies a link pointing at, inside or
  above `.git`, the ledger or a setup dot folder, a recursive copy, move
  or sync into one, or into a folder holding one when it would create or
  overwrite it, or after another part of the same line, and an
  extraction into either.
  Shell analysis stays best effort: a control, not a sandbox.
- A gate on a command prefix was named by its internal `<id>-args` twin in
  deny reasons. `declaredGateId` and `declaredGates` give the declared id,
  each gate once.
- One invalid shape no longer brings false errors on every `where` that
  reads it: shape errors are reported alone.
- Four wrappers in a row (`nohup nohup nohup nohup gh …`) are read, as
  documented; a fifth is judged whole. It was three.
- An unknown key in nodrail.yaml is named with its path.
- The work revision was unknown whenever the tree had an untracked file
  (Node refused the string input git's `hash-object` was given), so a
  `subject: revision` requirement stayed unmet there. Untracked files are now
  hashed by content as documented.

- Briefs and tool inputs on declared contracts (engine level 4). A rule file's `contracts` entry takes `agents.<a>.brief` and
  `connections.<c>.operations.<op>.input`; rules and gates take `where` on
  `input.` and `brief.` paths. The hook checks the brief of the agent a
  dispatch starts (a fenced `nodrail-brief` block, or opted-in flat
  `key: value` lines) and a connection operation's arguments (strict:
  unknown arguments refused, 16 KiB) on the exact call, before any rule:
  invalid, missing or unobservable (Codex) is denied with a reason that
  names paths and codes, never values, so the agent never starts and the
  provider is never called. Classified arguments are shown to reviewers as
  `[classified]`. The compiled document (still version 3) carries
  `briefs`, `inputs` and each rule's `where` only when declared, so
  documents without them are unchanged; engines from before refuse them.
  `readBrief`, `briefContracts`, `inputContracts`, `checkContracts` in
  `/contracts`; `checkInput`, `checkValue`, `briefLines`,
  `withoutClassified` in `/contract-values`. New value issue code `size`.
  See "Briefs and tool inputs" in `docs/contracts.md`.
- The run ledger records a connector's mediated call as a
  `connection.call` event (`contractCheck`, `mediatedCall` schemas):
  input and result checks, and the provider execution, kept apart.

- The header bridge reads findings as an object of integer counts
  (`findings: 0 blocker / 1 major / 0 minor / 0 debt`), so a gate can ask
  `where: { findings.blocker: 0 }` of a flat receipt such as a team's existing one
  reviewer's.

#### Fixed

- A header findings line read into a list keeps only the categories
  counted above 0: `0 blocker / 1 major / 0 minor / 0 debt` was four
  findings, now one.
- Rules with gates or budgets but no contracts: a `SubagentHandback`
  finishes its step with the receipt it carries (read by the fixed
  parser), and the stop after it, which carries no message, adds nothing.
  A gate waiting for a subagent in `auto` mode stayed closed.
- The hook keeps run files where the environment it is given says
  (`HOME` outside git), not the process's own. `ledgerDirectory` and
  `nodrailDirectory` are in `@nodrail/policy-engine/hook-runs`.
- Copilot's dispatch in Claude Code's hook format (`Agent` with
  `agent_type`) is read as Copilot's `task`, so the agent started is the
  one named, not `general-purpose`.
- Claude Code's `SubagentHandback` (a subagent in `auto` permission mode
  delivering its report) goes ahead when no rule covers it. It was judged
  like any tool, so rules that block what they don't cover, such as the
  starter packs, stranded every background subagent ending this way. A
  rule on `claude-code subagenthandback` still decides it, and a receipt
  contract still refuses an invalid receipt. `HANDBACK_ACTION` in
  `@nodrail/policy-engine/hook-runs` names it for other evaluators.
- `receiptText` finds a header block under any title the grammar allows,
  `RECEIPT-{agent}` included; it only found titles with a space before the
  agent. `headerNaming(agent)` is the matcher, in `/contracts` and
  `/contract-values`.
- The policy hook never fails open: an error nothing caught, or the hook
  running past 15 s, ends a tool call with exit 2 (blocked); a step event
  ends with 0, so a subagent can still stop.

#### Added (preview, not enforced)

- The declared-contracts grammar, dialect 1: the `shapes` registry and
  where contracts attach (receipts, briefs, tool input and results,
  evidence, memory, files, approval forms, inventory labels) and how gates,
  rules, budgets, routes, views, insights, notifications, tests, locks and
  playbooks refer to them. Its compiler, digests and reporting projection
  are in `src/shapes/`, not yet exported or used by the hook or the CLI;
  published engines and CLIs refuse these declarations rather than ignore
  them. See `docs/contracts.md`.

#### Fixed

- A rule on a command didn't decide it when a wrapper ran it: a deny on
  `gh pr merge` missed `rtk gh pr merge`, and an allow on `rtk` covered
  everything rtk runs. The engine now judges the command that `rtk`,
  `nohup`, `time`, `caffeinate`, `nice` and `timeout` run, in shapes it
  knows; any other shape is judged as a whole. A rule on bare `rtk` no
  longer compiles: name rtk's own commands, such as `rtk gain`. See
  "Wrappers" in `docs/commands-and-tools.md`.

### @nodrail/policy-engine 0.5.2

#### Fixed

- A git that didn't answer within 2 s was read as "not a repository", so
  the run moved to `~/.nodrail` and lost its history: a gate could deny for
  no reason, and runs from different projects could share a ledger. git now
  has 5 s, and a timeout blocks the call with the reason ("git didn't answer
  within 5 s") and leaves a step unrecorded; the ledger never moves.

### @nodrail/policy-engine 0.5.1

#### Fixed

- Telemetry never decides: when the machine id can't be kept in
  `~/.nodrail` (for example, `.nodrail` is a file or isn't writable), the
  hook turned an allowed call into a block (exit 2). Telemetry now turns
  off with a warning and the rules' answer stands.
- A cut or malformed OTLP protobuf answer (`0a 02` with nothing after it)
  read as "all spans kept". Every length is checked against what arrived;
  such an answer leaves the spans unknown, never sent.

### @nodrail/policy-engine 0.5.0

GitHub Copilot CLI as a third host, and the reporting contract v2.

#### Fixed

- An invalid `nodrail.yaml` field is named, with why: "The manifest's
  fields are not valid: plugins.x.from.commit: A full commit id…". Before,
  the message didn't say which field.
- `nodrail-policy hook --connections` reads each connection's `data` and
  denies file tools and shell commands that reach it, whatever the rules
  say: agents reach a connection's data only through its operations.
- Codex couldn't load the project's own skills: it reads a skill through
  its shell, and the setup guard refused any command naming the setup's
  files, reads included. A read in a shape the hook knows exactly changes
  nothing, so the file rules now decide it. `cat`, `head`, `tail`, `nl` and
  `wc` on several files (up to 20) are judged as one read per file, so one
  secret among them still denies the command.
- Claude Code's `Skill` tool is described as `claude-code skill` on a
  `skill` resource named after the skill, and a Team's rules let each member
  load the skills its Agent lists. Before, a skill set up for an agent was
  denied when it loaded it (`no rule covers claude-code skill on Skill`).
  A project with a Team gets one allow per member and skill: run
  `nodrail policy lock` to review and record them.
- A connection with `-` in its name, such as `support-memory`, is read as
  declared on Codex, which calls it `mcp__support_memory__…`: it was denied
  as undeclared. Operations that differ only by `-` and `_` are refused,
  since Codex names them alike.

#### Changed

- A connection's locked files are every project file its command line
  names (`connectionPaths`), the command included, with or without `./` or
  as `--flag=value`; a `./` folder is accepted as data, unlocked. The
  `--protect-list` docs state the shell check's limits: words as written,
  not wildcards, variables or scripts.

#### Added

- GitHub Copilot CLI (preview): `hook --host copilot` reads Copilot's
  `preToolUse` calls (`bash`, `view`, `create`, `edit`, `rg`, `glob`,
  `web_fetch`, `task`, and MCP tools as `<server>-<tool>`) as the Claude
  Code calls they are, so the same rules and modules judge them, and
  answers in Copilot's shape. An `apply_patch` is judged once per file it
  names; a review is a deny. `runtimes: [copilot]` sets the team up in
  `.github/agents`, `.github/skills`, `.github/mcp.json` and
  `.github/hooks`, which are setup places agents can't change. A
  Claude Code hook that Copilot runs is detected and judged correctly.
- Reporting contract v2 (preview): every span carries `nodrail.schema=2`,
  the project's name and, with `id:` in `nodrail.yaml`, its stable
  `nodrail.project.id`. Decisions carry the policy's full SHA-256
  (`policyRevision`, the lock's `effective.sha256`), the machine
  (`machineId`) and the run; a run's steps and actions are sent as
  `nodrail.run.event` spans (`runEventSpan`, run keys hashed with
  `runRef`). `telemetry.traces.bearer` takes a secret by reference and
  sends it as `Authorization: Bearer`.
- The sender reads OTLP partial success (`deliveryOf`) and counts sent,
  refused, unknown and dropped spans apart in its status. A 4xx is final;
  408, 429, 5xx and network errors retry with the same span ids, which a
  receiver dedupes on.
- `decodeSpans` reads an OTLP/HTTP traces export, protobuf or JSON, for
  receivers.
- `id:` in a project manifest (a UUID), read into the setup as `id`.
- `@nodrail/policy-engine/compile`: `compilePolicies` without Node
  built-ins, for browsers.

- `plugins` and `agentPlugins` in a project manifest: plugin folders, their
  MCP servers' operations and who may use them. `connectionCall` reads
  `mcp__plugin_<plugin>_<server>__<tool>` (Claude Code) and, with host
  `codex`, `mcp__<server>__<tool>`; the hook takes `host`. Team rules let
  members given a plugin load its skills (`skill` prefix `<plugin>:`) and
  deny its operations to the rest. A plugin's skill keeps its `:`
  (`vercel:deploy`). `.claude-plugin` is a setup place.
- `tested` in a project manifest (proposed): exact versions for `nodrail`,
  `node`, `claude-code` and `codex`, read into the setup as `tested`.
- Telemetry (preview): `telemetry.traces` in `nodrail.yaml` (an OTLP/HTTP
  endpoint, protobuf or JSON, headers with secrets by reference), and
  `hook --telemetry <file>`, which sends each decision as a
  `nodrail.decision` span: the decision the host was told, the rule match,
  the agent, tool, operation, resource kind, host and policy revision, with
  the host's `session.id` and `gen_ai.tool.call.id`. Never arguments,
  resources, prompts or secrets. Spans wait in a bounded queue and a
  separate process sends them; a receiver that is down never delays a
  decision.

- Tool connections (preview): `nodrail.yaml` may declare `connections`, MCP
  servers by command, arguments, environment (secrets as `fromEnv` or
  `fromKeychain` references) and operations, and `agentConnections`, who
  may use which. A `./` file a connection runs is locked like a resource.
  A started Team's rules deny each member the connections and operations it
  isn't given. Names the engine uses for its own tools (`shell`, `files`…)
  are refused.
- `hook --connections <file>` reads a call to a declared connection as its
  declaration says: `mcp__handbook__search` with `collection: internal` is
  tool `handbook`, operation `search`, resource `collection` `internal`.
  An undeclared operation, or a missing resource argument, is denied.

- `nodrail.yaml` may say `runtimes: [claude-code, codex]` instead of
  `runtime`, for one file both hosts apply. `ProjectSetup.runtimes` lists the
  hosts; `runtime` is the host when there is only one. Both fields, or a host
  listed twice, is a problem.

### @nodrail/policy-engine 0.4.0

#### Added

- Setup resources (preview, `apf.nodrail.com/v1alpha1`): `nodrail.yaml` may
  say `runtime`, `team`, `resources` and `start`, and the resources declare
  `Agent`, `Team`, `Policy` and `PolicyBinding`. `resolveProject` reads them
  into `setup` and locks their files. A `PolicyBinding` renames the roles a
  module or Policy names to the team's agents, in `agent`, gate `requires` and
  `since`, budget `step_agent` and `kind: agent` resources. It refuses a name
  nobody plays, a role the policy doesn't name, two roles for one agent, and an
  agent off the team. A project without resources resolves as before.
- A started Team adds its own rules, last: each member may start only the
  members it hands off to, and no agent may change `.claude`, `.codex`,
  `.agents`, `.nodrail`, `nodrail.yaml` or `nodrail.lock.yaml`. Both are
  denies, on Claude Code and on Codex. Codex's calls on agents already
  started (wait, send input, close…) are allowed. `teamRules` and
  `SETUP_PLACES` are exported.
- The hook reads Codex's own agent calls: starting one
  (`collaborationspawn_agent`, `spawn_agent`) is `tool: codex`,
  `operation: agent` on its `agent_type`, as `claude-code` `agent` is for
  Claude Code; the other collaboration calls are `tool: codex` with their own
  operation, such as `wait_agent`. Before, Codex handoffs read as unknown
  Claude Code tools.
- A started Team's rules also deny agents running `nodrail`,
  `nodrail-policy` and `nodrail-claude-hook`, so none can lock and apply a
  setup it changed.
- `hook --protect-list <file>` protects the files a list names, as it
  protects its rule files: any file tool that would change one is denied,
  and a list that can't be read blocks.
- With `--protect-list`, the hook also denies shell commands naming a setup
  file, the list, `~/.nodrail`, or Nodrail itself by any path, whatever the
  rules allow.
- `hook --host codex` denies a call that needs a review, with the reason:
  Codex treats an `ask` answer as a failed hook and runs the call.
- A binding is refused when two names its policy uses would be one agent,
  including a role mapped onto an agent the policy already names. Role names
  like `constructor` are plain names. An agent's instructions and skills
  can't come from `.claude`, `.codex`, `.agents` or `.nodrail`.
- The hook also judges a shell command that only reads one file or searches
  a folder (`cat`, `head`, `tail`, `nl`, `wc`, `sed -n '<lines>p'`, `grep` on
  one file, `ls`, `rg`) as that file read or search, and the stricter
  decision holds. The file rules, secrets included, decide reads made through
  a shell as they decide the Read and Grep tools, and rules about commands
  keep their meaning. Paths the shell would expand, hidden-file searches and
  recursive grep stay commands. This is how Codex reads files.
- The read-only and repo-work packs allow Claude Code's task tools
  (`TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`) and `ToolSearch`.
- `ProjectHost.list`, optional, lists a folder's `.yaml` files for
  `resources: ./folder`. `renameAgents` is exported.

#### Changed

- The local hook judges each call as the agent Claude Code or Codex says made
  it: a subagent's type, or the session's `claude --agent`. `--agent` names
  the entry agent, for calls the host doesn't label. Before, every call in a
  session was judged as `--agent`. A rule for that agent no longer covers its
  subagents' calls; give them their own rules.

### @nodrail/policy-engine 0.3.0

Project manifests, a permission diff, and a safer reading of file paths.

#### Added

- `resolveProject` (`@nodrail/policy-engine/yaml`) composes a project's
  `nodrail.yaml` (`kind: nodrail.project/v1`): ordered imports of local rules
  files, nested manifests and catalog modules with typed values (`with:
{ repository: owner/name }`). A file shared by two imports is applied once.
  Cycles, paths or links that leave the project folder, unknown publishers,
  versions in the manifest and conflicting values are refused, each naming the
  reference. It reads only what its host gives it, so it runs in a browser too.
  `catalogEntry`, `canonicalId`, `parseModuleRef`, `bindingsUsed` and
  `joinPath` are exported with it.
- `permissionChanges(before, after)` and `renderPermissionChanges(changes)`
  (also from the package root): what an edit does to permissions, grouped by
  agent, operation and resource, as granted, revoked, tightened, loosened,
  changed or needs review. A change that weakens a deny, a gate or a budget is
  marked `!`. Checked against the evaluator with generated policies.
- `@nodrail/policy-engine/command-line` exports `runPolicyCommandLine(argv,
io)`: `nodrail-policy` as a function, which `nodrail policy` runs.
- File calls carry `file_name`, the file's own name, so a rule can allow files
  by name without matching folders that share it.

#### Changed

- The `read-only` starter pack also denies running `nodrail`, which can
  approve requests. `repo-work` protects `nodrail.yaml`, `nodrail.lock.yaml`
  and `.nodrail` like the other control places.
- `nodrail-policy` with a rules file it can't read prints the reason and exits
  2, instead of ending with an uncaught error.
- `nodrail-policy --version` prints the engine's own version when bundled into
  another command.

#### Fixed

- A link to a file that doesn't exist yet is judged by its target. Writing
  through it creates the target, which could otherwise pass a rule that
  protects that place, such as `repo-work`'s shell startup files.

### @nodrail/policy-engine 0.2.1

Package metadata and documentation only; the engine, CLI and hook behave
as in 0.2.0.

- npm description: "Compile, test and evaluate Agent Policy Format (APF)
  rules locally. Includes the CLI, TypeScript evaluator and local Claude Code
  hook." Keywords add `apf` and `agent-policy-format`.
- The quickstart starts in an empty folder with a two-rule policy, three
  proposed commands (allow, deny, none) and three CI cases.
- Gates, budgets and the `runs` command are marked as preview and name the
  engine release that has them.

### @nodrail/policy-engine 0.2.0

Gates, budgets and receipts. Engine level 3.

#### Breaking

- Starting a Claude Code subagent (`Agent`, and `Task`, its earlier name) is
  described with the subagent's type as resource `{ kind: agent, id: <type> }`
  instead of `{ kind: tool, id: Agent }`. A rule for `tool: claude-code`,
  `operation: agent` with resource kind `tool` is now a compile error that
  points to
  [Upgrading rules for subagents](docs/runs.md#upgrading-rules-for-subagents),
  instead of quietly never matching.
- A file with gates or budgets compiles to document `version: 2`, which
  earlier engines reject. `validate` reports what the files compiled to, such
  as `OK, compiled to 150 rules, 2 gates and 1 budget.`, instead of
  `OK: N rules.` The counts are compiled entries: a command prefix rule
  compiles to two.
- The hook's run key is `NODRAIL_RUN`, else `<repo>/<branch>` (the `origin`
  remote as host/owner/name, with no credentials, or the repository folder's
  name), pinned to the Claude Code session by its first event, so switching
  branch doesn't change the run. On the default branch, a detached HEAD or
  outside git it is `session:<id>`.
- A budget that covers an action decided with no run applies its `otherwise`,
  as a gate with no history holds. `eval`, `check` and `exec` decide with no
  run, so they hold too.

Upgrading: change rules for starting a subagent to the new resource.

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

#### Added

- `gate` entries: an action that matches waits until named steps started and
  finished with accepted verdicts after the last work, otherwise `deny` or
  `require_approval`. A gate never allows on its own. Work is anything the
  `since` agents did, and any change by another agent than the one required:
  files written, edited, patched or deleted, and shell commands other than
  the read-only pack's look-around ones.
- `isChange(descriptor)` from the main entry says whether an action is such a
  change; action events take `change: true`. Old events without it are not
  changes.
- `budget` entries: tool calls per step or run, tokens and dollars per run,
  with a warning level.
- `simulate()` takes the run's history and reports gates, budgets and
  warnings with every decision.
- `parseReceipt()` and `receiptBlock()` in `@nodrail/policy-engine/receipts`
  read the receipt an agent ends its step with. They read only the last 16 KB
  of a message, and a block over `MAX_RECEIPT_TEXT` (8192 characters) is no
  receipt, as in Cloud.
- `legacySubagentRuleProblem()` from the main entry, the compile check above
  for a rule form.
- `renderPolicies()` keeps gates and budgets.
- `nodrail-policy hook` keeps a run ledger when the rules have gates or
  budgets: steps from `SubagentStart` and `SubagentStop`, receipts from the
  last message, every decided action. One JSON Lines file per run in the
  repository's git folder, with session pins next to it. Each decision reads,
  decides and records under a lock file; a call that waits over 5 seconds is
  blocked. A last line cut off mid-write is left out. Rules without gates or
  budgets never touch it.
- `nodrail-policy hook` denies any file tool change to the rule files and
  folders it loaded, before reading the rules.
- `nodrail-policy runs`, `runs show <run>` and `runs report`.
- `@nodrail/policy-engine/hook-runs`: `runKey()`, `receiptBlock()`,
  `MAX_RECEIPT_TEXT` and `agentName()` for hooks that report runs elsewhere,
  with no zod or YAML.
- Cases files take `run` and `step`, so gates and budgets can be tested in CI.
  `{ action: <agent>, command: <line> }` records a command; a `finished` with
  no open step records a whole step.
- A decision held by a used-up budget says so: "Budget … is at 61 of 60 tool
  calls. Over the limit, …".

#### Changed

- Problems in rule files point at what is wrong: an unknown key (`efect:`)
  at that key, a bad value, also inside `requires` or `resource`, at that
  value, a duplicate at its name or `id`, an unknown list at where it is
  named, `required_engine_version` at its value, and an item appended by an
  override in the file that appended it. They were at the start of the entry,
  some at column 1. Only `line` and `column` change; an issue has just
  `file`, `line`, `column` and `message`.
- Gates and budgets only make the rules' decision stricter. An action no
  rule covers stays blocked when an unmet gate or used-up budget only asks
  for a review.
- Both starter packs allow starting a Claude Code subagent. What it then does
  is still decided call by call.
- Both starter packs deny running `nodrail-policy` and `nodrail-claude-hook`
  from the shell. `repo-work` sends writes to `.npmrc` to a person.

### @nodrail/policy-engine 0.1.5

No changes to the engine; released with `@nodrail/client` 0.1.5. Tests now
fail if coverage drops.

### @nodrail/policy-engine 0.1.4

Fixes from a third independent review.

- Names are compared without regard to case, even for folders that don't exist
  yet: on many disks `.CLAUDE` is `.claude`, so a deny on `.claude` now holds.
- The `.env` family is recognised whatever its form (`.env-prod`, `prod.env`),
  and key files by extension (`*.pem`, `*.key`, `*.p12`, `*.pfx`).
- More places credentials live: `/proc/*/environ`, Claude Code's and Codex's
  sign-in files, Nodrail's own credential, and `.git/config`.
- A command argument with a wildcard or different case that could name a
  secret (`'.e*'`, `.en?`, `./.ENV`) makes the command never simple.
- A search of the home folder, or above it, counts as reaching secrets.
- `repo-work`: changes to `package.json`, makefiles and similar go to a person,
  and npm, pnpm and yarn flags that swap the shell or config make a command
  never simple. Its summary says plainly that tests run code the agent wrote.
- Redaction catches Stripe, GitLab, Google and npm keys, and names such as
  `OPENAI_KEY`.
- New: `reachesSecret()` and `SECRET_PLACES` decide secret reads the way the
  starter packs do.

### @nodrail/policy-engine 0.1.3

Fixes from a second independent review. Upgrade if you use the starter packs.

- The starter packs hold better:
  - `repo-work` allows writing only inside the folder the agent works in, and
    denies `.gitconfig`, `.husky`, `.mcp.json`, `.vscode`, `.ssh` and
    `LaunchAgents` as well as `.git`, the agents' settings and shell start-up
    files. Writing `~/.gitconfig` could make an allowed `git status` run code.
  - `read-only` denies searches whose file pattern could pick out a secret
    (`.env*`, `*env`, `{.env,x}`), and more places credentials live
    (`.envrc`, `.git-credentials`, `.pgpass`, SSH key files, `gh` tokens).
- A dot file with a suffix answers to its base: `.env.staging` contains `.env`.
- A command that names a place credentials live, such as
  `git log -p -- .env`, is never simple, so an allowed prefix doesn't cover it.
- New params for file calls: `inside_cwd`, and `reaches_secrets` for searches.
- Resolving a very deep path took quadratic time. Paths are now limited to
  4,096 characters and 256 levels, and resolved in linear time. A patch of
  more than 1,000 files can't be described, so a person reviews it.

### @nodrail/policy-engine 0.1.2

Security fixes found by an independent review. Upgrade if you rely on the
starter packs or on redaction.

- Reading what an agent wrote now takes linear time. A crafted command of a few
  hundred kilobytes could take minutes to describe, which in Codex would let the
  tool run when the hook timed out.
- A known token joined to other text by the shell, such as `0'ghp_…'`, is now
  redacted.
- A search is judged by every path it can reach: `Glob /home/me/.ssh/*` and
  Grep's `glob` now count as searching that folder.
- The starter packs deny reading or searching more places where credentials
  live (`.env.*`, `.gnupg`, `.kube`, `.docker`, `.npmrc` and others), no longer
  allow `git diff` or `git show` with arguments, and in `repo-work` deny writing
  to `.git`, `.claude`, `.codex` and shell start-up files.
- More commands that run other code are never simple: `git clone -u`,
  `--config` and `--template`, `--compress-program`, `zip -TT`, `man -P`,
  `pkexec`.
- New: `{ field, op: contains, list }` matches any item of a list. Files that
  use it declare `required_engine_version: 2`.
- Types now work with `moduleResolution: nodenext`.

### @nodrail/policy-engine 0.1.1

The first version published from GitHub Actions, with npm provenance: each
release can be traced to the commit and workflow that built it. No code changes.

### @nodrail/policy-engine 0.1.0

First public version: the evaluator, YAML rule files with lists, macros and layering, command and tool rules, the `nodrail-policy` command line, and the Claude Code hook.

## Before @nodrail/sdk: @nodrail/client

### @nodrail/client 0.9.2

#### Patch Changes

- d963ec8: Security hardening from the first CodeQL review of the public monorepo: local secret and evidence files are read through a checked file descriptor (no symlink or swap between check and read), receipt and Markdown parsing no longer use backtracking-prone patterns, and telemetry writes its status atomically and refuses redirects. First release built from Nodrail/nodrail.
- 4384aaa: Point package metadata and documentation to the unified Nodrail repository.
- Updated dependencies [d963ec8]
- Updated dependencies [4384aaa]
  - @nodrail/policy-engine@0.9.2

### @nodrail/client 0.9.1

- Extend coverage of unreadable project contracts and refused hand-back receipts.

- Preserve the agent pause reason when a retried action returns redacted digests.

- Ship the policy engine fix that keeps machine identity stable across enrollment and hook telemetry.

### @nodrail/client 0.9.0

Uses `@nodrail/policy-engine` 0.9.0.

- Bind saved credentials to the origin stored alongside them. Keep legacy Cloud credentials at the Cloud origin.

- The Claude Code plugin steps aside only for a verified installed project hook. Standalone connection settings require a complete origin and credential pair.

- Plugin hooks pair runtime credentials with their own origin, carry caller metadata and use the installed engine hook for applied projects.

### @nodrail/client 0.8.0

Uses `@nodrail/policy-engine` 0.8.0. 0.7.0 was never published to npm;
0.8.0 includes its changes.

- Add `policyIfChanged(etag?)` for conditional reads of the live policy.
  Existing SDK and standalone plugin authorization endpoints remain available.

### @nodrail/client 0.7.0

Uses `@nodrail/policy-engine` 0.7.0. Nothing waits for a person any more:
a call the rules don't allow is denied, with its reason.

#### Removed

- Waiting for a person. A call is allowed or denied at once: `authorize()`
  no longer polls, and loses `waitMs`, `pollMs` and `signal`; `createNodrail()`,
  `guard()` and `check()` lose `waitMs`; `NODRAIL_WAIT_SECONDS`,
  `NodrailClient.status()`, `NodrailClient.withdraw()` and
  `WITHDRAW_TIMEOUT_MS` are gone. A hold from an older server
  (`APPROVAL_PENDING`, `UNKNOWN_PERMISSION_BLOCKED`) is a deny with its
  reason.
- `HostDecision.verdict` is `allow` or `deny`; `require_approval` is gone.

#### Changed

- The plugin hooks' `PreToolUse` timeout is 30 seconds (it was 360, to wait
  for a person), and the hook denies a call Nodrail hasn't answered in 25.
- The `write-needs-review` example policy is now `write-after-review`: a gate
  that denies issue writes until a reviewer agent has passed the work.

#### Added

- `NodrailClient.policy()`: the live policy of the credential's environment
  (`GET /runtime/policy`, scope `policy:read`), with the file it was published
  from and its SHA-256, for a host that decides with its own engine.
- `NodrailClient.decisions(batch)`: records calls the hook decided on its
  host (`POST /runtime/decisions`, scope `decisions:write`) in their runs
  and Activity, at most 100 per call; each item answers its row or why it
  wasn't recorded. Nodrail never decides them again.
- `@nodrail/client/hooks`: `runHook`, the hook the plugins ship, for a
  command line that runs it in-process (`nodrail connect hook`).

### @nodrail/client 0.6.0

Uses `@nodrail/policy-engine` 0.6.0.

#### Added

- The hook reads `.nodrail/contracts.json`, which `nodrail apply` writes
  with the compiled brief and input contracts, from
  `CLAUDE_PROJECT_DIR` or the nearest folder above the call's `cwd`. A
  dispatch it covers sends its brief's reported fields as `params.brief`,
  an operation it covers sends classified inputs as `[classified]`, and
  an invalid brief or input is denied before Cloud is asked: the SDK's
  `withContractFields`, loaded from its own file
  (`dist/nodrail-hook-contracts.mjs`) only for a covered call, so the hook
  stays under 80 KB with no schema or YAML library. Without the file
  nothing changes. A file that can't be read, or a checker that can't be
  loaded for a covered call, blocks.

- The hook sends a flat `RECEIPT <agent>` header block as the receipt when
  no fenced block ends the message, so Cloud can read it with the agent's
  declared contract.
- A `SubagentHandback` (Claude Code `auto` mode) finishes its step with the
  receipt it carries; when Cloud answers that the receipt is invalid or
  missing, the hand-back is denied with the reason so the subagent resends.
  The call is then decided like any other.
- A call in a run sends the work revision it is about as `run.subject`
  (the git work tree at `cwd`, or the hook event's `cwd`), and again as the
  permit's `subject`, read afresh because the work may change while a person
  decides. Unknown is sent as `null`, never left out or guessed. Options
  `subject` and `cwd` change how it is read.
- `report(decision, outcome, { measured })` and `run(action, perform,
{ measure })` send the amounts a result measured (`result.` paths, whole
  non-negative numbers); any unusable amount leaves all of them out.
- `run(..., { timeoutMs })`: a call not waited for to the end, or one that
  rejects with `AbortError`/`TimeoutError`, is reported `unknown`, not
  `failure`; so is a Claude Code tool call that was interrupted.
- Reports are idempotent: the SDK keys each by its permit, and the client
  retries a network or server error twice with the same key; a key the
  server already has counts as reported.
- `contracts` option and `withContractFields`: given the published brief
  and input contracts, a guarded call is checked against its declared input
  before Cloud is asked (refused as `CONTRACT_REFUSED`, with paths and codes
  only), and Cloud receives each classified argument as `[classified]`; a
  dispatch carries its brief's reported fields as `params.brief`. The Claude
  Code hook doesn't read contracts yet: the hook stays a small bundle with
  no schema or YAML library, and has no source for them.
- Talking to a server from before these fields, the client asks once more
  without `subject` or `measured` when the server refuses them.

#### Fixed

- A header block whose title joins the agent without a space
  (`RECEIPT-qa`) is sent as the receipt too.
- An error thrown in a callback no longer ends the hook with exit 1, which
  Claude Code treats as no objection: a tool call is blocked (2), and any
  other event ends with 0 so a subagent can still stop.

### @nodrail/client 0.5.2

#### Fixed

- With the engine's change, a git that doesn't answer in time blocks the
  call ("git didn't answer within 5 s"), since a budget couldn't count it
  without its run; a step event is left unrecorded.

### @nodrail/client 0.5.1

Released with `@nodrail/policy-engine` 0.5.1, which it uses: the hook it
bundles carries that version's two telemetry fixes. Otherwise the client
behaves as in 0.5.0.

### @nodrail/client 0.5.0

Released with `@nodrail/policy-engine` 0.5.0, which it uses. The hook it
bundles judges GitHub Copilot CLI's calls (`--host copilot`) and sends
decisions in the reporting contract v2; see the engine's changelog.
Otherwise the client behaves as in 0.4.0.

### @nodrail/client 0.4.0

Released with `@nodrail/policy-engine` 0.4.0, which it uses. The hook
describes Codex's agent calls as that version does: starting one
(`collaborationspawn_agent`, `spawn_agent`) is `tool: codex`,
`operation: agent` on its `agent_type`, and the other collaboration calls are
`tool: codex` with their own operation. Before, they read as unknown Claude
Code tools. Otherwise the client and its hook behave as in 0.3.0.

### @nodrail/client 0.3.0

Released with `@nodrail/policy-engine` 0.3.0, which it uses; the client and its
hook behave as in 0.2.1. Its dependencies are updated.

### @nodrail/client 0.2.1

Package metadata and documentation only; the client and its hook behave
as in 0.2.0.

- npm description: "TypeScript client for Nodrail Cloud. Check supported tool
  calls against workspace policies and coordinate human approvals." Keywords
  add `tool-permissions`.
- The run-history walkthrough is marked as preview and names the client
  release that has `inRun` and `step`.

### @nodrail/client 0.2.0

Runs and steps for any agent framework, so gates and budgets work outside
Claude Code.

#### Breaking

- Starting a subagent in Claude Code (`Agent`, and `Task`, its earlier name)
  is now governed, as tool `claude-code`, operation `agent`, resource type
  `agent` with the subagent's type as id. Without a rule that allows it, each
  start waits for a person. Upgrading: add a rule that allows `claude-code`
  `agent` for the subagent types you use. Rule files with a rule for the
  earlier resource (type `tool`, id `Agent`) no longer compile.
- The Claude Code hook's run key is `NODRAIL_RUN`, else `<repo>/<branch>`
  pinned to the session by its first event, so switching branch doesn't
  change the run. On the default branch, a detached HEAD or outside git it is
  `session:<id>`. The repository is the `origin` remote as host/owner/name,
  with no credentials. Pins are kept in `.git/nodrail/sessions`.

#### Added

- A block says why when Cloud does: a gate tells the agent to run the steps
  it waits for (such as QA or review) after the last change and try again; a
  used-up budget and a paused agent are named too.
- `createNodrail({ run })`, or `NODRAIL_RUN`, sets the run calls belong to;
  `nodrail.inRun(key, work)` sets it for one piece of work.
- `nodrail.step(agent, work)` records a step around an agent's work. Calls
  made while it runs belong to it, through a framework's tool loop too, and
  the verdict is read from the result with `receiptOf`, or by your own
  function passed as `{ receipt }`.
- `authorize()` takes `run: { key, step? }` and sends it with the intent, so
  the server can decide gates and budgets on the run's history. The run is not
  part of the descriptor digest. `client.step()` records a step starting or
  finishing.
- The Claude Code hook sends each intent's run and step, and records
  `SubagentStart` and `SubagentStop` as steps with the receipt block. Recording
  a step never blocks the agent.
- The Codex hook sends the run with each call. Codex doesn't say which
  subagent makes a call, so every call is the main agent's.
- A call that stops waiting for a person withdraws its request, so it leaves
  Approvals instead of waiting there for someone to approve a call that will
  never run. `authorize()` does it when `waitMs` passes or its new `signal`
  aborts, and the Claude Code and Codex hooks at their own deadline too. It is
  best effort and takes at most 3 seconds; the call is blocked either way.
  With `waitMs: 0` the request stays open, to be decided later.
  `client.withdraw(actionId)` sends it by hand; it never allows anything.

#### Changed

- Receipts are read from the last 16 KB of a message only, and a block over
  8 KB is no receipt, in the hook and in `receiptOf` alike, as in Cloud.

### @nodrail/client 0.1.5

- New: `guardMcpServer(server)`. Every tool the server registers from then on
  is checked under the name it registers with, so a tool can't be guarded
  under the wrong name. Guarding a server that already has tools throws.
- A later `tool.update({ callback })` on a guarded MCP tool is checked too;
  before, it removed the check.
- Tests now fail if coverage drops.

### @nodrail/client 0.1.4

- Claude Code's reads (Read, Grep, Glob) are checked on the machine: one that
  reaches a place credentials live is blocked. Reads still aren't sent to
  Nodrail.
- The fixes in `@nodrail/policy-engine` 0.1.4.

### @nodrail/client 0.1.3

Fixes from a second independent review.

- MCP SDK tools are now really checked. The server keeps calling the object
  `registerTool` returns, so `guard` now puts the check inside that object and
  returns it; before, it returned a copy the server never used. Tested against
  the real MCP SDK client and server.
- A tool with two ways to run, such as `execute` and `run`, is refused instead
  of having only one checked. MCP task tools are refused until supported.
- The fixes in `@nodrail/policy-engine` 0.1.3.

### @nodrail/client 0.1.2

Security fixes found by an independent review. Upgrade.

- `guard()` no longer leaves a tool unchecked because of its shape. A provider
  tool that still runs locally, an MCP SDK registered tool (`callback`), or a
  tool that runs through `run()` passed through untouched in 0.1.0 and 0.1.1.
  Anything with code of its own is now checked, or refused with an error if its
  shape isn't recognised. A tool can no longer mark itself as already checked.
- The credential is never sent over plain `http`, except to this machine. Other
  addresses block with `INSECURE_URL`.
- Redaction fixes from `@nodrail/policy-engine` 0.1.2.
- A credential loaded after the tools were wrapped is picked up.
- MCP SDK registered tools are supported.
- Types now work with `moduleResolution: nodenext`.

### @nodrail/client 0.1.1

The first version published from GitHub Actions, with npm provenance: each
release can be traced to the commit and workflow that built it. No code changes.

### @nodrail/client 0.1.0

First public version:

- `guard()` for LangChain, the Vercel AI SDK, the OpenAI Agents SDK, Mastra,
  LlamaIndex, the Anthropic SDK tool runner, the Claude Agent SDK, OpenAI SDK
  `runTools`, and any function.
- `nodrailMiddleware()` for LangChain agents (`@nodrail/client/langchain`).
- `createNodrail()` with `run()`, `check()` and `report()`, and the low-level
  `NodrailClient`.
- The one-file hook for Claude Code and Codex, and their hook settings
  (`@nodrail/client/setup`).
