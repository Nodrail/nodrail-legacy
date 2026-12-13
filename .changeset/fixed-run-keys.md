---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

A run's key is fixed once set, and a step counts for the key it was made under. **This changes how runs are grouped:** a run that got a second value for a key, from a source listed earlier in `from`, used to move to it with all its steps. It now keeps the first one, in runs you already recorded too.

- The first value a run gets for a [key](https://github.com/Nodrail/nodrail/blob/main/packages/cli/docs/objects/keys.md) stands, whatever source gives another later. The other is recorded as ignored, and the hook warns. Run limits per key, budgets, queries and reports read the first value, and the control plane keeps it the same way.
- A step counts for the value its run had when the step started. It counts for none if the run had no value yet, if the step's brief named another, if the branch or environment in the step's folder gives another when it starts or finishes, or if no recorded dispatch could have started it.
- A session that starts on a branch with no value, such as `main`, gets one from the branch it moves to.
- A gate on a query `per: key.<name>`, or on evidence with `subject: key.<name>`, reads the branch and the environment again at the call, and holds while they give another value than the run's, trying the sources in their declared order. The deny names both values, where each comes from and what to do. A value that only a dispatch's brief gave groups and limits the run, and meets no gate. Other calls and run limits don't check.
- For a key with a `branch:` source, such a gate also asks that the command runs where the key was read: switch branch in a call of its own, before the one that pushes. After a `cd` to a folder of the same repository, the key is read there.
- `nodrail plan` notes a gate that reads a key and nothing about the code. The recipes now pair the two.
- When steps of the key's runs don't count, the deny and `nodrail runs query` say how many and why.
- When the control plane refused a report of a run, reviews have to be repeated: a gate on a query counts only the steps started after it, in every run of the same key value. The deny says how many it left out.
- Recording evidence about a key is refused while the run's value and the branch disagree.
- Connected hooks send each finished step with its key values to a control plane that lists `step.keys`, and the gate's count reads those. Upgrade the control plane first: its migration adds nullable columns.
- `publish_rules` in `nodrail mcp` shows the preview's warnings when it asks the person to confirm.

A run that was open during the upgrade and whose key had changed before it counts for neither value from then on: start a new session.

One run covers one issue. A lead that works on several needs one run for each, and a branch renamed during a session needs a new session.
