---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A gate can require `externally-verified` evidence by key, age or count (engine level 13): `subject: key.<name>`, `max_age` and `count`. The control plane holds the evidence and judges it by its own clock, so an approval CI sends for an issue opens the gate for that issue's runs, on every machine, and for no other issue's.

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
