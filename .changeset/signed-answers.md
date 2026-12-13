---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

The control plane signs its "neither stopped nor paused" answers, so a file on the machine can no longer keep `unreachable: allow` going in an outage.

- `nodrail apply` pins the workspace's public keys in `.nodrail/connect.json` (`signing_keys`) when the policy uses `unreachable: allow`. `nodrail plan` shows them, and says `KEY CHANGED` for one the project never pinned.
- In an outage, a call then goes ahead only on an answer signed less than 30 seconds ago for its own workspace, environment, project, machine, run, session, agent, policy and lock. A forged, expired or altered one, or one for anything else, counts for nothing. The machine's clock must be within 5 seconds of the server's.
- A server that signs with a key nobody pinned is refused, and the message says to run `nodrail apply`.
- Self-hosted control planes sign once `SIGNING_SECRETS_KEY` is set. Without it, or with an older server, projects that pin no key work as before.
- `/api/v1/signing-keys` lists the keys and changes them with an overlap, so no project is cut off.
