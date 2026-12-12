# Roadmap: audit mode, failure policy, gates on history, admission

**What is built.** M0 to M4 are built and merged, except the parts listed here. Each is also marked "Not built yet" where it is described.

- The control plane doesn't decide a gate on a saved query (feature `gate.query`). Each machine's hook decides it (M3a).
- The control plane doesn't read evidence about a key, by age or by count (feature `evidence.keyed`), so such a gate can't ask for `externally-verified` (M3b).
- The control plane doesn't count calls for a run limit (feature `limit.calls`) or answer with `retry_after` (feature `limit.retry_after`). A limit with `count: calls` works only on a hook without a control plane (M4a, M4c).
- `run.unreachable` records stay on the machine; they aren't sent once the control plane answers again (M2).
- The control plane doesn't sign its "not stopped, not paused" answers (M2).

Two performance targets are missed: the hook's time while the control plane can't answer (M2, item 1) and the cost of a run limit (M4, item 4). The measured times are beside each.

This roadmap comes from dogfooding Nodrail on a large multi-agent setup (many agents, a plugin, custom hooks and a run orchestrator), the proposal that came out of it, and an independent review of that proposal, checked against `@nodrail/sdk` 0.16.1 and `@nodrail/cli` 0.13.2. The previous roadmap, now built, is [roadmap-2026-11.md](roadmap-2026-11.md). Every new public field is justified against [declare-anything.md](declare-anything.md).

## Verdict

The direction is right: a control plane with a small number of decision points, and no kind registry yet. The altitude should go one step lower than the proposal. Three of its four building blocks already exist as primitives, and the roadmap should extend them instead of adding `facts`, `admit` and `mode` beside them:

| Proposed                    | Already in the code                                                                                                          | What is really missing                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Project-level `mode: audit` | `connect.enforce: watch`, which works with `decide: local` and no server                                                     | Discoverability, and a faithful local record of what would have been denied                          |
| `facts` provider for gates  | Evidence (shapes, producer classes, verifiers), checks (locked commands), saved queries (`since`, `group_by`, `count`, keys) | A gate requirement on a query, freshness (`max_age`), and evidence about a key instead of a revision |
| `admit` provider with wait  | Run limits with leases, deny naming the holder, `mode: warn`                                                                 | Counting calls (not only sessions), machine scope, an optional bounded wait                          |
| `observe`                   | `telemetry:` (OTLP spans to any receiver, queued, never blocking) and `notifications:` webhooks                              | Nothing for now                                                                                      |

No provider process needs to run inside the hook for M1 to M4. That removes the proposal's two largest risks (latency in the hook path, provider trust) from the near-term plan, and it keeps every new field inside an existing primitive of `docs/design/declare-anything.md`.

## 1. What the review found in the code

1. **Local watch mode exists, but its ledger record is thin and partly wrong.**
   - A watched denial is written as a plain `action` with `outcome: deny` (`packages/sdk/src/run-calls.ts`). The ledger doesn't say it was watched, which rule denied it, or why. `would_deny` exists only in telemetry (`packages/sdk/src/hook-telemetry.ts`).
   - `nodrail policy runs show` prints `agent tool operation: deny` and nothing more (`packages/sdk/src/runs-cli.ts`).
   - A watched denial that went ahead is recorded with `change: false`, because `ahead` is computed from the policy outcome (`packages/sdk/src/run-hook.ts`). The call did run. Gates that use `since` then see no change where there was one, and budgets reserve nothing. Audit data from a watched run under-reports what enforcement would later see.
2. **The proposal's acceptance "zero blocked calls" contradicts a deliberate design.** In watch mode the setup guard still denies writes to the hook's own files (`packages/sdk/src/hook-decide-call.ts`; `packages/sdk/src/local-hook.ts`). That must stay. The acceptance should read "zero calls blocked by policy".
3. **Per-entry warn modes already exist**: `run_limit.mode: warn` (`packages/sdk/src/coordination-rules.ts`), budget `warn_at`. An engine-wide mode plus these is enough; no third mechanism is needed.
4. **`--unmatched allow` exists** on the hook (`packages/sdk/src/hook-evaluate.ts`; `packages/sdk/src/hook-setup.ts`), which leaves calls no rule covers to the host. It is the other half of a brownfield start, and it has no place in `nodrail.yaml`.
5. **Hook time limits are not uniform.** Copilot's hook is installed with `timeoutSec: 20` (`packages/cli/src/setup/copilot.ts`). The Claude Code and Codex hooks are installed with no timeout, so the host default applies. `docs/design/roadmap-2026-11.md` states a 25 s host deadline and a 5 s run lock (`LOCK_WAIT_MS`, `packages/sdk/src/ledger.ts`). The proposal's `wait: ≤60s` doesn't fit Copilot as installed today.
6. **The ledger's `action` event is strict** (`packages/sdk/src/runs.ts`), and readers refuse a known type that doesn't parse (`packages/sdk/src/ledger.ts`). A new field on `action` makes an older nodrail in another worktree of the same clone fail closed. New records must be new `run.*` types (skipped by older readers) and must decide nothing.
7. **The server also evaluates gates** for connected and plugin-only hosts (`packages/cli/docs/objects/gates.md`). Any new requirement form needs a server implementation or a capability check at publish time.

---

## 2. Assessment of the proposed altitude

### 2.1 Audit mode as an engine-wide property: agree, already built

Keep `connect.enforce` as the one field. A second top-level `mode:` would be a noun beside an existing one, which rule 2 of declare-anything forbids. What is missing is fidelity and tooling (M1).

### 2.2 `on_error` per entry: agree with the need, narrow the scope

The 3-second access check answers three things at once: paused agents, stopped runs, shared run limits (`packages/cli/docs/objects/connect.md`). They don't deserve the same failure policy.

- **A stop or a pause must never fail open.** They are the kill switch. An agent that can make the server unreachable (a firewall rule, a hosts entry, a proxy variable) would disarm it.
- **Shared limits, shared budgets and server-held evidence** are where a team may accept "go ahead when the server can't answer".

So the field belongs on the entries whose count the server holds, not on the connection. The proposal's third value, `warn`, is `allow` with a message; the hook should always print that message, so two values are enough.

The acceptance "p95 under 150 ms with the server unreachable" can't be met by a per-call timeout alone: a black-holed connection costs the full timeout each call. It needs a short-lived "unreachable" marker beside the capability cache (`~/.nodrail`, already protected from the agent: `packages/sdk/src/rules-guard.ts`).

### 2.3 `facts`: disagree with a new noun and with providers in the hook path

The proposal's example, "reviewer SHIP within 7d, count ≥ 1, per key", is two existing primitives joined:

- **History across runs is a Read.** A saved query already filters by agent, receipt fields and keys, over a window, and counts. A gate should be able to require one.
- **A verdict from another system is Evidence.** It already has shapes, three authority classes, a pinned producer and a verifier model. It lacks freshness by time and a subject other than the revision.

The proposal left open whether facts should reuse evidence or be a sibling. Reuse it. A sibling would be the second type system the review itself warns about.

On providers: the proposal wants a locked command or HTTP provider called from the gate, with a cache and a timeout. The existing pattern is better and needs no hook-path spawn. A gate denies and says which check would satisfy it. The agent calls `nodrail_run_check`, or a job or a person runs it. The gate opens on retry. That is deny-and-retry, as everywhere else in the product. It also settles authority honestly:

- a command on the agent's machine is `runtime-observed`, never more;
- a fact with real authority comes through the server's verifiers, where the agent can't touch it and no credential for the other system sits on a laptop.

"Rebuild the built-in receipt lookup on the same interface" should be dropped. It rewrites the most security-sensitive read in the engine for no user-visible gain.

### 2.4 `admit` with a bounded wait: agree, with a tighter bound and a different mechanism

**R398.** The letter of R398 is "nothing waits for a person". A wait for a slot that another process holds, with a fixed bound and a deny at the end, doesn't wait for a person. The hook already waits for machines: 5 s for the run lock, 3 s for the server. So there is no conflict with R398 itself. There is a conflict with two broader sentences that need amending in the same PR: `docs/design/roadmap-2026-11.md` ("Nothing blocks waiting for anything") and `packages/cli/docs/objects/run-limits.md` ("nothing waits").

**The bound.** 60 s doesn't fit. Use a cap that fits the tightest installed host limit minus the other waits. With Copilot at 20 s, the run lock at 5 s and the server check at 3 s, that is about 10 s. Raise it per host only after measuring.

**The mechanism.** Three constraints the proposal doesn't state:

1. The wait must happen outside the run lock, and the decision must be retaken inside it. Otherwise one waiting call stalls every other hook event of its run. `decideCall` already has this prepare-then-decide split (`packages/sdk/src/hook-decide-call.ts`).
2. The proposal's example slot covers commands (`jest`, `vitest`). Today's limits count runs, sessions and dispatches, not calls. "Run limits become the default admit provider" hides a new count. A call-scoped lease is taken at `PreToolUse` and given back at `PostToolUse` or `PostToolUseFailure`. Codex has no failure event and reports nothing for some calls (`packages/cli/docs/budgets.md`), and background shell calls have no end event at all, so there the lease ends only by its time limit. This must be stated per host, and a limit that can't be counted on a host must be refused by `plan`, as limits are today.
3. In connected mode the server must not hold the request open. It answers with `retry_after`, and the client polls inside its own bound.

**Daemon.** Not needed. A lease store per machine is the existing store (`packages/sdk/src/lease-store.ts`) in `~/.nodrail/` instead of `.git/nodrail/`. The setup guard already protects that folder. Environment scope stays with the server, where it is today.

**Is the wait worth it?** It is the least certain piece. A deny with "held by run X, free in about N s" already works with every agent. Ship call counting and machine scope first, measure how agents handle the deny, and add `wait` only if the retries are wasteful. It is a separate, optional step in M4.

### 2.5 No kind registry until two providers exist: agree, and add a stricter gate

"Two independently written providers" is necessary but not sufficient. See the gates in M6.

### 2.6 Security and compatibility across the plan

- **The hook stays fail-closed.** Every new field defaults to today's behaviour. Fail-open is opt-in, per entry, in a locked file, and shown by `plan` as a permission change.
- **The setup guard holds in watch mode.** No milestone changes that.
- **Engine level.** The engine is at 8 (`packages/sdk/src/rules-file.ts`). Each new rule-file field needs `required_engine_version: 9` or higher in its file, so an older nodrail refuses the policy instead of ignoring the field. The lock's `engine` is derived from the policy (`packages/cli/src/project/lockfile.ts`); the lock format (`lock: 2`) doesn't change.
- **Ledger.** New records are `run.*` types that decide nothing. `action` is not extended.
- **Protocol.** Each thing the server must read is a new name in `CONTROL_PLANE_FEATURES` (`packages/sdk/src/protocol.ts`). `apply` refuses to publish a policy that uses a feature the server doesn't answer, instead of stripping a field that changes a decision. `forServer` stripping stays for record-only fields.

---

## 3. Roadmap

Order: M0 in parallel with everything. M1 → M2 → M3 → M4 are independent enough to stack. M5 and later are gated.

### M0. Cheap fixes (parallel, one PR each)

| #    | Fix                                                                                                                         | Surface         | Files                                                                                                         | Size |
| ---- | --------------------------------------------------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------- | ---- |
| 0.1  | `nodrail <sub> --help` prints that command's usage                                                                          | none            | `packages/cli/src/cli.ts`, `packages/cli/src/help.ts`                                                         | S    |
| 0.2  | `cli.md` plan table lists every hook event `apply` installs, per host                                                       | docs            | `packages/cli/docs/cli.md`; add a per-host capability matrix to `packages/cli/docs/compatibility.md`          | S    |
| 0.3  | SDK doc links work from the installed package                                                                               | docs, build     | Rewrite `../../../sdk/docs/…` to absolute site URLs at build, plus a link check in CI over the packed tarball | S    |
| 0.4  | Document local audit mode where people look for it                                                                          | docs            | `packages/cli/docs/objects/connect.md`, `concepts.md`, `playbooks.md`, getting started                        | S    |
| 0.5  | Stability tiers: define `stable`, `preview`, `grammar only`; mark each object and command                                   | docs            | `packages/cli/docs/objects/README.md`, each object page, `help.ts`                                            | S    |
| 0.6  | `nodrail login` warns when the stored token has no expiry or holds admin scopes; `nodrail status` shows the expiry, offline | CLI text        | `packages/cli/src/commands/auth.ts`, `status.ts`                                                              | S    |
| 0.7  | `nodrail contracts test --cases <file>` over the existing `compileContracts({ cases })`                                     | one CLI command | `packages/cli/src/commands/contracts.ts`                                                                      | S    |
| 0.8  | `plan` warns when two declared agent names normalise to the same name                                                       | none            | `packages/sdk/src/names.ts`, `packages/sdk/src/project-agents.ts`                                             | S    |
| 0.9  | Remote MCP connections                                                                                                      | see below       |                                                                                                               | M    |
| 0.10 | Plugin import                                                                                                               | see below       |                                                                                                               | M    |

**0.9 Remote MCP connections.**

- Surface: `connections.<name>.url` (https only) as the alternative to `command`, and `connections.<name>.headers.<name>` taking the same secret references as `env`. Extends the connection adapter (rule 3); no new primitive.
- Files: `packages/sdk/src/connections.ts`, `packages/cli/src/setup/connections.ts`, the Claude Code and Codex writers, `packages/cli/src/import/` (stop listing remote servers under "Can't carry over").
- Security: the URL is locked. Header values are references, never written. `plan` shows a new remote server as a permission change. The hook judges calls by server and operation as today. OAuth stays with the host: `sign_in: host` has the host connect and sign in itself, on Claude Code and Codex (not on Copilot yet). Nodrail then neither holds the host to the URL nor checks the server's tools, and `policy lock` says so.
- Compatibility: additive; a file using `url` needs engine level 9, and one using `sign_in` level 13.
- Tests and e2e: Claude Code on a scratch repo calls a declared operation of a local HTTPS MCP stub (allowed), then an undeclared one (denied). Same on Codex.
- Docs: `objects/connections.md`, `import.md`.
- Open question: Copilot's support for remote servers.

**0.10 Plugin import.**

- Surface: `nodrail import --plugin <folder>`. It reads a Claude Code plugin's agents, skills and MCP servers into Agent resources, skills and `plugins:`. Hooks inside a plugin are listed under "Can't carry over" with a note that they keep running beside Nodrail's hook. A skill that has hooks, `allowed-tools` or commands of its own is copied only when the person names it with `--allow-skill`.
- Files: `packages/cli/src/import/discover.ts`, `sources.ts`, `plan.ts`.
- Out: `permissionMode` and `maxTurns` stay uncarried until an owner decision gives them a place in the Agent resource.
- e2e: import a scratch plugin with two agents, one skill and one MCP server; `plan` is clean; `apply` then `destroy` restores every file, byte for byte.
- As built: a skill no agent preloads is copied to `.claude/skills/`, as uninstalling the plugin would take it away.

**Telemetry identity.** A host sends `user.email` with its telemetry; Nodrail discards it on arrival. See decision 5.

---

### M1. Audit mode that tells the truth

**Goal.** A team with existing hooks, plugins and MCP servers turns Nodrail on without blocking anything, and after a day reads exactly which calls enforcement would have denied and why.

**User-visible outcome.**

- `nodrail import --watch` (and `nodrail connect --local --watch`) writes `connect: { decide: local, enforce: watch }`.
- `nodrail runs audit [--since 7d]` lists every would-deny, grouped by rule, with counts, the agent, and the reason. `--json` for tools.
- `nodrail plan` on a watched project says how many calls the current policy would have denied in the window.

**Surface.**

- `nodrail.yaml`: none. `connect.enforce` is reused.
- CLI: `runs audit`; the `--watch` flags.
- Ledger: one new record type, `run.watched`: the call's key, the rule or gate id, the reason class (`rule`, `gate`, `budget`, `guard`, `limit`, `unmatched`). It decides nothing, so it is safe as a skippable `run.*` type.
- Behaviour fix: a watched call that went ahead is recorded with `change` as it really was, and reserves its budgets, so later gates and budgets see the real history.
- Declare-anything: no new primitive. The audit list is a Read over the ledger.

**Files.** `packages/sdk/src/run-hook.ts` (`wentAhead`), `run-calls.ts`, `runs.ts` (event union), `runs-cli.ts`, `hook-decide-call.ts`; `packages/cli/src/commands/import.ts`, `connect.ts`, `read.ts`; `docs/design/surface.json`.

**Migration and compatibility.** Additive. An older nodrail reading the same clone skips `run.watched`. The `change` fix alters what a watched run records from this version on; say so in the changelog. No engine level bump.

**Security.**

- Watch mode is in the lock; the hook already refuses a connection file whose mode differs from the lock (`packages/sdk/src/hook-connection.ts`). An agent can't switch itself to watch.
- The setup guard still denies in watch mode. Keep the test that proves it.
- `plan --require-active` keeps failing on a watched project (`packages/cli/src/setup/enforced.ts`), so CI can't mistake watch for enforcement.

**Tests.** Unit: `run.watched` written once per would-deny; `change` true for a watched edit; an older reader skips the record. Integration: the existing watch tests extended to `decide: local`.

**e2e acceptance** (scratch repo, real hosts, no server, then repeated against a self-hosted server with `decide: cloud`):

1. A repo with its own `PreToolUse` hook, one plugin with a skill and an MCP server, and a default-deny policy. In watch mode a Claude Code session edits a file, runs a shell command, calls the MCP tool and loads the skill. Zero calls are blocked by policy. `runs audit` lists each one with its rule.
2. In the same session the agent tries to edit `.claude/settings.json`. It is denied.
3. A gate "review before push" with `since: [dev]`: dev edits, push is attempted. `runs audit` shows the gate would have held. Switching to `enforce: on` and repeating gives a real deny with the same reason.
4. The same three on Codex.

**Docs.** `objects/connect.md`, `concepts.md`, `playbooks.md` (a "bring Nodrail to an existing repo" playbook), `sdk/docs/runs.md`, the site's getting-started page.

**Size.** M.

**Risks and open questions.** Whether `enforce` should also be settable without a `connect:` block (Decision 1).

---

### M2. Failure policy for connected projects

**Goal.** A network blip doesn't stop every agent, and the kill switch still can't be disarmed by cutting the network.

**User-visible outcome.** A team marks the shared limits and budgets it is willing to skip when the server can't answer. Everything else still blocks. `nodrail status` says when the hook last went ahead without the server.

**Surface.**

- Rule file, on a shared `run_limit` and a shared `budget`: `unreachable: allow` (without it, the call is denied). Path locks and gate requirements don't take it: they always block. It extends the Limit and Budget primitives with a field of the same family as `missing` and `mode`. No field name or value carries a team's meaning.
- Not configurable: stops and pauses. When the server can't answer, the hook uses the last verified answer for at most 30 s, then blocks.
- Engine level 11.
- Ledger: `run.unreachable` record (which entry went ahead unanswered).
- Protocol: none. This is client behaviour.

**Files.** `packages/sdk/src/hook-access.ts`, `coordination-rules.ts`, `compile-coordination.ts`, `budgets.ts`, `hook-budget-standing.ts`, `evidence-remote.ts`, `hook-policy-status.ts`; a breaker file beside `capabilities.json` (`packages/sdk/src/capabilities.ts`); `packages/cli/src/commands/status.ts`; the permission-change renderer (`packages/sdk/src/permission-changes.ts`).

**Migration and compatibility.** Default is today's behaviour. A policy using the field asks for engine 11, so older hooks refuse it rather than ignore it.

**Security.**

- `plan` shows every `unreachable: allow` as a permission change.
- The breaker file lives under `~/.nodrail`, which the setup guard protects. It holds only "unreachable until T", with T at most 30 s ahead, so a stale or forged file can't hold the hook open.
- State the residual risk in the docs: an agent that can cut the network gets past exactly the entries marked `allow`, and nothing else.

**Tests.** Unit: each entry kind with the server refused, timed out and black-holed. Breaker: opens after one timeout, closes after its time or one success.

**e2e acceptance** (self-hosted server, two machines or two home folders):

1. A shared run limit with `unreachable: allow` and a shared budget without it. Stop the server. A call under the limit goes ahead; p95 hook overhead over 50 calls is under 150 ms after the first. A call under the budget is denied.

   **Measured: missed.** The installed Claude Code hook, driven with its events, on a laptop in use (load 3.4 to 4.8), p95 over 50 calls after the first. The second column is with [#121](https://github.com/Nodrail/nodrail/pull/121), merged since.

   | Control plane      | Whole hook | With #121 |
   | ------------------ | ---------- | --------- |
   | Connection refused | 207 ms     | 163 ms    |
   | Black hole         | 522 ms     | 472 ms    |

   With the connection refused, that p95 is 71 ms above the median of the same hook with no server (48 ms with #121). A black hole can't reach 150 ms: each call still asks whether the run is stopped, and waits up to 300 ms for the answer. Not asking would let a stopped run go on.

   **Deferred:** this target is left to a later optimisation pass. The #121 figures come from that PR's first version.

2. Stop a run in the console, then cut the network. The run's next call is denied.
3. Start the server again. The next call asks it within the breaker's time.

**Docs.** `objects/connect.md`, `run-limits.md`, `budgets.md`, `path-locks.md`, `gates.md`, `sdk/docs/security-model.md`.

**Size.** M.

**Not built yet (follow-ups from the review of #108).**

- Server-signed clear answers: the access reply carries a signed "not stopped, not paused at T" for the run and agent, and the hook keeps that, not its own stamp, so code the agent runs can't forge the grace during an outage. Until then the docs state it.
- Spool `run.unreachable` records and send them to the control plane once it answers again, so the console shows calls that went ahead uncounted, not only this machine's `nodrail runs audit`.

**Risks and open questions.** The grace for stops and pauses (Decision 3). Whether path locks may ever fail open: recommended no, since two agents then edit the same files; allow the field only on limits and budgets in the first PR.

---

### M3. Gates on history and on fresh external evidence

Two PRs, either order.

#### M3a. A gate requirement on a saved query

**Goal.** "The reviewer said ship for this issue in the last 7 days" is a gate, with no custom hook.

**Surface.**

- Rule file: `requires: [{ query: <name>, per: key.<name>, where: { count: { min: 1 } } }]`. `query` names a declared query. `per` binds the query's key filter to the current run's value of that key. `where` tests the query's measures.
- Authority is fixed at `agent-reported`: the query reads receipts. The docs and `contracts explain` say so.
- Engine level 10.
- Protocol: feature `gate.query`. `apply` refuses to publish to a server without it. **Not built yet:** no server lists it, so each machine's hook decides the gate.
- Declare-anything: Gate gains one more thing it can require, and that thing is the existing Read primitive. No field name or verdict word is built in.

**Files.** `packages/sdk/src/policy-schema.ts`, `compile-runs.ts`, `step-query.ts` (a bounded, indexed read), `simulator.ts`, `run-hook.ts`; `apps/web/src/server/modules/steps` and `runtime` for the server side (not built yet); `packages/cli/src/contracts/explain.ts`.

**Migration and compatibility.** Additive at engine 10.

**Security.**

- The requirement reads other runs' ledgers in `.git/nodrail/runs/`, which the guard already protects.
- A hole in any ledger file the query must read means unmet, as for a run's own history.
- Cost: the hook reads only runs inside the window, through a per-clone index written under the run lock. Budget: under 50 ms at 1,000 runs. `plan` refuses a window over the existing 90-day cap.

**Tests.** `policy test --cases` gains a `history:` list of runs. Cases: met, too old, wrong key, wrong verdict, count below the minimum.

**e2e acceptance.** Scratch repo with a key `issue` from the branch. Session 1 on branch `ENG-1`: the reviewer subagent returns `ship`. Session 2, a new run on the same branch: `git push` is allowed. Session 3 on `ENG-2`: denied, and the reason names the query and the key. Repeat on Codex. Repeat connected, with the server answering (not built yet).

**Size.** M.

#### M3b. Fresh evidence about a key

**Goal.** "System X says this issue is approved, checked in the last hour" is a gate.

**Surface.**

- `evidence.<name>.subject: key.<name>` (beside `revision` and `none`): each result is about one value of a declared key.
- `checks.<name>.subject: none`: run the command without a copy of the work; it receives the run's key values as environment variables.
- Gate: `requires[].max_age: <window>` on an evidence requirement, and `requires[].subject: key.<name>`.
- Engine level 10. Protocol feature `evidence.keyed` for the server's evidence status route. **Not built yet:** these gates read this machine's evidence only, so they accept `runtime-observed` at most.
- Declare-anything: Shape, Source, Key and Gate each gain a value in an existing field. The command is a Source. A provider registry is not involved.

**Files.** `packages/sdk/src/evidence.ts`, `run-evidence.ts`, `compile-evidence.ts`, `project-manifest.ts` (`declaredChecks`), `packages/cli/src/mcp/check-tools.ts`, `commands/evidence.ts`, `evidence-submit.ts`; `apps/web/src/server/modules/evidence` (not built yet).

**Migration and compatibility.** Additive at engine 10. The evidence file format gains a subject kind; older readers of the same clone must treat an unknown subject kind as "not about this", which they do by digest mismatch. Verify with a test before shipping.

**Security.**

- The check's command is in the locked `nodrail.yaml`. The agent supplies only its name.
- A local check is `runtime-observed`. A gate that must hold against the agent asks for `externally-verified`, which only the server's verifiers give.
- The command runs outside the hook, so a slow or dead system can't block a session. The gate simply stays unmet, and the reason names the check.
- A check with `subject: none` runs as the person, with what their account can reach, in a copy of the work. `policy lock` shows it as a permission change. `plan` prints how to give the host the check tool, which `apply` doesn't set up.

**e2e acceptance.** A stub "approval service" on localhost. The check `approval` queries it for the run's issue. Push is denied with "no approval for ENG-1 newer than 1h; run check approval". The agent calls `nodrail_run_check approval`; the push is allowed. Kill the stub: the check records `missing` and the gate stays shut. Wait past `max_age` (set to 1 minute for the test): shut again. Connected variant (not built yet): CI submits the same evidence with a verifier, and the gate asks for `externally-verified`.

**Docs.** `objects/gates.md`, `evidence.md`, `checks.md`, `queries.md`, `keys.md`, `recipes.md` (both recipes from the proposal, generic), `sdk/docs/contracts.md`.

**Size.** M to L.

**Risks and open questions.** Whether the hook should ever run a check itself on an unmet gate. Recommended no (Decision 4).

---

### M4. Admission: count calls, machine scope, then an optional bounded wait

Three PRs in order. Stop after the second if the numbers say so.

#### M4a. A limit that counts calls

**Surface.** `run_limit.count: calls`, with the rule matcher fields (`tool`, `operation`, `command`, `resource`) saying which calls hold a slot. Held from the call's start to its outcome. `plan` refuses it on a host that reports no outcome for that kind of call, and says which.
**Engine level** 12. **Protocol** feature `limit.calls`. **Not built yet** on the server: only a hook without a control plane counts calls, and a project connected with `decide: cloud` can't use such a limit.
**Declare-anything.** The Limit primitive already says "what to count"; this is one more value, and the matcher is the rule's own.
**Files.** `packages/sdk/src/coordination-rules.ts`, `compile-coordination.ts`, `hook-run-limit.ts`, `lease-store.ts`, `run-lifecycle.ts`; `apps/web/src/server/modules/coordination`.
**Size.** M.

#### M4b. Machine scope

**Surface.** `run_limit.across: machine`. Leases in `~/.nodrail/leases/<project id>.json`, same store, same lock.
**Security.** The folder is already protected by the setup guard. Values and session ids are digests, as today. `nodrail leases list --machine`.
**Compatibility.** A connected project counts `machine` locally and everything else on the server.
**Size.** S.

#### M4c. Bounded wait (only if M4a and M4b show wasteful retries)

**Surface.** `run_limit.wait: <seconds>`, 1 to the cap (10 s to start). When full, the hook polls the lease store outside the run lock until a slot frees or the time ends, then decides inside the lock. At the end it denies with the holder and `retry_after`. Connected: the server's answer carries `retry_after` (feature `limit.retry_after`); the client polls. **Not built yet:** only a limit this machine counts can wait.
**Per host.** `plan` refuses a `wait` larger than the host's installed hook limit minus 8 s, and `apply` sets an explicit timeout on the Claude Code and Codex hooks so the number is known rather than assumed.
**Docs to amend.** `docs/design/roadmap-2026-11.md` and `objects/run-limits.md`: "Nothing waits for a person. A limit may hold a call for a declared number of seconds while another call holds its slot."
**Size.** M.

**e2e acceptance for M4** (one machine, two clones, three sessions, no server):

1. `count: calls`, `command: { list: [heavy] }` where `heavy` is a 30 s script, `max_active_runs: 2`, `across: machine`. Three Claude Code sessions run it at once. Two run. The third is denied, naming a holder. Retried after one ends, it runs.
2. Kill a holder's process mid-call. Its lease ends at its time limit, and `nodrail leases list --machine` shows it until then.
3. With `wait: 10` and a 5 s script: the third proceeds within 10 s with no deny.
4. No contention: p95 hook time over 200 calls is within 5 ms of the M1 baseline.

   **Measured: missed.** The installed Claude Code hook, driven with its events, on a laptop in use (load 3.3 to 6.2), against the same policy without the limit: p95 is 62 ms more, and 18 ms more with [#121](https://github.com/Nodrail/nodrail/pull/121), merged since. Against a policy that already keeps a run history, the limit adds 3 ms with #121.

   **Deferred:** this target is left to a later optimisation pass. The #121 figures come from that PR's first version.

5. Codex: the same limit; the lease of a call Codex reports no outcome for ends by time limit, and `plan` says so in advance.
6. Connected (not built yet): the same with `across: environment` on a self-hosted server and two machines.

**Docs.** `objects/run-limits.md`, `concepts.md` ("Where state is kept"), `compatibility.md`, `recipes.md` ("a mutex for heavy jobs").

**Risks and open questions.** Fairness: polling gives no order. Accept that for 10 s waits; real queuing belongs to `job run`. Long silent calls (a session lease lasts 10 minutes after its last heartbeat): a call-scoped lease lasts as long as its call, which fixes the case the proposal describes for calls. For sessions, renew the session's lease while one of its calls is open.

---

### M5. External authority through the server (gated)

**Goal.** A fact from another system that holds against the agent, without CI in the middle.

**Start only when** at least one team has M3b in use and asks for `externally-verified` from a system that isn't GitHub Actions.

**Surface.** A second verifier type in the console: a signed webhook the other system calls, or an HTTPS lookup the server makes, mapped to a declared evidence. No `nodrail.yaml` change: `producers: [{ class: externally-verified, verifier: <name> }]` already exists. **Files.** `apps/web/src/server/modules/evidence`, the verifier settings UI, OpenAPI. **Security.** The other system's credential lives on the server. The payload is validated against the evidence's pinned shape, and only declared, `share: cloud` fields are stored. **e2e.** A stub system posts a signed approval; a gate asking `externally-verified` opens on a laptop; a forged signature is refused. **Size.** M.

---

### M6. Provider contract v0 (gated)

This is the first point at which a process other than Nodrail takes part in a decision.

**Gates. All must hold:**

1. M1 to M4 are released and at least two teams use M3 or M4 in enforcement, not watch.
2. There are two written requests that the recipes can't meet, each with the reason. "A check plus a gate is too slow" needs a measurement.
3. Two implementations exist that were written by different people against a draft contract, and both pass one conformance suite.
4. The measured hook budget leaves room: p95 with one provider call stays under 300 ms on Claude Code and Codex.

**Shape if it opens.**

- One protocol first: a command, JSON on stdin and stdout, one request per process. HTTP only from the server side (M5), never from the hook.
- Two roles only: a Source that answers a declared evidence (`facts`), and a Limit counter (`admit`). `observe` stays OTLP and webhooks.
- Declared on the object it serves (`evidence.<name>.producers[].command`, `run_limit.counter.command`), with `timeout_ms`, `ttl`, and `unreachable` from M2. No `kinds:` key.
- Locked, listed in `.nodrail/protected.txt`, shown by `plan` as a permission change, given a minimal payload built from declared `share` fields.
- Authority is capped at `runtime-observed`.
- One version number for the contract, carried in the request.

**Size.** L.

---

### M7. Kind registry and the long-term vision (gated)

**Gates. All must hold:**

1. M6 is released and two providers not written by the maintainers are in use.
2. At least two of those providers need a declaration that no existing object can carry. If each fits under `evidence`, `run_limit`, `connections` or `jobs`, the registry isn't needed.
3. The provider contract has gone one minor release without a breaking change.

**Then, in order:**

- **Kinds as shapes.** A kind's schema is a shape. A resource of that kind is a value validated by the shape engine. No second type system.
- **Environment bindings.** One declaration, a different provider per environment. Until then, an `imports` overlay per environment.
- **Experiments.** A job with `runs_on: command` over a saved query of past runs, scored with checks, outcomes and spend. It needs no kind if jobs gain a corpus input, which they nearly have (`run.inputs`).

---

## 4. Out of scope

- An LLM router or orchestrator, a vector store, a CI system, a sandbox.
- A daemon on developer machines.
- Queuing work. A limit may hold a call for seconds; queues belong to whatever launches jobs.
- An approval or `ask` outcome inside Nodrail. Human review stays in GitHub.
- Normalising events across hosts beyond what adapters do today. Publish the per-host capability matrix instead (M0.2).
- `context`, `tools`, `run` and `reconcile` extension points. They are skills, connections, jobs and `plan`.
- Rebuilding the receipt lookup behind a provider interface.
- A redesign of CLI tokens beyond the warning in M0.6.

## 5. Decisions put to the maintainers

1. **Where audit mode is declared.** Keep `connect.enforce` as the only field, or add a top-level `enforce:` that works without a `connect:` block.
   Recommendation: keep `connect.enforce`. One field, no migration. Fix discoverability with `import --watch` and the docs. Revisit only if users keep missing it.
2. **Whether a hook may wait for a slot at all, and the cap.**
   Recommendation: yes, opt-in per limit, capped at 10 s, shipped last (M4c) and only if M4a and M4b show wasteful retries. Amend the two "nothing waits" sentences to "nothing waits for a person".
3. **What may fail open when the server can't answer.**
   Recommendation: shared run limits and shared budgets only, per entry. Never stops, pauses or path locks. Stops and pauses use the last verified answer for at most 60 s, then block. (Built with 30 s.)
4. **Whether any provider process runs inside the hook before M6.**
   Recommendation: no. Facts arrive as evidence recorded by checks, CI or server verifiers, and gates deny and name the check. This is the main departure from the proposal's M2.
5. **Telemetry identity (`user.email`).** Stripping it before it leaves needs a local collector, which is a daemon, or a change in the host.
   Recommendation: don't build a collector. Keep discarding on arrival, document how a team points the host at its own OTel Collector with a delete-attribute rule in front of Nodrail, and ask the host vendor for a switch.
6. **Which objects are declared stable first** (M0.5).
   Recommendation: rules, receipt gates, the lock, `plan`, `apply`, `destroy`, and the hook on Claude Code. Everything connected stays preview until M2 ships.
7. **`permissionMode` and `maxTurns` on the Agent resource.** They are host-specific, so they would be adapter fields.
   Recommendation: carry `maxTurns` as a host-neutral `max_turns` where hosts support it; leave `permissionMode` uncarried, since Nodrail's rules are meant to replace it.

## 6. Decisions taken (2026-12-11)

All seven recommendations accepted, with these conditions:

1. **Audit mode stays in `connect.enforce`**, and must work with no server on a clone that has never connected (`decide: local, enforce: watch`). `plan` prints "audit mode available" when it finds hooks or plugins already in the repo. (M1)
2. **Hook wait:** opt-in, capped at 10 s, built last (M4c). After the cap: deny with a retry-after and name who holds the slot. Reword the two "nothing waits" docs to "nothing waits for a person".
3. **Fail open:** only shared limits and budgets may be set to allow when the server can't answer; stops, pauses and path locks always block. Every call let through this way is recorded in the ledger and shown by audit. (M2)
4. **No provider in the hook before M6**, on condition that gates can require evidence by history: `max_age`, `count >= N`, `per: key`, `since: <revision>` (M3). A deny names the exact command that produces the missing evidence.
5. **Telemetry email:** ship a copy-paste OpenTelemetry Collector config that strips it; telemetry.md says plainly that without it the email leaves the machine. (M0)
6. **Stable first:** rules, receipt gates, the lock, plan/apply/destroy, the Claude Code hook. Everything else is marked beta or preview in the docs and in `plan` output. (M0)
7. **Agent:** host-neutral `max_turns`; no `permissionMode`. `import` warns about every field it drops (permissionMode, hooks, MCP env), never silently. (M0)
