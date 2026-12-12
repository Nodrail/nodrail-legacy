---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run's key is fixed once set, and a step counts for the key it was made under. **This changes how runs are grouped:** a run that got a second value for a key, from a source listed earlier in `from`, used to move to it with all its steps. It now keeps the first one, in runs you already recorded too.

- The first value a run gets for a [key](https://github.com/Nodrail/nodrail/blob/main/packages/cli/docs/objects/keys.md) stands, whatever source gives another later. The other is recorded as ignored, and the hook warns. Run limits per key, budgets, queries and reports read the first value, and the control plane keeps it the same way.
- A step counts for the value its run had when the step started. It counts for none if the run had no value yet, or if the step's brief named another.
- A gate on a query `per: key.<name>` reads the branch and the environment again at the call, and holds while they give another value than the run's. The deny names both values and says to start a new session on this branch, or one with another `NODRAIL_RUN`. Other calls and run limits don't check.
- When steps of the key's runs don't count, the deny and `nodrail runs query` say how many and why.
- Recording evidence about a key is refused while the run's value and the branch disagree.
- Connected hooks send each finished step with its key values to a control plane that lists `step.keys`, and the gate's count reads those. Upgrade the control plane first: its migration adds nullable columns.
- `publish_rules` in `nodrail mcp` shows the preview's warnings when it asks the person to confirm.

One run covers one issue. A lead that works on several needs one run for each, and a branch renamed during a session needs a new session.
