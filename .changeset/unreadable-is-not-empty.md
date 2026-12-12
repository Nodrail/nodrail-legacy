---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

A file Nodrail can't read for a moment is no longer taken for an empty one and written over. On Windows, a file another program has open can refuse a read.

- **With `unreachable: allow`:** a hook that couldn't read what the control plane last said replaced it, so the answers other hooks had kept were lost and calls were blocked in an outage. It now tries again, and if the file still can't be read, it leaves it as it is. Answers are also kept when another hook's clock is a few milliseconds ahead, and a stop that couldn't be kept can no longer be undone by a hook that was writing at the same time.
- **Updating from an older Nodrail:** the run limit leases it kept are deleted only once they are in the new store. If they can't be read, the call is refused instead of their places being freed.
- **Sending decisions and telemetry:** the ids and the counts of what was sent are kept when their file can't be read.
