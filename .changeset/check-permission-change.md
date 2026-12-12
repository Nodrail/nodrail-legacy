---
"@nodrail/cli": minor
"@nodrail/sdk": minor
---

`nodrail policy lock` lists a check with `subject: none` as a permission change when it is added, changes or is removed, compared with the last lock, which now records these checks in a comment line. It says so when the last lock has no such line, one it can't read, or one that matches a `nodrail.yaml` nobody locked. `nodrail plan` prints the command that gives the host the check tool when a gate waits for a declared check. The SDK adds `checkChanges`, and `PermissionChange.entry` can be `check`.
