---
"@nodrail/sdk": minor
"@nodrail/cli": minor
---

Remote MCP servers that sign in with OAuth: `sign_in: host` on a connection has Claude Code or Codex connect to its `url` and do the sign-in itself. `plan` prints the command you sign in with. Nodrail never sees the token, and the hook still judges every call: an operation you didn't declare is denied. Such a connection can't declare `input` or `output`, a bearer or an `Authorization` header, and its lock asks for engine level 13. Copilot isn't supported yet.

`nodrail policy lock` now shows every change to a remote connection, not only its URL: headers by name, operations and the resource each names, who connects to it, and one that is gone. It compares with the `nodrail.yaml` the committed lock was made from, so a change committed before it was locked shows too, and a change locked but not committed shows again. When that `nodrail.yaml` can't be found, such as in a shallow clone or without git, it says so. Control and invisible characters are written out in `policy lock`, `plan`, `status` and errors.

A connection's `url` must now be written in printable ASCII, `https://` first, with no space or `\`; a host in other letters goes in its `xn--` form. Nodrail keeps the address as it is read, so `https://MCP.Example.com:443/mcp` becomes `https://mcp.example.com/mcp`. This applies to every remote connection, and `policy lock` says when one has to be rewritten, with the host's `xn--` form. A connection already applied with such a URL stops and says to rewrite it and run `apply`; the others keep running.

`nodrail plan` and `nodrail status` warn when your own Claude Code or Codex settings have a server with a connection's name.
