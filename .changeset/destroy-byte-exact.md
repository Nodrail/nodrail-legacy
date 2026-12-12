---
"@nodrail/cli": patch
---

`nodrail destroy` puts a `.claude/settings.json` or `.mcp.json` you already had back byte for byte, with its permissions, when it wasn't edited since `apply`. An edited one keeps your edits, with only Nodrail's entries taken out. `apply` keeps the first copy in your home, in `~/.nodrail/originals/`, readable only by you and never in the repository. `apply` also keeps the permissions of every file it writes over: a settings file only you could read became readable by others.
