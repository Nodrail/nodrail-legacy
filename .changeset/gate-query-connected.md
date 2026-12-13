---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

In a project connected with `decide: cloud`, the control plane now counts the saved query a gate requires (`requires[].query`, preview), so a review finished on one machine opens the gate on another.

- The count covers the steps that every machine of the project sent in that environment. The hook no longer reads its own run ledger for such a gate in a connected project, not even when the control plane doesn't answer: the gate holds, and the deny says whether the control plane was unreachable, doesn't offer `gate.query`, or couldn't count the query within its limits.
- The hook asks by the gate's id, the requirement's position and the run's value of the key. It sends nothing about the command.
- `plan`, `apply`, `rules push` and the MCP `publish_rules` tool refuse a gate whose query reads a key that isn't `share: cloud`, or a receipt field that stays on the machine, and name it.

- A finished step is sent with how long ago it finished, so one that waited for a connection counts from when it finished, not from when it arrived.
- The hook takes a count only when the answer names the policy, gate, requirement and key value it asked about.

The control plane must list `gate.query`; `apply` refuses to publish the gate to one that doesn't. A hook from `@nodrail/sdk` 0.17.0 or earlier decides such a gate from its own ledger and doesn't say so: put `required_engine_version: 13` in the file with the gate, so that such a hook blocks until it is updated. `plan` and the control plane's preview warn while the file asks for less.
