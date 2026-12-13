---
"@nodrail/sdk": patch
"@nodrail/cli": patch
---

A file that can't be read isn't taken for an empty one. On Windows, a file another program has open can refuse a read for a moment: Nodrail now tries again instead of writing the file anew without what it held. If run limit leases from an older Nodrail can't be read, the refusal says which file to delete.
