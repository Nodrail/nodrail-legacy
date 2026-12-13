# Server compatibility

Build both server images and the CLI, engine and agent plugins from the same
source revision. This checkout uses the `nodrail.com/v1alpha1` resource format
and the `/api/v1` control plane.

Before updating a fleet, verify that the intended host can publish or pull the
locked policy and report an allowed and a denied call to that server.

## Engine level 6 and the routes it needs

Rules files that use loop guards, run limits, path locks or telemetry budgets
ask for engine level 6 and compile to document version 5. Older engines and
hooks refuse such a policy instead of ignoring it. A connected hook at this
level also calls routes an older server doesn't have:

| Feature                     | Route the hook or CLI calls                                          |
| --------------------------- | -------------------------------------------------------------------- |
| Agent usage telemetry       | `POST /api/v1/otlp/v1/metrics`, `POST /api/v1/otlp/v1/logs`          |
| A loop guard stopping a run | `POST /api/v1/runtime/runs/stop`                                     |
| Run limits, stopped runs    | `GET /api/v1/runtime/access` with `run`, `session` and `event`       |
| Path locks and overlaps     | `POST /api/v1/runtime/touches`                                       |
| A change that never ran     | `POST /api/v1/runtime/touches/release`                               |
| Telemetry budgets           | `GET /api/v1/runtime/budgets/standing`                               |
| PR outcomes from CI         | `POST /api/v1/outcomes`                                              |
| A connected job's lifecycle | `POST /api/v1/runtime/runs/lifecycle`, `POST /api/v1/runs/lifecycle` |

Against a server without them, the hook can't tell where a telemetry budget
stands or whether a path lock is free, so it denies those calls with the
reason. A guard's stop the server refuses stays on the machine, where
`nodrail resume` lifts it. An older access check never answers a stopped
run or a full run limit, so neither holds until the server is upgraded, and
usage telemetry exports are refused, so runs show no measured cost. Upgrade
the server, and run its migrations, before applying a policy that uses level 6.

## Webhook notifications

A CLI from this revision publishes a revision's webhook `notifications`
only to a server that lists `notifications.webhook` in the `features` of
`GET /api/v1/rules/live`; to an older one it sends none, and `nodrail plan`
says so. Upgrade the server, run its migrations, and set
`WEBHOOK_SECRETS_KEY` before adding webhooks.

## Job inputs and agent revisions

A hook or CLI from this revision sends a finished step's agent `revision`
only to a server that lists `step.revision` in the `features` of
`GET /api/v1/runtime/capabilities`, and a job attempt's `inputs` only to one
that lists `run.inputs`; to an older one it sends neither, and Cloud can't
group steps by revision or show what a job read. A reported span's
`nodrail.agent.revision` is sent to any server; an older one drops it. Run
the `InputsAndRevisions` migration before upgrading the server.

## Calls that went ahead unanswered

A hook from this revision tells the server, once it answers again, the
calls it let by past entries marked `unreachable: allow`
(`POST /api/v1/runtime/runs/unanswered`), and the run's page lists them. It
does so only to a server that lists `run.unanswered` in the `features` of
`GET /api/v1/runtime/capabilities`.

- An older server is sent none, and nothing else changes: the calls are
  decided as before, and stay in the run's ledger, `nodrail runs audit` and
  `nodrail status` on the machine. Ones that went ahead before an upgrade
  and were already dropped from the queue aren't told later.
- An older hook tells this server none, so the run's page shows no such
  list.
- Run the `SharedLimitsAndSignedAnswers` migration before upgrading the
  server: it makes the table they are kept in.

## Reports the server refused

When the server refuses a step or a call a machine reported, for whatever
reason, it marks the run there. Reviews that began before the mark have to be
repeated before a gate counts them. The gate's explanation and the run's page
say when the report was refused and why. A report sent again marks its run
once.

- **Run the `RunGaps` migration before deploying this server.** On a database
  without it, every call the server decides in a run, under a policy with
  gates or budgets, fails with a 503, and so does the run's page. A report the
  server would refuse gets a 503 too, so it waits in the machine's queue with
  everything behind it. The migration only adds nullable columns to `runs`,
  and the server before it goes on serving on the new schema. Going up or down
  waits at most 3 seconds for the table, and then fails having changed
  nothing: run it again.
- **To roll back, redeploy the server before it and leave the schema.** That
  server neither sets nor reads marks. Reverting the migration forgets them.
- **Over the month's allowance,** steps and calls are refused, so the runs
  they belong to wait for new reviews, and those can be refused too until the
  allowance resets or is raised. Runs with nothing refused are as before.
- `GET /api/v1/runs/{id}` gains `refused`: the latest refused report's `at`
  and `code`, or `null`.

## Calls counted in their project's run

The plugin sends `count_only` with a call that runs in another repository than
its session's project only to a server that lists `action.count_only` in the
`features` of `GET /api/v1/runtime/capabilities`. An older one is asked only
whether the project's run is stopped, so the project's budgets don't count the
call. There is no migration.

## Engine level 13 and the tables it builds on

The `SharedLimitsAndSignedAnswers` migration adds `active_calls`,
`unanswered_calls` and `workspace_signing_keys`, and columns for evidence
about a key to `contract_events`, `evidence_bindings` and
`evidence_requirements`. It only adds, so it runs while the server before it
is still serving, and that server reads and writes as it did afterwards. Of
it, this server decides only [limits that count calls](#run-limits-that-count-calls),
from `active_calls`, and evidence about a key, from the columns. It also lists
`run.unanswered`, and decides nothing from `unanswered_calls`.

- **Run the migration before deploying this server.** Its retention and its
  coordination sweep read the new tables, and fail without them.
- **To roll back, redeploy the server before it and leave the schema.** It
  works on the new schema as it did on its own, with one exception: a policy
  that reads externally verified evidence by key, age or count (below).
- **Reverting the migration needs a maintenance window.** It runs in one
  transaction, which locks `contract_events`, the evidence tables and, at
  the end, `installations` and `workspaces` until it commits. It removes
  evidence about a key and the pins that read it, and leaves the older check
  on `contract_events` `NOT VALID`: it holds for every new row, and running
  the migration again replaces it.

An engine below level 13 refuses a rule file or a lock that asks for it, and
its hook then blocks every call: update the CLI and the hook on each machine
before locking a policy that uses the level.

## Gates on a saved query in a connected project

This server lists `gate.query` and answers
`GET /api/v1/runtime/queries/status` for a host's own credential
(`policy:read`): the count one requirement of the pinned policy reads, over
the steps the hosts of that project sent in that environment. In a project connected with `decide: cloud`, that count decides
the gate, and the hook's own run ledger no longer does.

| Hook                  | Server               | A gate on a saved query                                                                                                          |
| --------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| This revision         | This revision        | The server counts. Without its answer the gate holds, and the deny says why.                                                     |
| This revision         | Without `gate.query` | `apply`, `rules push` and the MCP `publish_rules` tool refuse to publish the policy. If it is already published, the gate holds. |
| `@nodrail/sdk` 0.17.0 | This revision        | The hook decides it from its own clone's ledger and doesn't say so, unless the file asks for engine level 13: then it blocks.    |

- **Put `required_engine_version: 13` in the file with the gate.** A hook
  from `@nodrail/sdk` 0.17.0 reads up to level 12, so it refuses the file and
  blocks every call until it is updated, instead of deciding the gate from its
  own machine's runs. `plan` and this server's preview warn while the file
  asks for less.
- **Update every machine's hook before you publish such a gate.** An older
  CLI publishes it to this server, since the server lists the feature.
- **A step that arrives late counts from when it finished.** To a server that
  lists `gate.query`, the hook sends how many seconds ago a step finished
  (`age` on `POST /api/v1/runtime/steps`), as it sends it. The server takes
  that from its own database's clock, so a step can only become older. When
  nobody knows the age, the step is kept with the time it arrived, marked
  `undated`, and is in no window. Findings are kept 90 days from the arrival,
  whatever the age. An older hook sends no age: its steps count from when they arrive. Runs and
  reports show the same earlier time.
- **The answer names its question.** It repeats the policy digest, gate,
  requirement and key value, and the hook takes no count that names another.
- **Revoked machines' steps still count** until they leave the query's window:
  a credential is also revoked when it is rotated.
- **When this server refused a report of a run, reviews have to be repeated**
  (`runs.unrecorded_seq`, migration `RunGaps`, which must run before this
  server). Only steps started after it count, in every run of the same key
  value in the project. `unrecorded` in the answer says how many were left
  out.
- **The key must be `share: cloud`.** The CLI from this revision refuses to
  publish a gate whose query reads a key or a receipt field that stays on
  each machine: the server never has it, so the gate could never be met.
- **To roll back the server,** take such gates out of the policy first. The
  server before this one doesn't count them, so the hook holds them.

### Verified evidence by key, age and count

This server lists `evidence.keyed`: it takes evidence about a key from a
verifier, and answers for a gate that requires `externally-verified` evidence
with `subject: key.<name>`, `max_age` or `count`.

- **Don't roll the server back past the `SharedLimitsAndSignedAnswers`
  migration while such a policy is live.** The server before it
  (`@nodrail/sdk` 0.17) doesn't read the columns that hold the key, the age
  and the count, so anything that asks it about such a requirement as about
  a revision would be told it is met by the latest evidence alone. Publish a
  policy without those requirements first. The server in between, with the
  migration and without the feature, answers none of them, so their gates
  stay closed.
- During a rolling deploy, a hook that reaches an older server finds the
  requirement unmet, and the deny says the control plane doesn't read it.
- `apply` refuses to publish such a policy to a server that doesn't list the
  feature.
- `GET /api/v1/evidence/status` and `GET /api/v1/runtime/evidence/status`
  take `feature=evidence.keyed` and, for a requirement about a key,
  `key_value` in place of `subject`. The answer then carries `feature`. Asked
  without it, such a requirement is `NOT_FOUND`, so a hook that doesn't read
  them is never told it is met. `reason_code` may be `too_few`, or
  `key_mismatch` when the latest result is from a job that may not speak for
  the value as the key is declared now. Questions and answers about any other
  requirement are as they were.
- `POST /api/v1/evidence` takes `subject: { key, value, project }` for
  evidence declared about a key, and may refuse with `key-mismatch`,
  `project-required` or `policy-unpublished`. The stored answer's `subject`
  is then `key.<name>`. A CLI from before this revision sends none, and is
  refused (`subject-mismatch`): update the CLI in CI too.
- Where a gate needs `externally-verified` evidence, `apply` also writes the
  workspace's id to `.nodrail/connect.json` (`workspace_id`), for the command
  a deny names. The hooks of 0.16.1 and 0.17.0 ignore it. A file without it
  still works, and gains it on the next `apply`.
- The control plane now runs a key's `branch:` expression, over the branch in
  a CI token's `ref`, and its `pattern`, over a value a job states. Both are
  the ones checked against the grammar when the policy was published.

## What a run's key and a step's keys are

A run's key is fixed once set, and a step counts for the key it was made
under. This server lists `step.keys`, and the migration `StepKeys` adds three
nullable columns to `run_steps` (`keys`, `arrived_at` and `undated`).

- **This changes how runs are grouped.** A run keeps the first value it was
  given of each key, where the server before this one kept the latest. Runs,
  sessions, spend, per-key run limits and steps all read that value. Values
  already stored stay as they are.
- **A finished step carries its own values** (`step_keys` on
  `POST /api/v1/runtime/steps`), written once: when a finish replaces one
  whose receipt couldn't be used, the step keeps only the values both name. A
  gate's count reads only those. `uncounted` in the answer says how many steps of that value's runs
  match the query and count for no value.

| Hook                  | Server              | Steps and gates per key                                                                                                                                     |
| --------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This revision         | This revision       | Each step counts for its own values.                                                                                                                        |
| This revision         | Without `step.keys` | The steps go without their values. If that server counts queries for gates, the hook holds a gate on a query per key and says to upgrade the server.        |
| `@nodrail/sdk` 0.17.0 | This revision       | The step is kept with no values: it counts for no gate per key. Reports and `runs query --source cloud` group it under its run's value, as they did before. |

- **Runs open during the upgrade whose key had changed** have two values: the
  machine reads the first, and this server keeps the last one it was sent.
  The steps such a run finishes after the upgrade count for neither, and
  neither do its earlier ones, so a gate on the key holds. Start a new
  session. Per-key run limits, spend and the run's own entry keep the value
  this server has until the run ends.
- **Run the migration before you deploy this server.** It only adds nullable
  columns, then validates two checks while writes go on. The server before
  this one runs on the new schema. If the migration stops halfway, run it
  again.
- **To roll back, deploy the old server and leave the schema.** Steps it
  records have no values, so they count for no gate per key once you upgrade
  again. Undoing the migration drops what the columns hold, so do it only
  with no server running.
- **An API client that records steps itself** must send `step_keys` for them
  to count for a key.
- **For later versions:** a hook refuses an answer with a field it doesn't
  know. A new field in an answer needs its own feature name, and goes only to
  hooks that can read it.

## Evidence pinned to a local producer

A project that declares `checks:` in nodrail.yaml locks a policy with a
`sources: { evidence: … }` entry, which pins each check's evidence to the
check runner (`runtime:check`). A rule file can declare one too. The entry
needs engine level 5 in its own file, and the compiled evidence contract
carries the pin as its runtime-observed producer's `id`.

- A server built before this revision compiles published rule files with an
  engine that doesn't know `sources`, so it refuses to publish such a
  policy. Upgrade the server before publishing a project that declares
  checks. No migration is needed: the pin isn't part of the evidence
  bindings the server stores, and Cloud never reads local evidence.
- An older hook refuses the whole policy instead of ignoring the entry,
  so update the CLI and the hook together.
- The hook, `nodrail evidence show` and the check runner read the work's
  revision with `git config --show-scope` and git's `GIT_CONFIG_*`
  variables, so they need git 2.31 or later
  on the machine. With an older git the revision is unknown, the reason
  says so, and revision-bound gates stay closed.

## Declared keys

A connected hook from this revision sends the values of the keys a project
declares `share: cloud` (`keys:` in nodrail.yaml): as `run.keys` with the run
of each decision and step, and as `key.<name>` in each access check. Nothing
is built in, so a project that declares no shared key sends none.

- A server that doesn't list `run.keys` in its capabilities (see "What the
  hook sends to an older server" below) gets decisions and steps without
  their keys, so the run is still recorded, without its keys. An older
  server ignores the access check's `key.<name>`. Upgrade the server, and
  run its migrations (`RunKeys`), for keys to count there.
- A run's local ledger gains `run.key` events. An older SDK or hook can't
  read such a ledger and blocks that run's calls: downgrading the hook
  blocks each run it already pinned a key in until the run is started
  again (`NODRAIL_RUN`) or its ledger file is removed.
- PR outcomes carry `keys` only from a `nodrail outcome submit` of this
  revision, which reads each head branch in CI with nodrail.yaml's shared
  keys. An older server refuses an outcome with `keys` (`INVALID_INPUT`):
  upgrade the server before the CLI in CI. An older CLI sends none, and a
  PR received without keys keeps none.

### From the built-in issue key

Earlier revisions of this line had one built-in issue key. It is removed
with no aliases:

- nodrail.yaml: `runs.issue_pattern` and `runs.issues` are refused; declare
  `keys: { issue: { from: [...], share: cloud } }` instead, and run
  `nodrail apply`. The hook no longer takes `--runs`, so update the CLI and
  the hook together.
- Policies: `across: issue` and `require_issue` are refused; write
  `per: key.issue` and `missing: deny`, with the key declared under
  `contracts: keys:` (see [One run limit](#one-run-limit)).
- The access check's `run_limit` answers `value` and `missing_value` for
  `issue` and `missing_issue`. A hook from before this revision can't read a
  policy with `per`, so it fails closed.
- Ingest: `run.issue` and `issue=` give way to `run.keys` and `key.issue=`;
  the span attribute `nodrail.issue` to `nodrail.key.issue`.
- Reads: `?issue=` and `by=issue` give way to `?key.issue=` and
  `by=key.issue`; `issue_key` in runs and PR outcomes to `keys`.
- A ledger with `run.issue` events no longer reads: start the run again or
  remove its ledger file.

The `RunKeys` migration adds `keys jsonb NOT NULL DEFAULT '{}'`, checked and
GIN-indexed, to `runs`, `active_sessions`, `run_sessions`,
`reported_events` and `pr_outcomes`. Where `RunIssueKey` once ran (never on
a production database) it drops `issue_key`, its check and its index,
copying nothing. `RunIssueKey` is now a no-op, kept so the migration
history of a database where it ran still matches. Reverting `RunKeys`
drops `keys`, its check and its index; nothing of the issue key comes back.

The control plane keeps only the key names the environment's live policy
declares `share: cloud`, and checks each value's length and characters. It
checks a `branch:` expression and a `pattern` against the grammar when a
policy is published, and the hook and the CLI run them. The control plane
runs them only for [evidence about a key](#verified-evidence-by-key-age-and-count).

## One run limit

Every run limit is one shape, counted one way: by (limit, value).

- Policies: `per: key.<name>` or `per: brief.<field>` partitions a limit by
  a declared key's value or a dispatch's brief field; `count: runs |
sessions | dispatches` says what it counts, implied by `per` when left
  out; `missing: skip | deny` says what a call with no value gets.
  `across: project | environment` and `mode: warn` stay. The unreleased
  `across: key.<name>`, `require_key` and `group_by` are refused, with no
  alias: write `per: key.<name>`, `missing: deny` and
  `per: brief.<field>` (with `missing:`) instead. A released policy, with
  `max_active_runs`, `across: project | environment` and no `per`,
  compiles as before and counts runs.
- A server from before this revision refuses a policy with `per`, `count`
  or `missing`: upgrade the server before publishing one. A hook from
  before it reads the compiled limit with a strict schema, so it fails
  closed on one: update hooks first too.
- The access check's `run_limit` and `run_limit_warning` answer `across`,
  `per`, `count`, `value` (a key's, never a brief field's), `holder` and
  `missing_value`; `key`, `missing_key` and `unsupported_group_by` are
  gone. A connected hook marks a call that starts a subagent with
  `dispatch=1` and sends each brief field a limit counts by as
  `brief.<path>=<sha256 hex>`, never the value; the access check refuses a
  malformed one (`INVALID_INPUT`). It also beats at `PostToolUse` and
  `PostToolUseFailure`, which give a dispatch's place back, as `Stop` and
  `SessionEnd` give back a session's dispatches.
- Cloud counts every limit from the registry: runs and sessions from
  `active_sessions` (by `keys` for a key, a stopped run's left out), and
  dispatches from the new `active_dispatches`, each a row from its access
  check until its outcome, its session's turn or end, or its lease runs
  out. Admissions on one (limit, value) queue on a transaction advisory
  lock (`lock_timeout` 250 ms; a busy one is refused, and retried by the
  agent) instead of an `active-runs:*` budget window and run slot
  reservations. A session's lease lasts 10 minutes past its last sign of
  life, a dispatch's an hour (`DISPATCH_LEASE_SECONDS`, the hook's too). A
  dispatch also ends at its session's `UserPromptSubmit`, and at a
  `SessionStart` the hook marks `resume=1`; a hook from before this
  revision sends no `resume`, so a resumed session's dispatches last until
  its next prompt or their lease.
- A dispatch's value is kept as the sha256 of the workspace id and the
  digest the hook sent, so digests can't be matched across workspaces.
- A session whose run key changed is counted in its new run at once, never
  behind its own old row.
- Deploy the server in one step, not rolling: a server from before this
  revision counts runs by reserved windows, this one by the registry, and
  both running at once can each admit up to the limit.
- A session refused by a limit that counts runs or sessions holds nothing:
  its `active_sessions` row is ended, so a value it held before is free at
  once. A session whose keys change replaces them, so a dropped key frees
  its value, as on the machine; one that comes back after it ended starts
  again, queueing behind those live.
- The `OneLimit` migration creates `active_dispatches` (row security as
  `active_sessions`', its value only as a digest), lets the app reset
  `active_sessions.started_at`, and lets the maintenance sweep remove
  expired dispatches and the `active-runs:*` windows no run slot holds any
  more. Reverting it drops `active_dispatches` and those grants; windows
  removed stay removed, and a server from before this revision makes them
  again as it needs them.
- On the machine one lease store, `leases.json` in the clone's Nodrail
  folder, replaces `leases/key-*.json` and `dispatch-leases.json`, which
  are carried into it once, then deleted. A hook from before this revision
  can't see the new store: update every hook of a clone together. `nodrail dispatch` is now
  `nodrail leases list | release <ref> --confirm-ended`.

## Run limits that count calls

This server lists the feature `limit.calls`: it counts `count: calls` across
a project or an environment, and takes a policy with a limit
`across: machine`, which the hook counts. It needs no migration beyond
`SharedLimitsAndSignedAnswers`.

- The access check reads three more parameters. `calls` is the ids of the
  limits a call matches, comma-separated and empty for none; `subagent` is
  `sha256(<the host's id>)[0:32]`; `ended` is what an event ends of its
  session's calls: `call`, `turn`, `subagent` or `session`. Nothing names
  what the call runs.
- It answers `calls_counted`, the limits named that it decided, unless one
  is full (`run_limit`).
- Each place is a row of `active_calls`, unique by installation, call and
  limit, taken under the same lock as every limit's. It is held until its
  hook says it ended, its session ends, or 10 minutes have passed.
- **An older hook with this server** blocks every call under such a policy.
  Below engine level 12 it refuses the policy, and one that knows the level
  but not this change can't compile `count: calls` with `across: environment`.
  With `across: project` this server refuses each of its tool calls
  (`RULE_CHANGED`, told to update), as its silence could hide a call the
  limit matches. Update the hooks before publishing such a limit.
- **An older hook doesn't count `across: machine` in a connected project,**
  if it knows the level but not this change. It leaves the limit to the
  control plane, which leaves it to the hook, so nothing counts it and no
  call is refused. No released version does this, only builds from source.
  Update those before publishing a limit `across: machine`.
- A call's place is counted and taken in one statement, the last before the
  commit, under the limit's lock. While a call waits it keeps one of its
  process's database connections, so a process decides at most 6 such calls
  at once, for all its workspaces, and at most 3 under one limit. Others
  wait for their turn without a connection. Stops, heartbeats and the
  console keep the other connections.
- The access check of a call that asks to start is answered within 2.2 s of
  its arrival, whatever it waits for: a turn, a connection, its session's
  rows or a limit's lock. Past that, a call that a limit counts gets 409
  `LIMIT_BUSY`, any other 503 `BUSY`, and it takes no place. The hook gives
  the check 3 s, so this leaves 0.8 s for the network, or a round trip of
  about 260 ms on a new connection. On a slower one a busy limit can still
  look like an outage to the hook.
- Limits that count runs, sessions or dispatches still answer 503 `BUSY`
  when another change is in the way. This hook denies the call, told to
  retry. An older hook takes it for an outage and, with
  `unreachable: allow`, goes past. An older hook blocks the call on any 409,
  with a message about access status instead of this one's.
- `run_limit.holder.url` is the holding run's page in the console, when
  `run` is only a digest. An older hook ignores it and shows the digest.
- A request that only says what ended is refused (429) past 1,200 requests a
  minute from its installation, not past 600 as others are.
- Hosts on different versions of a policy never pass a limit together when
  one counts it across their project and the other across the environment.
  All server processes must have this change for that.
- **This hook with an older server:** `apply` and `rules push` refuse to
  publish the limit to a server that doesn't list `limit.calls`. If the
  server is rolled back under a published one, it ignores `calls` and
  answers no `calls_counted`, so the hook denies each call the limit matches.
- **To roll back the server,** publish a policy without such limits first.
  The rows left run out within 10 minutes.

## Waiting for a slot this server counts

This server lists the feature `limit.retry_after`: it takes a policy whose
run limits across a project or an environment say `wait`. It needs no
migration and no new parameter. It still refuses `wait` with
`across: machine`.

- A full limit that counts calls (`run_limit`, `run_limit_warning`) carries
  `retry_after: { seconds, lease: true }`: when a place frees at the latest,
  the end of the first lease to run out that gives the call room. Limits that
  count runs, sessions or dispatches carry none, as their leases are renewed.
- `run_limit.holder.run` is null when the holder is in another project than
  the one the host is enrolled for. It used to name that project's run.
- The hook does the waiting, with one access check every 1 to 2 seconds. No
  request is held open, and a refused one takes no place.
- **An older hook with this server** ignores `retry_after`. It refuses a
  policy of engine level 13, which `wait` needs on a limit only a server can
  count, and denies every call until it is updated. Update the hooks first.
- **This hook with an older server:** `apply` and `rules push` refuse to
  publish a shared `wait` to a server that doesn't list
  `limit.retry_after`. If the server is rolled back under a published one,
  the hook still waits, and its refusal says no time.
- **To roll back the server,** publish a policy without such a `wait` first:
  the older one refuses to import it.

## Signed access answers

With `SIGNING_SECRETS_KEY` set, this server signs what it says of a run and
agent (`clear`, `stopped`, `paused`) for an access check that asks with
`signed=1`, and answers it as `signed`. It then lists the feature
`access.signed`. It needs the `workspace_signing_keys` table of the
`SharedLimitsAndSignedAnswers` migration and no new one. `apply` pins the
keys, from `GET /api/v1/signing-keys`, in a project whose policy uses
`unreachable: allow`.

- **Moving over has no gap.** Update the server and set the key, then the CLI
  and the hook, then run `nodrail apply`. Until a project applies, its hook
  asks for no signature and works as before.
- **An older hook with this server** sends no `signed=1` and gets no
  `signed`. It ignores pinned keys in `connect.json`, so it still goes by its
  local file in an outage.
- **This hook with an older server,** or one without the key, gets no
  signature. Calls are decided as before while it answers. A project that
  pins keys has its connected calls blocked in an outage; one that pins none
  keeps its 30 seconds.
- **An older CLI** writes `connect.json` without the keys: its `apply`
  unpins them. Update the CLI on every machine that applies.
- **To roll back the server,** nothing is needed first. The keys stay in the
  table, and pinned projects wait for the server in an outage.
- **If `SIGNING_SECRETS_KEY` is lost,** the server signs nothing with the
  keys it sealed. Set a new one, then make and activate a next key as in
  [Signed answers](../../packages/cli/docs/objects/connect.md#signed-answers).

## The step query

`nodrail runs query --source cloud`, MCP `query_steps` with a token and the
console's Insights read `GET /api/v1/runs/steps`, which replaces
`GET /api/v1/runs/receipts` and `GET /api/v1/insights/scorecard`. A server
without it answers 404; local queries need no server. It needs no migration:
it reads the tables and indexes `ScrubReceiptText` and receipt telemetry
already keep.

## Receipt telemetry (schema 3)

`telemetry.traces.receipts: true` turns a report-only project's OTLP export
into schema 3 and adds a `nodrail.contract.event` span for each declared
receipt, with only its projected fields. The step query (`GET /api/v1/runs/steps`,
Insights) can then group those finishes by a receipt field. A server from
before the step query keeps the receipt events, so they count once the
server is upgraded. A receipt whose
projection digest isn't registered is rejected either way. A CLI or SDK from before this
revision rejects a telemetry file with `receipts`, as the file's schema is
strict: the hook warns and turns telemetry off, and decisions are
unaffected. Update the CLI and hook before setting it.

Grouping by a receipt field, in report-only and connected projects alike,
reads receipts the agents report about their own work. Treat it as the
agents' account, checked for shape, not as an audit.

## What the hook sends to an older server

A server from this revision answers `GET /api/v1/runtime/capabilities`
(under the scopes that record a step) with the request features it reads
beyond what every server since `@nodrail/sdk` 0.12.0 reads:
`{ "features": ["run.keys", "receipt.checked", "decision.recorded", "gate.query", "step.keys"] }`.
`gate.query` says what the server counts, not how it reads a request: see
"Gates on a saved query in a connected project" above. A connected hook's
decision sender asks once an hour, keeps the answer beside its queue in
Nodrail's own folder (`capabilities.json`), and sends each decision and
step in that form. A server without the route answers 404, and is taken to
read none of them. Any other answer (a 401, a 403, a 200 without a list of
features) says nothing, so the queue waits for the next sender:

| Feature             | Without it, the sender sends                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `run.keys`          | Decisions and steps without the run's `keys`.                                                                    |
| `receipt.checked`   | A declared receipt's step with its verdict, findings and usage, which such a server shows as a refused reading.  |
| `decision.recorded` | Decisions without `recorded: false`, which such a server doesn't read.                                           |
| `run.unanswered`    | No calls that went ahead unanswered. It is asked again first, once a send, so a server upgraded since gets them. |
| `gate.query`        | Finished steps without how long ago they finished (`age`).                                                       |
| `step.keys`         | Finished steps without the key values they count for (`step_keys`).                                              |

A request the server refuses for its input (`INVALID_INPUT`) makes the
sender forget the kept answer and ask again, once a send: when the server
now reads less, as after a rollback, what it refused goes again in that
form; otherwise the refusal is counted and final. An upgraded server may
get the older form for up to an hour, until the kept answer runs out. This
replaces the earlier per-feature retries, which sent
an item again without keys or text after an `INVALID_INPUT`, and remembered
that for a day in `no-keys.json` and `fallbacks.json` (those files are no
longer read; they can be deleted). The `@nodrail/sdk/hooks` Cloud hook
sends every request in this revision's form: against a server from before
checked receipts, a step with a declared receipt is refused and not
recorded, so a gate waiting for it stays closed. It no longer sends a call
again without `run.subject`, a permit's `subject` or a report's `measured`
when a server refuses them: every server since the control plane was
published reads all three.

## What leaves the machine: `share` on every field

From this release a hook sends a declared receipt as it read it
(`receipt.checked` on `POST /api/v1/runtime/steps`) instead of the block as
written, and every field of a contract says whether it leaves the machine:
`share: cloud` or `local` on the field, its object or its shape, and
otherwise free text stays and any other value goes, as before `share`
existed. There is no project-wide switch. The server that accepts both is
the one built from this release, with its migrations (`ScrubReceiptText`
takes what the contract doesn't share out of rows kept before, and indexes
finished steps for `GET /api/v1/runs/steps`).

- Publishing a contract with `share`, or with `share` on a shape, is refused
  by an older server: its contract schema doesn't know the key.
- An SDK older than this one refuses a compiled document whose contract
  carries any `share` key: `share: local`, `share: cloud`, or one a
  property takes from its shape or object. Update the CLI and the hook
  together.
- A role's property (`verdict`, `findings`, `usage`) may say `share: local`.
  The hook then sends the step without it, a telemetry span carries none
  of it, and this server derives no verdict, findings count or usage from
  a value it doesn't have: a gate on that receipt is met by the local hook
  and never here, and `nodrail plan` says so in a connected project.
- Telemetry spans never carry free text, even text that says
  `share: cloud`, and this server keeps none from a span.
- A hook from before this release still sends a receipt block as written;
  this server reads it to judge it and keeps only what the contract
  shares, redacted and capped.

### From earlier revisions of this line

These were never published to npm, and are removed with no aliases:

- `connect.receipt_text` in `nodrail.yaml` is refused: mark each text field
  that may leave `share: cloud`, or give its shape `share: cloud`, and run
  `nodrail apply`. `.nodrail/contracts.json` no longer carries
  `receipt_text`.
- `share: cloud` is no longer limited to free text (`share-type` is gone),
  and any field may say `share: local`.
- A fixed receipt no longer reads `reason` and `lesson`: they are notes like
  any other key. Declare them as text fields of a receipt contract to keep
  them. A run ledger line with `reason` or `lesson` no longer reads: start
  the run again (`NODRAIL_RUN`) or remove its ledger file.
- `SHARED_TEXT.receipt` is `SHARED_TEXT.value`, and `cloudValue` and
  `checkedReceipt` in `@nodrail/sdk/contracts` take no `text` argument.

The Cloud hook needs no `nodrail apply` to read declared receipts: without
the agent's contract in `.nodrail/contracts.json` it asks this server for
it (`GET /api/v1/runtime/receipt-contract`, under the scopes that record a
step), keeps a copy in Nodrail's own folder, one per Cloud and credential,
and reads the receipt with it. An enrolled installation gets `NOT_FOUND`
there, since its policy is pinned by digest: its hook reads
`.nodrail/contracts.json`, which `nodrail apply` writes. The copy only says how to read:
this server pins the digest and checks the value again, so a changed copy
can't make a receipt count. Running `nodrail apply` is still recommended,
so the hook needn't ask the server for each agent.

### Deploying it

1. Run the migrations. `ScrubReceiptText` takes what the contract doesn't
   share, and the prose of refusal reasons, out of every receipt step an
   older server kept and every receipt event received before the migration
   started, 500 rows at a time with short lock waits, and logs how many rows
   it changed and how many of those had neither their contract revision nor
   their projection left (those keep nothing of their value: nothing in it
   is declared).
2. Switch traffic to the new server, and note the time it took over all of
   it: the cutover.
3. Off-peak, run the same scrub once more with that time, for what an older
   server kept between the migration and the cutover:

   ```sh
   MIGRATION_DATABASE_URL=<the owner's URL> node --import tsx scripts/scrub-receipt-text.ts --before <cutover, such as 2026-12-02T10:00:00Z>
   ```

   `--before` is required: receipt events from that time on are the new
   server's and are never touched. Steps are told apart by the mark the new
   server writes. Run again with the same time, it changes nothing.

## Codex receipts and estimated usage cost (`@nodrail/sdk` 0.14, `@nodrail/cli` 0.12)

### Deploying it

1. Run the migrations first. `UsageCostSource` adds `usage_points.cost_source`
   (`reported`, `estimated`, `unpriced` or `unpriced_historic`) with a
   default, so the server already running keeps ingesting; the ingest from
   this release writes the column, and against a database without it every
   OTLP export fails. The migration marks the Codex token rows kept before
   it `unpriced_historic` (they never had a cost): shown as unpriced, but
   they never hold a budget. Rows an older server keeps between the
   migration and the cutover take the default, `reported`: their cost stays
   unknown, and they aren't counted as unpriced. A database where this
   migration already ran under its earlier number (`9999997000000`) takes
   it again cleanly: the column is kept, the check replaced, and the Codex
   rows it marked `unpriced` become `unpriced_historic`.
2. Switch traffic to the new server.

A USD telemetry budget (`spend: { source: telemetry }`) now holds once its
window has tokens this release's ingest marked `unpriced` (a model with no
known price): it stands as `exhausted`, with `unpricedTokens` on its
standing, and the hook denies further work with a reason that says so.
Usage kept before the upgrade never holds a budget, so deploying holds
nothing that wasn't held before. A hook from before this release ignores
`unpricedTokens` and denies with its used-up wording; a token budget is
unchanged.

### New response fields

Additive; a client that rejects unknown keys must be updated first:

| Where                                                                                                                                                                                                                                                 | Fields                                                                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Run usage (`GET /api/v1/runs/{id}/usage`, `usage` on `GET /api/v1/runs`, `GET /api/v1/reported/runs` and `GET /api/v1/runs/{id}/overview`), its `by_model` rows, `GET /api/v1/insights/spend` rows, `spend_today` on `GET /api/v1/overview/dashboard` | `estimated_cost_usd`, `unpriced_tokens` (`estimatedCostUsd`, `unpricedTokens` in the console's DTOs) |
| A telemetry budget's standing (`GET /api/v1/runtime/budgets/standing`, and `budgets` on a run's overview)                                                                                                                                             | `unpricedTokens`, on a spend budget only, when its window has any                                    |
| A job attempt's `inputs` (`job.attempts[].inputs` on `GET /api/v1/runs` and a run's page)                                                                                                                                                             | `digest`, the saved query's digest as read (`null` when not reported)                                |

`cost_usd` still includes every estimate; `estimated_cost_usd` says how much
of it was estimated, and `unpriced_tokens` how many tokens no cost covers.

### Codex step hooks

- With gates, budgets or receipt contracts, `nodrail apply` adds
  `UserPromptSubmit` to `.codex/hooks.json`, beside `SubagentStart` and
  `SubagentStop`. Codex runs it only once the person trusts it in `/hooks`;
  until then a child's later turns start only when the parent hands it work
  by thread id. A hook from before this release reads the event as a
  heartbeat and records nothing, so update the CLI and the hook together.
- A child's later turns are steps of their own: `<thread id>#<n>` (`r1#2`,
  `r1#3`), recorded locally and reported in `POST /api/v1/runtime/steps`
  like any step id. The first turn keeps the thread id. An id longer than
  190 characters isn't numbered: its turns share one step, as before.
  Anything that matches step ids exactly (a dashboard, a script reading
  the ledger) sees the new ids.
- With the Codex plugin and Cloud, the first turn's receipt is the one
  kept (a known limitation): later turns' receipts aren't read there, so
  give gates that check another agent's work `since:`.
