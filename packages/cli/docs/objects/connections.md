# Connection

A connection is a tool server your agents call: an MCP server over stdio, such as a search over your handbook, a memory provider or a payments API, or a remote MCP server at an `https://` URL. You declare the command that runs it (or its URL), its environment or headers (secrets by reference only), and every operation agents may call, with what each one acts on. `apply` registers it with each host, the hook judges each call to it like any other tool call, and a call to an operation you didn't declare is denied. `agentConnections` says which agents may use which connections.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** `nodrail.yaml`, under `connections:` and `agentConnections:`.
- **Written to:** `.nodrail/connections.json` (read by the hook), `.mcp.json` and `enabledMcpjsonServers` in `.claude/settings.json` (Claude Code), `[mcp_servers]` in `.codex/config.toml` (Codex), `.github/mcp.json` (Copilot). Each host starts it as `nodrail connection run <name>`, a remote one too: Nodrail carries its messages to the URL, so no host file holds the URL or a header. The exception is a remote server with `sign_in: host`, which [the host runs itself](#remote-servers-that-sign-in-with-oauth).
- **Called as:** tool `<connection>`, operation `<tool>`, resource from the argument `resource.from` names, in rules.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
  - ./policies/handbook.yaml
connections:
  handbook:
    command: nodrail
    args: [connector, files-search, --folder, ./handbook]
    operations:
      search: { resource: { kind: collection, from: collection } }
```

```yaml policies/handbook.yaml
- rule: Search the public handbook
  tool: handbook
  operation: search
  resource: { kind: collection, match: exact, value: public }
  effect: allow
```

```markdown handbook/public/returns.md
Returns are free within 30 days.
```

## Full example

A connection with a secret and a contract on its arguments, one given to only one agent, and a memory provider whose data agents reach only through it.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
  - ./policies/tools.yaml
shapes:
  refund-args:
    properties:
      invoice: { type: string, max: 40, report: true }
      amount:
        { type: integer, min: 1, max: 100000, unit: usd_cents, report: true }
connections:
  billing:
    command: node
    args: [./connectors/billing.mjs]
    env:
      BILLING_URL: https://billing.internal.example/api
      BILLING_TOKEN: { fromEnv: BILLING_TOKEN }
    operations:
      refund:
        resource: { kind: invoice, from: invoice }
        input: refund-args
      lookup: { resource: { kind: invoice, from: invoice } }
  support-memory:
    command: npx
    args: [-y, "@modelcontextprotocol/server-memory@2.2.1"]
    env:
      MEMORY_FILE_PATH: ./memory/support.jsonl
    operations:
      search_nodes: {}
      create_entities: {}
    data: [./memory/support.jsonl]
  handbook:
    url: https://mcp.handbook.example.com/mcp
    bearer: { fromEnv: HANDBOOK_TOKEN }
    headers:
      X-Team: support
    operations:
      search: { resource: { kind: collection, from: collection } }
agentConnections:
  support:
    [support-memory, handbook, { connection: billing, operations: [lookup] }]
  finance: [billing]
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: support }
spec: { instructions: ./support.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: finance }
spec: { instructions: ./finance.md }
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: desk }
spec:
  entry: support
  members: [support, finance]
  handoffs: [{ from: support, to: finance }]
```

```markdown support.md
Answer the customer. Hand refunds to finance.
```

```markdown finance.md
Refund what support hands you, up to the limit.
```

```js connectors/billing.mjs
// The billing connector: an MCP server over stdio (not shown).
```

```yaml policies/tools.yaml
- required_engine_version: 4
- rule: Look invoices up
  tool: billing
  operation: lookup
  resource: { kind: invoice, match: any }
  effect: allow
- rule: Small refunds
  agent: finance
  tool: billing
  operation: refund
  resource: { kind: invoice, match: any }
  where: { input.amount: { max: 5000 } }
  effect: allow
- rule: Support remembers
  agent: support
  tool: support-memory
  operation: search_nodes
  resource: { kind: mcp_tool, match: any }
  effect: allow
```

## Fields

| Field                                                      | Type                                     | Default                               | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------- | ---------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `connections.<name>`                                       | object                                   | none                                  | One connection. The name is the MCP server's (`mcp__<name>__<tool>`): lowercase letters, digits and `-`, never `claude-code`, `codex`, `files`, `shell` or `web`.                                                                                                                                                                                                                                                                                            |
| `connections.<name>.command`                               | text, at most 300                        | required, or `url`                    | The program that runs the server over stdio, such as `node`, `npx` or `nodrail`. A project file it names is locked; a program from `PATH` isn't part of the project.                                                                                                                                                                                                                                                                                         |
| `connections.<name>.args[]`                                | text, at most 50                         | `[]`                                  | Its arguments. A `./` path is a project file, locked like the rest; a folder it names is data, read but not locked.                                                                                                                                                                                                                                                                                                                                          |
| `connections.<name>.env.<VARIABLE>`                        | text, or a secret reference              | `{}`                                  | Its environment. A plain value is written as it is; a secret is `{ fromEnv: NAME }` or `{ fromKeychain: { service, account } }` (macOS), read only when the host starts it.                                                                                                                                                                                                                                                                                  |
| `connections.<name>.env.<VARIABLE>.fromEnv`                | an environment variable's name           | none                                  | Read the secret from this variable of the environment the host runs in.                                                                                                                                                                                                                                                                                                                                                                                      |
| `connections.<name>.env.<VARIABLE>.fromKeychain.service`   | text                                     | required                              | A macOS Keychain generic password's service.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `connections.<name>.env.<VARIABLE>.fromKeychain.account`   | text                                     | none                                  | Its account.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `connections.<name>.operations.<tool>`                     | object                                   | required                              | Every tool agents may call, by the server's own lowercase name; at least one. Any other tool is denied. `{}` when it names no resource.                                                                                                                                                                                                                                                                                                                      |
| `connections.<name>.operations.<tool>.resource.kind`       | lowercase name                           | required                              | The kind of thing the call acts on, as rules name it (`collection`, `invoice`). Without `resource`, the kind is `mcp_tool`.                                                                                                                                                                                                                                                                                                                                  |
| `connections.<name>.operations.<tool>.resource.from`       | an argument's name                       | required                              | The argument that holds the resource's id. A call without it is denied.                                                                                                                                                                                                                                                                                                                                                                                      |
| `connections.<name>.operations.<tool>.input`               | a shape's name                           | none                                  | The [shape](shapes.md) of the arguments. The hook checks them before any rule, and rules read them with `where: { input.<path>: … }`.                                                                                                                                                                                                                                                                                                                        |
| `connections.<name>.operations.<tool>.output`              | a shape's name                           | none                                  | The shape of the result, checked only by the connection Nodrail runs ([mediated connections](../connectors.md)); an invalid result is withheld from the agent.                                                                                                                                                                                                                                                                                               |
| `connections.<name>.data[]`                                | `./` paths, 1 to 20                      | none                                  | What the server keeps, such as a memory file. Agents reach it only through the connection; it is never locked and never removed.                                                                                                                                                                                                                                                                                                                             |
| `connections.<name>.url`                                   | an `https://` URL, at most 2000          | none                                  | A remote MCP server, over streamable HTTP, in place of `command`. Printable ASCII with no space or `\`, a host in other letters in its `xn--` form and with no `%`. No user, password or `#` in it. Nodrail keeps the address as it is read: `https://MCP.Example.com:443/a/../mcp` becomes `https://mcp.example.com/mcp`. It takes `headers` and `bearer`, not `args`, `env` or `data`. Nodrail sends its headers only to this URL and follows no redirect. |
| `connections.<name>.headers.<Header>`                      | text, or a secret reference              | `{}`                                  | Headers sent to the remote server, as `env` is: a plain value, or `{ fromEnv: NAME }` or `{ fromKeychain: … }`, read when the host starts it. Not `Accept`, `Content-Type`, `Host` or the MCP session headers, which Nodrail sets.                                                                                                                                                                                                                           |
| `connections.<name>.headers.<Header>.fromEnv`              | an environment variable's name           | none                                  | Read the header's value from this variable of the environment the host runs in.                                                                                                                                                                                                                                                                                                                                                                              |
| `connections.<name>.headers.<Header>.fromKeychain.service` | text                                     | required                              | A macOS Keychain generic password's service.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `connections.<name>.headers.<Header>.fromKeychain.account` | text                                     | none                                  | Its account.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `connections.<name>.bearer`                                | a secret reference                       | none                                  | A secret sent to the remote server as `Authorization: Bearer <secret>`. Say it or an `Authorization` header, not both.                                                                                                                                                                                                                                                                                                                                       |
| `connections.<name>.bearer.fromEnv`                        | an environment variable's name           | none                                  | Read the token from this variable of the environment the host runs in.                                                                                                                                                                                                                                                                                                                                                                                       |
| `connections.<name>.bearer.fromKeychain.service`           | text                                     | required                              | A macOS Keychain generic password's service.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `connections.<name>.bearer.fromKeychain.account`           | text                                     | none                                  | Its account.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `connections.<name>.sign_in`                               | `host`                                   | none                                  | The host connects to `url` itself and does the sign-in (OAuth). Claude Code and Codex. Engine level 13. No `bearer`, no `Authorization` header, no `input` or `output`; a secret header only by `fromEnv`; `http://` is accepted for `localhost`, `127.0.0.1` and `[::1]`. See [below](#remote-servers-that-sign-in-with-oauth).                                                                                                                             |
| `agentConnections.<agent>[]`                               | connection names, or objects, at most 50 | every member may use every connection | The connections each agent may use. Any other member is denied them; the rules still decide each call.                                                                                                                                                                                                                                                                                                                                                       |
| `agentConnections.<agent>[].connection`                    | a connection's name                      | required                              | In the object form: the connection.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `agentConnections.<agent>[].operations[]`                  | tool names, 1 to 100                     | required                              | Only these of its operations.                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Remote servers that sign in with OAuth

Nodrail does no OAuth. When it runs the connection, it signs in with what you declare: static `headers`, or a `bearer` token. For a server that takes only OAuth, let the host run it:

```yaml nodrail.yaml
kind: nodrail.project/v1
imports:
  - "@nodrail/read-only"
connections:
  tracker:
    url: https://mcp.tracker.example.com/mcp
    sign_in: host
    operations:
      search_issues: {}
```

`apply` writes the host's own remote entry. Then sign in yourself, once on each machine:

| Host        | Command                    |
| ----------- | -------------------------- |
| Claude Code | `claude mcp login tracker` |
| Codex       | `codex mcp login tracker`  |

The host opens the sign-in, keeps the token and renews it. Nodrail starts no sign-in, and never reads, stores or sends that token. Copilot isn't supported here yet: `plan` stops. A job with nobody to sign in can't use such a server unless the host is already signed in there.

What still holds, and what doesn't:

|                                                                                                  | Nodrail runs it                                                                         | The host runs it (`sign_in: host`) |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------- |
| An operation you didn't declare is denied; rules, gates, run limits and `agentConnections` apply | yes                                                                                     | yes                                |
| A missing `resource.from` argument is denied                                                     | yes                                                                                     | yes                                |
| `apply` checks the server has each declared operation                                            | yes                                                                                     | no: it would need the sign-in      |
| Messages go to the declared URL only, and a redirect is refused                                  | yes                                                                                     | the host decides                   |
| The agent sees only what you declared                                                            | no: it sees every tool the server lists, and a call to one you didn't declare is denied | no, the same                       |
| `input` and `output` contracts                                                                   | not on a remote server                                                                  | refused by `policy lock`           |

The hook judges the tool's name and its arguments before the call. It doesn't see what the server then does, and it can't hold back or check a result.

- **What you review:** `nodrail policy lock` lists the server, its URL, its headers by name, its operations and who connects to it. Each change to one is a permission change.
- **Where the URL is:** in the host's project file (`.mcp.json` or `.codex/config.toml`). The hook keeps agents from changing it, and `nodrail plan` shows a change made to it outside Nodrail.
- **A server of the same name in your own settings:** `nodrail plan` and `nodrail status` warn about one, for every connection, also one Nodrail runs, also one switched off. `-` and `_` count as the same, and for Claude Code every character but letters, digits, `_` and `-` counts as `_`, as in its tools' names. They read Claude Code's `~/.claude.json` (for every folder, and for this one) and Codex's `~/.codex/config.toml`, and print only its name. By Claude Code's documentation, a server you added for this folder is used instead of the declared one, and the declared one instead of one you added for every folder. Codex (0.177) merges the two setting by setting, so a header of yours can go to the declared server, or the declared one is off because yours is, or it doesn't start when they don't fit together. When the two names only count as the same, the hook takes a call to either as the connection's.
- **What is refused:** a `${…}` in the URL or in a plain header, which the host would replace with a value nobody reviewed, and a URL or header value that looks like a secret. Any plain value is refused in a header or query parameter whose name says it is one (`token`, `auth`, `session`, `cookie`, `-key`…): use `fromEnv` in a header. A secret in the URL's path isn't detected, unless it has the shape of a well-known token.
- **Redirects:** Nodrail can't refuse one here. If the server answers with a redirect, the host decides whether to follow it, and what it sends there.
- **Only streamable HTTP:** a server that speaks only SSE, MCP's older transport, isn't supported, with or without `sign_in`.
- **A client made in advance:** a server that won't register the host as a client by itself needs a client ID, which a connection can't carry yet.

## How it is enforced

- `plan` starts nothing and reads no secret: it shows each command line or URL and which secret goes where, and whether each is set. `apply`, once you accept, starts each connection once (except one with `sign_in: host`) to list its tools and stops before writing anything if a declared operation or its resource argument is missing.
- The hook judges each call as the agent the host says made it: an undeclared operation, a missing resource argument, or invalid `input` is denied before any rule; then the rules decide.
- A connection gets only the environment it declares, its secrets resolved, plus `PATH`, `HOME` and the locale.
- `data` paths are kept from every agent's file tools and shell commands; only the connection reaches them.
- A remote server (`url`) is a permission change: `nodrail policy lock` lists a new one, or a change to its URL, headers, operations, what an operation's `resource` names or who connects to it, under **Remote servers**, compared with the `nodrail.yaml` the committed lock was made from, and again each time until you commit. When that `nodrail.yaml` can't be found (a shallow clone, a history where the two were committed apart, or no git), it says so: each server is then shown as added, and one that is gone can't be shown. Control and invisible characters are written out (`\u202e`), in `plan`, `status` and errors too, so a name can't change what you read. The lock asks for engine level 9, or 13 with `sign_in: host`. The URL is in `nodrail.yaml`, so it is locked with it. A remote server's operations can't declare `input` or `output` yet: plan stops rather than leave the check unenforced, and with `sign_in: host`, so does `policy lock`.

## Commands

- `nodrail plan` and `apply`: set connections up, as above.
- `nodrail connection run <name>`: what each host runs; you don't run it yourself.
- `nodrail contracts validate input:<connection>.<tool> <file>`: check sample arguments.

## See also

- [Tool connections](../playbooks.md#tool-connections-preview), [Search connectors](../playbooks.md#search-connectors-preview), [Memory](../playbooks.md#memory-preview).
- [Mediated connections](../connectors.md): results, records and budgets on calls.
- [Plugins](plugins.md): servers that come inside a host plugin.
