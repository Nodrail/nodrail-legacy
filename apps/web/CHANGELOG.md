# Server changelog

## Unreleased

- A run's reviews have to be repeated when the server refused a report of that run, whatever the reason: a wrong format, a limit, or the plan's allowance. The gate's explanation and the run's page say when it was refused and why (`refused` on `GET /api/v1/runs/{id}`). Run the `RunGaps` migration first; it adds four nullable columns to `runs`.
- What the database can never hold (a NUL or half of a character pair in text, a time or UTC offset out of its range) is answered as `INVALID_INPUT`: 422, or for one item of `POST /api/v1/runtime/decisions` its own error, where it was a 503 for the whole request, which a hook sent again for ever. Each refusal is logged with its route and request id.
- Calls that went ahead unanswered (preview): a connected hook tells the server, once it answers again, the calls it let by past entries marked `unreachable: allow` (`POST /api/v1/runtime/runs/unanswered`, feature `run.unanswered`, with the scopes a step needs): the run's hash, and for each call a digest, its tool, operation, the entries it went past and its time in UTC. A run's page lists them under "Went ahead unanswered", the last received first, as the machine's own report; where the live policy lets such calls by and none was reported, it says so. They decide and count nothing. Each is kept once, up to 2,000 new ones per installation in 24 hours, and the answer says how many are kept. They are stored in the table the `SharedLimitsAndSignedAnswers` migration made; there is no new migration.
- A call can be only counted in a run (`count_only: true` on `POST /api/v1/runtime/actions` and its permit, feature `action.count_only`): the run's stop, loop guards and budgets apply, its gates aren't asked, a daily budget across the environment doesn't count it again, and it isn't charged. The plugin sends it for a call that runs in another repository than its session's project.
- Job inputs and agent revisions (preview): a finished step can carry its agent's `revision` (a `sha256:` digest of the agent's definition), from a connected hook (`step.revision` on `POST /api/v1/runtime/steps`' finish) or a reported span (`nodrail.agent.revision`), and the step query (`GET /api/v1/runs/steps`, `query_steps`, Insights) groups and filters by `revision` like any field. A job attempt's start from a machine can carry what its inputs read (`inputs` on `POST /api/v1/runtime/runs/lifecycle`): each input's saved query, digest, source, count and up to 20 steps by run ref and step id (up to 100 characters, so the most a start can carry stays well under the column's 32 KiB check), never a value. A run's page shows "Read: N steps from query X" under the attempt, each step linked to its run when it is one here, and `GET /api/v1/runs` and a run's read list them (`job.attempts[].inputs`, OpenAPI). `GET /api/v1/runtime/capabilities` and `GET /api/v1/rules/live` list `step.revision` and `run.inputs`. Migration `InputsAndRevisions` adds `run_steps.revision` and `run_attempts.inputs`, each check added `NOT VALID` and validated after, so neither busy table is locked against writes while it is scanned.
- Webhooks (preview): a published revision's `notifications` with `to: { webhook }` send `job.attempt.finished`, `gate.held`, `budget.reached` and `run.stopped` events to an endpoint an admin adds in Settings → Webhooks or with `POST /api/v1/webhooks` (`workspace:settings`; list, delete and `POST /api/v1/webhooks/{id}/test` too, each change in Activity). The signing secret is shown once and kept sealed with AES-256-GCM under the new `WEBHOOK_SECRETS_KEY`, a comma-separated key ring for rotation (unset: no webhooks, and what was queued fails as `not_configured` after 24 hours; a short key in the ring turns webhooks off without failing anything, logs an error and shows `webhooks: invalid` in `/api/health/ready`), readable only by the delivery role. The envelope names the declaring project; a notification covers its whole environment, and two projects' notifications of the same name each send. Dedupe is per environment, project and notification; a hold's event is bucketed on when it held, and one reported over an hour late sends nothing. Test events are limited to ten a minute per webhook. Each delivery is a versioned JSON envelope with only the declared fields, signed with HMAC-SHA256 over `<t>.<body>` (`Nodrail-Signature: t=…,v1=…`, `Nodrail-Event-Id`), queued in `notification_outbox` (channel `webhook`) in the producer's transaction, deduplicated per event, sent right after the response and by the scheduler, retried after 1, 5, 30 and 120 minutes, then `failed`, and `dropped` when its endpoint is deleted. Only `https://` (`http://localhost` only with `WEBHOOKS_ALLOW_LOCALHOST=true`); the name is resolved and every address checked at each send, the connection uses the checked address, redirects aren't followed, and a 10-second timeout and 64 KiB answer cap apply. Publishing refuses a notification whose webhook doesn't exist. `GET /api/v1/rules/live` and `GET /api/v1/runtime/capabilities` list `notifications.webhook`. Migration `Webhooks` adds `webhook_endpoints`, `intended_revisions.notifications` and the outbox's `endpoint_id`.
- Job runs (preview): a connected project's job attempts start and end in the control plane: from a machine with the host's credential (`POST /api/v1/runtime/runs/lifecycle`, feature `run.lifecycle`), or from a job workflow's reporting jobs with their OIDC token (`POST /api/v1/runs/lifecycle`) from a verifier an admin let send job runs (`accepts_runs`). A workflow's end carries GitHub's result for the job that ran the agent, the authority, and that job's outcome and exit code as hints kept only when they agree (an invalid hint is dropped, never the result); the attempt records which (`outcome_basis`). Each GitHub run attempt is one attempt, its invocation from the token. Evidence and PR outcomes refuse any job workflow (`job-workflow`): a `nodrail-job-*.yml` path, or one an active verifier lets send job runs. The new `run_attempts` table keeps each attempt once per reporter (migration `JobAttempts`); an attempt's first end is final. The runs list and `GET /api/v1/runs` show each run's job and how its newest attempt stands (`job`, filters `job` and `job_outcome`, read from the attempts first), run statuses add the job outcomes (OpenAPI documents both), a run's page lists its attempts with exit codes, whom the outcome is from and GitHub run links, and `GET /api/v1/insights/jobs` counts each job's outcomes. No brief, event, environment or secret is ever sent.
- Insights' agent scorecard is now the step query (`GET /api/v1/runs/steps`): finished steps grouped by any field of a step's record or a declared key, with count, first pass, gate holds, reported spend and spend per merged PR. It says when a grouping isn't a field path or key, keeping what was typed, and an old `?field=` link groups by `value.<field>`. `GET /api/v1/insights/scorecard` and `GET /api/v1/runs/receipts`, never released, are gone.
- A run limit grouped by a brief field no longer refuses every call of a connected run. The access check answers it only for a call the hook marks `dispatch=1`, a subagent dispatch, which it still refuses (or warns of in `mode: warn`) because it can't count dispatches by brief field yet.

- Moved public source and releases to [Nodrail/nodrail](https://github.com/Nodrail/nodrail). Public CI starts Mailpit for the real SMTP notification test.
- Isolated the pinned Cloud build, database migration and Vercel upload so each runs with only the inputs and credentials it needs.

- Refresh the filtered first-check Activity view for up to a minute and show a retry hint if the report has yet to arrive.
- Document the agent credential scope required by the runtime identity endpoint.

- Admission proofs carry a signing key ID and expire after seven days by default. Key rotation preserves pause replay. Account erasure can finish during SMTP, and the worker records accepted sends on the scrubbed outbox row.

- Verify host decisions with per-call server admission, match first checks by exact token, and order SMTP sends with erasure under a bounded lease. SMTP acceptance followed by a crash before database commit can still trigger a retry when that lease expires.

- Match the first project check by its redacted correlation token. Show the Claude Code entry agent in the pause dialog and record paused calls in Activity and existing runs.

- Clarify agent and machine pause guarantees, label late host reports as unverified history, and fence notification enqueue and delivery against account erasure.

- Show disconnected hosts immediately in Inventory and retain their last observation.
- Give each environment a copyable project connect command, and preserve policy versions across host-only workspace lock changes.

- Deny unidentified callers while applicable agent access is paused. Record verified pre-pause reports without creating runs or steps.
- Fence notification delivery against account erasure. Count connected installations and paused identities, preserve the v1 installation object, and group removed catalog rules by live provenance.

- Enforce pause at both the declared agent and machine levels. Show declared agents with their machines and identify fallback callers separately.
- Preserve resolved callers in run summaries and timelines. Allow an enrolled machine to revoke its own credential when it disconnects.
- Report policy-only counts in the connected preview. Guide Inventory users to apply for the first report.

- Keep enrolled machine scopes for budget and evidence access across all supported pins of the same project and environment.

- Enforce project ownership, explicit policy takeovers and enrollment revocation. Validate and pin evidence and contracts when publishing a locked project.

- Added browser CLI sessions and declarative policy publication with project agent registration, intended revisions and per-machine enrollment.

- Enrolled hosts reject foreign policy and evidence pins and receive the new project owner's name after an environment takeover. Inventory heartbeats preserve full observations.

- Host access, Activity and shared budgets use the caller admitted by the enrollment. Added machine-authenticated Inventory and watch-mode Activity verdicts.

- Added project-first setup for Claude Code, Codex and GitHub Copilot CLI, plus separate setup for standalone plugins, hooks and SDKs.
- Keep repository warnings visible after console publications and recheck ownership before publishing.
- Show the project setup CLI requirement, guide Codex to enrollment, and verify each setup with a unique Activity query.
- Show reporting authorization headers and display effective token scopes without marking an issued token used.
- Count server-recorded gate denials in Insights and show how to recover when an environment reaches its rule limit.
- Made reporting tokens exclusive, clarified token validation and effective access, and added environment-specific OpenTelemetry endpoints.
- Preserved the Activity view and last working environment across navigation, required a fresh policy preview after editing an import, and preserved invitations through signup.
- Accept whitespace around the configured proxy header name and report invalid names in readiness and sign-in. Document password entry over stdin for container bootstrap.

- Added separate server and migration images, plus Docker Compose and Helm packaging for standalone Postgres.
- Made self-hosting the default. Cloud explicitly selects Stripe-backed entitlements and metering.
- Made analytics opt-in and removed the waitlist endpoint and retention queries. Fresh databases skip its tables. Existing tables stay available during rolling upgrades.
- Added the public release workflow for signed multi-platform GHCR images with provenance and an SBOM. It verifies the release tag against protected main before publishing.

- Report missing or invalid trusted proxy headers in readiness and on the self-hosted sign-in form.

See [Compatibility](COMPATIBILITY.md) for the source baseline.
