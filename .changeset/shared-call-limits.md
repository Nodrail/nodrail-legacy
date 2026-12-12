---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Run limits with `count: calls` work in a project connected with `decide: cloud`: at most two heavy test suites at a time, on every machine.

- The control plane counts calls `across: project` and `across: environment`. Calls asked about at the same moment, from any machine, never pass the limit, and the same call asked twice holds one slot. The hook sends the ids of the limits a call matches, never the command or its arguments.
- A slot is given back at the call's outcome, also when another hook rewrote the call; on Claude Code also at its turn's or session's end; or 10 minutes after the call started. Stopping the run in the console frees it at once, denies the run's calls until a person resumes it, and leaves the running command running. `nodrail leases release` frees only slots kept on the machine, and now says so when it finds none.
- If the control plane doesn't answer, a matching call is denied unless the limit says `unreachable: allow`.
- A limit `across: machine` works in a connected project too. The hook counts it on the machine, also for a call that goes ahead while the control plane can't answer.
- A refusal names the holding run as a person can find it: by its branch, or by a link to its page in the console.
- The hook waits a second at most for the control plane to take a call's outcome.
- When such a limit is too busy to count a call, the call is denied and told to retry, with `unreachable: allow` too.
- The server must list the feature `limit.calls`. `apply` refuses to publish such a limit to one that doesn't, and the hook denies a matching call that the server doesn't say it counted.
- `count: calls` with `across: environment` now compiles. Without a control plane, the hook denies the calls it matches, and `plan` says so.

`wait` still works only without a control plane: `plan` refuses it in a connected project.
