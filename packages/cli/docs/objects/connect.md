# Connect

`connect` points the project at a Nodrail server, self-hosted or Nodrail Cloud: which workspace and environment, whether the policy is decided from the server's published copy (`decide: cloud`) or the repository's (`decide: local`), and whether it blocks (`enforce: on`) or only records (`watch`). With `decide: cloud`, `apply` publishes the locked policy to the environment and enrolls the machine; the hook then fetches the policy, checks its SHA-256 against the lock and decides on the machine, reports each decision and step, and reads what only the server holds: shared run limits, externally verified evidence, telemetry budgets.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `connect:`, usually written by `nodrail connect <url> --workspace <slug> --environment <slug>`.
- **Written to:** `.nodrail/connect.json`, which the hook verifies against the lock before using the machine's credential. Machine credentials live in `~/.nodrail/hosts/`, never in the project.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
id: 6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b
imports:
  - "@nodrail/read-only"
connect:
  workspace: acme
  environment: development
  decide: cloud
```

## Full example

A self-hosted server, watch mode while the team tries it, a CI credential by reference, and decision reports with their redacted arguments.

```yaml nodrail.yaml
kind: nodrail.project/v1
id: 6a1f0c2e-1b3d-4e5f-8a9b-0c1d2e3f4a5b
imports:
  - "@nodrail/read-only"
connect:
  url: https://nodrail.internal.example
  workspace: acme
  environment: production
  decide: cloud
  enforce: watch
  credential: { fromEnv: NODRAIL_CREDENTIAL }
  report_arguments: true
```

## Fields

| Field                                     | Type                           | Default                   | Meaning                                                                                                                                                                                                             |
| ----------------------------------------- | ------------------------------ | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connect.url`                             | `https://` URL                 | `https://app.nodrail.com` | The server's address. Nodrail Cloud when left out.                                                                                                                                                                  |
| `connect.workspace`                       | slug                           | required with `cloud`     | The workspace, from the console.                                                                                                                                                                                    |
| `connect.environment`                     | slug                           | required with `cloud`     | The environment, such as `development` or `production`. An environment serves one project's live policy.                                                                                                            |
| `connect.decide`                          | `cloud` or `local`             | required                  | `cloud`: fetch the locked policy the project published, report decisions and read server state. `local`: use the repository's policy; publish, pull, read and report nothing.                                       |
| `connect.enforce`                         | `on` or `watch`                | `on`                      | `watch` is audit mode: the policy blocks nothing; a stop, a pause and the setup guard [still do](#what-still-blocks-in-audit-mode). Works with `decide: local`, no server. See [Audit mode](#audit-mode-no-server). |
| `connect.credential`                      | a secret reference             | the enrolled machine's    | An agent installation credential (`ndr_…`) for CI and unattended hosts, never written anywhere.                                                                                                                     |
| `connect.credential.fromEnv`              | an environment variable's name | none                      | Read it from this variable, such as `NODRAIL_CREDENTIAL` from the CI secret store.                                                                                                                                  |
| `connect.credential.fromKeychain.service` | text                           | required                  | Or from a macOS Keychain generic password.                                                                                                                                                                          |
| `connect.credential.fromKeychain.account` | text                           | none                      | Its account.                                                                                                                                                                                                        |
| `connect.report_arguments`                | boolean                        | `false`                   | Include each call's redacted descriptor and the policy's explanation in decision reports.                                                                                                                           |

## Audit mode, no server

To try a policy on a repository that already has agents, hooks and plugins before it blocks anyone, turn on audit mode. It needs no server, no account and no workspace:

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
connect:
  decide: local
  enforce: watch
```

`nodrail connect --local --watch` writes this block and locks it. On a repository with no `nodrail.yaml` yet, `nodrail import --watch` does the same. Then `nodrail apply`. `plan`, `apply` and `status` show watch as the mode.

The repository's policy decides, and nothing is sent anywhere. A call the policy would deny goes ahead. The run ledger records it as it happened, with its real `change` and the budgets it used, and adds a `run.watched` entry naming the rule, gate, budget, guard, run limit or path lock that would have denied it, by the id you declared. A subagent started without the brief its contract asks for, or a connection call whose input doesn't follow its contract, has the reason `contract`. `nodrail runs audit` reads those entries back, grouped by rule, with which calls they were:

```text
local · last 7d · 15 calls would have been denied
RULE               REASON     CALLS  AGENTS     WHICH CALLS
(no rule matched)  unmatched  13     dev, main  git push ×9
                                                src/app.ts ×3
                                                (unparseable command) ×1
one-suite          limit      2      main       pnpm test:e2e ×2
```

A call is named by what a rule would match, and nothing more: a command's program and its subcommand, a file's path in the project, a subagent or skill, a web address's host, a connection and its operation. The name stays on this machine. Of a command, the first word is kept, and a subcommand for programs known to have them, such as `git`; everything after that is left out, as it could be a secret. A program outside the project is shown without its folders. A command the rules can't split, such as one with a redirect or a substitution, or whose first word holds an `@` or a `:`, is `(unparseable command)`. `nodrail plan` prints how many calls would have been denied in the last 7 days.

### What still blocks in audit mode

Nothing the policy says blocks a call: not its rules, gates, budgets and loop guards, nor a full run limit or a held path lock. A call past a full run limit goes ahead at once, without the limit's `wait`. It takes no slot, so the counts stay what enforcement would have. These still deny it:

- **A stopped run or a paused agent.** A person decided that, not the policy. It holds for `nodrail stop` without a server and for a stop or pause in the console. A stop a loop guard made while the hook enforced holds too, also while the server hasn't taken it yet.
- **No answer about a stop.** When the server of a connected project doesn't answer, refuses the request, or can't be told the call's run, the call is denied, as it is with `enforce: on`: the hook can't tell whether the run is stopped. `unreachable: allow` changes nothing in audit mode. A run ledger that can't be read denies for the same reason, with or without a server. To audit with no dependency on a server, use `decide: local`.
- **A server too busy to count.** A run limit the server counts (`decide: cloud`) is taken in turn with other calls under the same limit. When one waits longer than 250 ms for its turn, the server answers with an error, and the call is denied as one without an answer. A limit with `count: calls` waits up to 1.2 s, and the call is then denied with `unreachable: allow` too. Retry it. A limit that is full never denies in audit mode.
- **The setup guard.** An agent can't change the hook's own files, or reach a connection's data around the connection. A job whose setup changed while it ran has every call denied.
- **A connection that isn't this project's.** The lock pins `enforce`, so if an agent edits `.nodrail/connect.json`, its calls are refused. So are the calls of a credential of another project or environment.

A run whose ledger reaches 20,000 events isn't blocked in audit mode, but its later calls go unrecorded, so the audit doesn't list them. The hook says so on stderr for each one. Start a new run with `NODRAIL_RUN`.

Telemetry budgets aren't asked about in audit mode, so the audit doesn't list the calls they would have denied.

When the policy fits, run `nodrail connect --local` (`enforce: on`), then `apply` again. See [Bring Nodrail to an existing repository](../playbooks.md#bring-nodrail-to-an-existing-repository).

## How it is enforced

- `plan` compares the environment's live policy with the lock: in sync, apply publishes, drift, or takeover (another project owns the environment; `--replace-live` confirms).
- Every call asks the server whether its agent and run may go ahead (paused agents, stopped runs, shared run limits), with a 3-second limit. If the server can't be reached or doesn't answer, the call is blocked, unless the policy marks what the call needs `unreachable: allow`: see [When the control plane can't answer](#when-the-control-plane-cant-answer).
- The policy itself comes from a verified cached copy whose digest matches the lock when it can't be fetched. With no cache, a mismatched live policy or a rejected credential, the hook blocks in enforcement mode.
- The first enrollment claims the project id in the workspace for the person who enrolls; another person needs `projects:apply` from an admin.

## What the hook reports

The hook queues each decision, step and outcome, and sends them in the order they happened, so the server's gates read a run as it went. Each report is recorded or refused by itself:

- **A refused report is counted and not sent again.** `nodrail status` says how many, and why. On the server, the reviews of its run then have to be repeated: the gate's explanation and the run's page say when the report was refused and why. That includes a report over the plan's allowance.
- **A server fault holds the queue.** Nothing passes a report that the server answers with a 5xx, however long that lasts. `nodrail status` says how many reports wait, with the error. Past the queue's limit, new reports are dropped and counted.
- **Some characters are replaced.** A NUL is sent as its visible symbol (U+2400) and half of a character pair (a broken emoji, say) as the replacement character (U+FFFD), because the server can't store either. The policy judged the call as it was written.

## When the control plane can't answer

By default, a connected call the server doesn't answer is blocked. That includes no network, a request that takes longer than its time limit, and an HTTP 5xx. A policy can mark [run limits](run-limits.md) and the [budgets](budgets.md) the server counts (`across: environment`, or measured by telemetry) with `unreachable: allow` (engine level 11). A call those entries cover then goes ahead uncounted while the server can't answer:

```yaml rules
- required_engine_version: 11
- run_limit: Two runs at a time
  id: two-runs
  max_active_runs: 2
  across: environment
  unreachable: allow
- budget: Shared publishing
  id: daily-publishing
  count: { tool: outbox, operation: publish }
  limit: 50
  per: day
  timezone: UTC
  across: environment
  unreachable: allow
```

Everything else still blocks:

- **Stops and pauses can't be marked.** Without an answer, a call goes ahead only within 30 seconds of the server last saying its run isn't stopped and its agent isn't paused. Past that, every call blocks until the server answers again. A stop or pause given while the network is cut holds every call within 30 seconds at most.
- **Path locks always block.** Two agents would otherwise edit the same files.
- **Every run limit that can deny, and every shared budget the call needs, must say `allow`.** One that doesn't blocks the call. A `mode: warn` run limit denies nothing, so it never does.
- **A 3xx or 4xx is an answer, not an outage.** A redirect, a rejected credential or an unknown project blocks the call.
- **A budget the server reserved must also start.** When the reservation is answered and the start isn't, the call blocks.

Each call that goes ahead this way is recorded in the run ledger as a `run.unreachable` entry. It is written right after the call's action, while no other hook works on the run. A Copilot patch of several files, or a call that also started a shared budget, is recorded once the whole call is answered instead, so a patch refused for one of its files has none. A hook killed part-way can still leave less: the action without this entry, when it is killed between the two, or both without a report to the server. The entry names the entries the call went past. `nodrail runs audit` lists these calls, and `nodrail status` says when the last one was. `plan` and `policy lock` list each entry that newly goes ahead unanswered. The lock pins the policy, so an agent that edits a rule file to add `unreachable: allow` changes nothing until a person locks again.

Once the server answers again, the hook tells it these calls, with the first call made at least 30 seconds after its last failed try, and the run's page lists them under **Went ahead unanswered**: the tool and operation, the entries nothing counted, and when. Nothing else of a call is sent, and no budget or limit counts them afterwards. Read the list for what it is:

- **It is the machine's own report.** Nodrail saw none of these calls and can't verify them. The last one received comes first, by the server's clock, with the machine's own time beside it.
- **A call missing from it may still have gone ahead.** A report is lost when the hook is killed before it queues it, when the machine runs no later call, when its queue is full, when the machine's credential is replaced before it is sent, when the server refuses it or fails on it for a day, when code an agent runs deletes it, or past 2,000 such calls from one machine in 24 hours. Where the policy marks an entry `unreachable: allow`, a run with no report says so on its page. The run's ledger on the machine has its own record, and `nodrail status` counts the reports the server doesn't have, with why and when last: refused, dropped, left under a replaced credential, or not sent to an older server. When the last try to send failed, it also says how many reports wait, and the error.
- **An older server is sent none.** `nodrail runs audit` still lists them on the machine.

When a request can't connect, or the access check takes longer than its 3 seconds, the hook opens a breaker for 10 seconds. While it is open, every request still goes to the server, with a 300 ms limit instead of its usual one, so calls in an outage aren't each slowed by a full time-out, and a server that answers still reports every stop and pause. A request cut off at 300 ms doesn't open the breaker again: the server may only be slow. A request about a call the server counts, under a shared budget or a run limit that counts calls, dispatches or sessions, always gets its full time, so a slow server still counts it. In an outage where nothing answers at all, such a call takes up to 3 seconds for each request. Any answer closes the breaker. If a server starts its answer within those 300 ms but doesn't finish it, that call is denied, whatever its entries say, and a retry gets the usual limit. A server that says it is busy has answered, so the call is blocked and told to retry. Other time-outs and 5xx answers block or pass only the call they happen on. The hook keeps the breaker, and when the server last said each run was or wasn't stopped, in `~/.nodrail/reach/`. The setup guard keeps every command an agent runs from writing there, by a wildcard too. A breaker more than 10 seconds ahead, or an answer from the future, is ignored.

The residual risk: an agent that can cut the machine's network gets past exactly the entries marked `allow`, and nothing else, for at most 30 seconds after the server last answered for its run. While the server answers within the breaker's 300 ms, every call is asked, and nothing on this machine changes its answer.

### Signed answers

The files in `~/.nodrail/reach/` are local, so code the agent wrote and runs, which the hook doesn't see, could rewrite them in an outage. To stop that, the server signs its answers and the project pins the workspace's keys. In an outage the hook then goes by a signed answer only:

- **`nodrail apply` pins the keys** as `signing_keys` in `.nodrail/connect.json`, when the policy uses `unreachable: allow`. `nodrail plan` shows each by its fingerprint, and says `KEY CHANGED` when the server signs with a key the project never pinned. The setup guard keeps agents from writing the file.
- **A signed answer counts for one thing:** this workspace, environment, project, machine credential, run, session, agent, policy and lock. It says `clear`, `stopped` or `paused`, and ends 30 seconds after the server looked. One for anything else, an altered one and an expired one count for nothing.
- **A key nobody pinned is refused,** with the server up or not: the call is blocked, and the message says to check the key and run `nodrail apply`.
- **The clocks must agree within 5 seconds.** The server's time is in the answer. The hook also measures its age by this machine's clock and by its uptime, and goes by the longest. If the two clocks are further apart, or the machine restarted, the age can't be told: the call is blocked in an outage, and the message says to set the clock.

What can still be replayed, always for the same run, session, agent and machine:

- A true `clear` answer, until its 30 seconds end. If someone stops the run in that time and the network is then cut, code that deletes the local note of the stop gets the rest of those seconds.
- Up to 5 seconds more on a machine whose clock is behind the server's.
- More than that only for code that may set the machine's clock, which takes an administrator: by holding it back and rewriting the local file, it can keep an old answer fresh.

Signing doesn't protect the pins themselves. Code the hook doesn't see could also change `signing_keys` in `.nodrail/connect.json`, as it could remove the hook. Unlike a forged time, that stays: `nodrail plan` and `nodrail status` show the file as changed, and so does git where it is committed.

A server that signs nothing (an older one, or a self-hosted one without `SIGNING_SECRETS_KEY`) leaves two cases. A project that pins no key works as before, and `plan` says that a local file decides. A project that already pins one keeps it, and every connected call waits for the server in an outage.

**Changing the key.** A workspace admin does it over the API, with a token that has `workspace:settings`:

1. `POST /api/v1/signing-keys` makes the next key. It signs nothing yet.
2. Run `nodrail apply` on each project's machines, which pins both keys.
3. `POST /api/v1/signing-keys/<id>/activate` signs with the next key from then on, and retires the old one for good. A project that didn't apply in between has its calls blocked until it does.
4. Run `nodrail apply` again, which unpins the old key.

`DELETE /api/v1/signing-keys/<id>` gives up a next key before it signs, and `GET /api/v1/signing-keys` lists both. Each change is in Activity. If a key may have leaked, do all four steps at once: until a project unpins it, an answer signed with it still counts there. Archiving the workspace retires its keys.

## Commands

- `nodrail connect <url> --workspace <slug> --environment <slug>`: write `connect`, sign in, lock and plan. `--watch` sets `enforce: watch`.
- `nodrail connect --local [--watch]`: `decide: local`, no server; without `--watch`, `enforce: on`.
- `nodrail import --watch`: a new `nodrail.yaml` already in audit mode.
- `nodrail runs audit [--since 24h|7d|30d] [--json]`: what audit mode would have denied, by rule, with which calls, what went ahead while the control plane couldn't answer, and how long calls waited for a [run limit's](run-limits.md#is-the-wait-long-enough) slot.
- `nodrail login --url <url>`: sign in for management commands; `--token-stdin` for CI.
- `nodrail apply`: publish and enroll this machine. `nodrail status`: the last connected policy check, and the last call that went ahead without an answer.

## See also

- [Connect to Nodrail](../playbooks.md#connect-to-nodrail), [Upgrade to connect](../cli.md#upgrade-to-connect).
- [How Nodrail works](../concepts.md#what-nodrail-is-made-of): what runs on the machine and what on the server.
