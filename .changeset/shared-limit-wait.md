---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

`wait` works on run limits the control plane counts (`decide: cloud`): a call that finds the limit full waits up to 10 seconds for a slot, on whatever machine it is held, and is then let in or denied.

- The hook asks again every 1 to 2 seconds and holds nothing meanwhile: no slot, lock or open request. There is no queue and no order. A try that finds the limit busy, the first one too, is asked again like one that finds it full. Audit mode doesn't wait.
- A control plane process decides at most 6 counted calls at once, and at most 3 under one limit. Calls behind one stuck limit no longer hold up stops, heartbeats and the console.
- The refusal names the run that holds the slot and, for a limit that counts calls, when a slot frees at the latest: the end of the first call's lease. A run of another project in the environment is no longer named, with or without `wait`.
- Waiting ends 4.5 s before the hook's own 15 s are over, so a slow control plane shortens it. If the control plane stops answering, the call is denied unless the limit says `unreachable: allow`.
- Each wait is recorded as `run.waited`, with a new outcome, `unanswered`, when the control plane stopped answering.
- On a limit only a control plane can count (`across: environment`, or runs across the project), `wait` needs `required_engine_version: 13`. The server must list the feature `limit.retry_after`; `apply` refuses to publish a shared `wait` to one that doesn't.
- In a connected project, `wait` with `across: machine` is still refused.
- With `unreachable: allow`, a server that is slow or busy no longer counts as one that can't answer. The server answers a call that asks to start within 2.2 s. One that says it is busy has the call denied, under any run limit or shared budget. After a time-out, calls that a limit or budget counts still get their full time, so in an outage where nothing answers each can take up to 3 seconds a request.
- A machine past its requests a minute is told so, instead of to restore connectivity.
