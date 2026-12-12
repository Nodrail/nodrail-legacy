---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A connected hook tells the control plane, once it answers again, the calls that went ahead past entries marked `unreachable: allow`, so the run's page lists them. Only the run's hash, the tool and operation names, the entries' ids and the time are sent, to a control plane that lists `run.unanswered`. They are the machine's own report: no call is decided, and no budget or limit counted, from them. `nodrail status` counts the reports the control plane doesn't have, with why and when last, and says how many wait and the last error when sending them fails.

A call is recorded and told as gone ahead only once the host's whole call is answered. A Copilot patch refused for one of its files, or a call refused because its shared budget's lease ran out, no longer leaves a `run.unreachable` entry, which `nodrail runs audit` counted, and the decisions of a refused patch's other files are reported as denied. A line of the report queue that can't be read is dropped and counted, where it held back everything behind it.
