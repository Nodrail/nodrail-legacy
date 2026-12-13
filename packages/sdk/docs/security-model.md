# Security model

The engine enforces what a team declares in `nodrail.yaml` and its rule files. This page says what it guarantees, and what it leaves to you. Read it before relying on the engine.

## What it guarantees

- The same rules, call and clock always give the same outcome.
- A rule only allows or denies, and deny beats allow, whatever order rules are in. Nothing waits for a person.
- A call no rule covers is never allowed.
- A parameter that is missing or of the wrong type never helps an allow rule.
- In the Claude Code hook, unreadable events, calls it can't describe, and rules it can't load are blocked. With gates or budgets, so is an action when the run ledger can't be read or the action can't be recorded.
- A gate never allows anything on its own, and with no run history every gate holds. A budget with no run to count in holds the actions it covers.
- Gates and budgets only make the rules' decision stricter: an action no rule covers stays blocked.
- The Claude Code hook never lets a file tool write, edit, patch or delete the rule files it loaded, whatever the rules say.
- The hook never lets a file tool, or a command that names them, change the files Nodrail counts in: `nodrail` in any repository's git folder (the run ledger, session pins and leases), a ledger moved with `NODRAIL_LEDGER`, and all of `~/.nodrail`. That holds whatever the rules say, with a protect list or without. Reading them is allowed. So is removing a whole repository, or another repository's `.git`; removing the `.git` of the project, or of the repository the call runs in, is refused, since its stops, budgets and slots would go with it.
- Loop guards, run limits, path locks and telemetry budgets only deny: none allows what the rules don't. A stopped run is checked before the rules, so not even an allow rule passes it.
- Run limits, path locks and telemetry budgets, which only a control plane can count, never pass silently without one: the hook denies the calls they cover, and when the control plane can't say where a telemetry budget stands or whether a path lock is free, the call is denied.
- When the control plane can't answer, a connected call is blocked, unless every run limit and shared budget it needs is marked `unreachable: allow`. Then it goes ahead uncounted, only within 30 seconds of the control plane last saying its run isn't stopped and its agent isn't paused, as a signed answer says (or this machine's files, where no signing key is pinned), and the run ledger records it as `run.unreachable`. The hook tells the control plane about it afterwards, which is the machine's own claim: code the agent runs can delete or forge a report, so a run without one proves nothing. Stops, pauses and path locks can't be marked. The lock pins the policy, so marking an entry takes a person's new lock.

## What pause guarantees

The hook on an enrolled host is part of the trusted data plane, like the kubelet. The caller name it reports is host-asserted. In Claude Code, the root session runs as the project's entry agent declared in `nodrail.yaml`. The hook identifies subagents from host metadata. A pause on a different agent leaves calls by the entry agent subject to their usual rules. Pausing a declared agent is an operational stop for normally behaving hosts. It does not contain a compromised or malicious host. To contain a machine, pause its installation or revoke its credential. The server enforces both regardless of the reported caller. Neither takes back what the machine already reported: in a connected project its finished steps still count for a gate on a saved query until they leave the query's window. Unidentified callers are blocked while any applicable declared agent is paused.

## What it doesn't guarantee

**It decides; it doesn't enforce.** Something has to act on the answer. Calls that don't go through the hook or your code aren't seen.

**It is not a sandbox.** It does not isolate processes or restrict the network. An allowed program can do anything that program can do.

**It can be removed.** An agent that can edit its hook configuration, or run outside it, isn't bound by it. Protect the configuration with a deny rule, and with file permissions the agent doesn't hold. The hook keeps file tools away from its rule files, but not shell commands: keep the rules under `.claude`, where `repo-work` allows no write, and allow no command that rewrites files there.

**Shell commands are hard.** The engine doesn't run a full shell parser. It normalizes simple commands, and judges anything it can't reason about as a whole line. Allowed prefixes trust the program with its arguments, and the list of risky flags can't be complete. See [What a prefix trusts](commands-and-tools.md#what-a-prefix-trusts).

**Running the project's code trusts the agent with it.** Allowing `npm test` or `make` runs whatever the project's scripts say, and an agent that may edit files may also edit those scripts or the tests. Deny rules stop the agent doing something directly, not through code it wrote and then ran. The `repo-work` pack makes this trade; `read-only` doesn't.

**What the host runs by itself isn't a tool call.** The hook judges the tool calls agents make. Another hook, one in a skill's frontmatter included, and the commands a Claude Code skill runs when it loads never reach it, so no rule decides them. Read a skill or plugin before you add it.

**A command is judged by what it names.** The setup guard refuses a command that names the setup, `~/.nodrail` or your own host settings. It reads the line as written and as the shell would have it: quotes, backslashes, braces and wildcards worked out, and `~`, `$HOME`, `$PWD`, `$CLAUDE_PROJECT_DIR` and the variables the line sets put in. A command that writes to a path it can't work out (`cp x "$(node pick.mjs)"`, `tee $OUT`) is refused when that path could be a file of the setup. It isn't a shell, so this can't be complete. Code the agent wrote and then ran, or a command that finds files by itself (`find ~ -exec`), can reach them without naming them.

**Declared facts are declared.** Conditions compare what the caller says. Agent names are not authenticated, and an allow doesn't prove that the action ran or what it did.

**Runs are reported, not proven.** Run keys, steps and receipts are what the integration and the agents report. A receipt is what an agent said, and the local run ledger is a file that an agent able to write there can change. With `repo-work`, tests the agent writes and runs can write the local ledger, so local gates guard against mistakes, not against a determined agent; the control plane keeps the history on its server. It keeps what each enrolled host reports, for any step and any key, so a gate on a saved query in a connected project trusts every host enrolled in that project: a step one of them reports opens the gate on all of them. For a gate that must hold against a host, require `externally-verified` evidence. See the [limits of runs (preview)](runs.md#limits) and protect the ledger as [described there](runs.md#claude-code).

**Measured usage is the host's own account, and late.** Telemetry budgets and run costs count what the agent host's telemetry reported, about a minute behind. A budget stops further work once it is used up; it can't cap the request that crosses it. A host whose telemetry is off or edited reports less.

**A local limit that counts calls trusts how the agent spells its commands.** Its matcher sees a command as written, so a script that wraps it, a redirection the engine can't take apart, or a shell function keeps a call from holding a slot. It guards against mistakes, such as two agents starting the same heavy suite, not against an agent that means to get past it.

**Local run limit leases are files on the machine.** A limit counted without a control plane keeps its leases in `.git/nodrail/leases.json`, and one `across: machine`, with a control plane or without, in `~/.nodrail/leases/<repository>/`, which commands the agent runs may not write. Code the agent wrote and then ran can still delete a store and free every slot it held. A store it corrupts, or forges into something that can't be read, fails closed: every call it counts is refused until a person deletes it. Signed leases are not planned: use a control plane where a limit must hold against the agent. Code the agent runs can also rewrite `.git/nodrail/root`, which keeps the root commit that names the repository's machine store: that points this clone at another store.

**Entries marked `unreachable: allow` pass a cut network.** An agent that can cut its machine's network gets past exactly those run limits and budgets, uncounted; stops, pauses, path locks and every other entry still block. The 30 seconds after the control plane last answered for its run are kept in local files under `~/.nodrail/reach`, which commands the agent runs may not write. Code the agent wrote and then ran can still write them, as above. A project that pins its workspace's [signing keys](../../cli/docs/objects/connect.md#signed-answers) takes only an answer the control plane signed for that run, session, agent and machine, so a forged file there passes nothing. What remains is a true answer used until its 30 seconds end, an administrator who holds the machine's clock back, and code that changes the pinned keys in `.nodrail/connect.json`, which `nodrail plan` shows as it shows a removed hook. A project that pins none can be passed for as long as a real outage lasts. While the control plane answers, every call is asked, so a forged file doesn't pass a stop or a pause. See [When the control plane can't answer](../../cli/docs/objects/connect.md#when-the-control-plane-cant-answer).

**Loop guards and path locks guard against mistakes.** A loop guard compares a call as described (tool, operation, resource and parameters) by its digest, so a change to what the call does starts a new streak; wording the host adds, such as a Bash call's `description`, does not. A path lock covers the file tools (Edit, Write, MultiEdit, NotebookEdit, `apply_patch`), not files a shell command writes.

**Redaction is best effort.** It catches common credential shapes, not everything.

**Paths can change.** A path is judged when the call is checked. A symlink changed between the check and the action isn't caught.

## Reporting a vulnerability

See [SECURITY.md](../SECURITY.md).
