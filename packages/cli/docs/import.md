# Bring your existing setup (preview)

You already have agents. `nodrail import` reads them, with their skills and MCP servers, from Claude Code, Codex and Copilot, and writes the `nodrail.yaml` that describes them. Your host files stay exactly as they are until you run `nodrail apply`.

```sh
nodrail import            # shows what it would do, then asks
nodrail add @nodrail/read-only
nodrail plan
nodrail apply
```

## What it reads

With no arguments, it reads this folder's own setup:

| Host        | Agents                      | Skills            | MCP servers                             | Left as it is                     |
| ----------- | --------------------------- | ----------------- | --------------------------------------- | --------------------------------- |
| Claude Code | `.claude/agents/*.md`       | `.claude/skills/` | `.mcp.json`                             | `CLAUDE.md`                       |
| Codex       | `.codex/agents/*.toml`      | `.agents/skills/` | `[mcp_servers]` in `.codex/config.toml` | `AGENTS.md`                       |
| Copilot     | `.github/agents/*.agent.md` | `.github/skills/` | `.github/mcp.json`                      | `.github/copilot-instructions.md` |

Point it anywhere else, too:

```sh
nodrail import ~/team/agents                       # a folder, walked
nodrail import --agents "~/work/**/review*.md"     # a glob: *, ** and ?
nodrail import --skills ~/team/skills --mcp ./servers.json
nodrail import --user                              # your own ~/.claude, ~/.codex, ~/.agents, ~/.copilot agents and skills
nodrail import --follow-links                      # also read agent files your host folders link to outside the project
nodrail import --plugin ./vendor/desk-kit          # a Claude Code plugin's agents, skills and MCP servers
```

`--agents`, `--skills` and `--mcp` can each be given more than once. A `.md` file is a Claude Code agent, a `.agent.md` file a Copilot one, and a `.toml` file a Codex one. It reads only what you point it at. `--user` reads your agents and skills, never your MCP configs, which hold more than servers.

### Links

By default a link is followed only when where it leads, its whole chain resolved, stays inside the project or inside the folder you pointed import at. So `.claude/agents/*.md` files that link to `skills/agents/` in the same project come through, each read once however it is reached. Nothing outside those folders is read.

A link that leads anywhere else is skipped and listed under **Skipped**, and the import goes on with everything else. A link that leads round in a loop, to nothing, or to something that isn't a regular file or folder, such as a device, is skipped the same way, naming the link and where it leads. So is such a file itself. A path you name on the command line, or a file import reads whole such as `.mcp.json`, that is such a link stops the import instead.

`--follow-links` follows one kind of link out of the project: an agent file in a host's own agents folder (`.claude/agents/*.md`, `.codex/agents/*.toml` or `.github/agents/*.agent.md`) that is itself a link to a regular file. It reads that file, read only. Use it when your agents live in a folder beside the project and those files link to them; such a link skipped without it says so. The agents are copied into the project, since `nodrail.yaml` names only files inside it. Every other link out stays skipped, also with `--follow-links`: a skill's files, a linked folder, and links in folders you point import at.

Each file import reads from outside the project, with `--follow-links`, `--user` or a folder you point it at, is listed under **Read from outside the project**, with where it is.

import leaves every link as it is, and takes over each agent link as a link, recording where it leads. By default `plan` then says that `apply` replaces the link itself with the file it writes; `destroy` puts the link back, also when it leads outside the project. To keep the links and have `apply` write through them instead, see [Links you keep](#links-you-keep). A host folder that is itself a link, such as a linked `.claude/skills/<skill>`, isn't taken over: `apply` doesn't write through a linked folder, so `plan` lists its files as conflicts until you remove the link.

### Notes beside your agents

A `.md` file with no frontmatter, or with frontmatter that has neither a `name` nor a `description`, isn't an agent: notes, archives and references kept beside agents are skipped and listed under **Skipped**. Frontmatter that isn't valid YAML is skipped the same way when it has no `name:` or `description:` line, since it is a note's; when it has one, it is an agent's broken file and stops the import, naming the file. An agent file over 1 MB is skipped too. A skill file over 1 MB is listed under **Can't carry over**: the skill is copied without it. `--strict` stops when any file is skipped, so point import at the agent files alone.

## Agents read where they are

An agent file already in the project, outside the folders nodrail writes (for example `skills/agents/reviewer.md`, or what a `.claude/agents` link leads to), isn't copied: its Agent is written with `from`, and `plan` reads that file each time. Keep editing it there. The same goes for a skill folder in the project outside those folders: the Agent names it where it is. Files from outside the project, and agent files inside `.claude/agents`, `.codex/agents` or `.github/agents` themselves, are copied in as below. `--copy` copies everything, as import did before `from`. See [an Agent read from a host file](playbooks.md#give-the-roles-to-your-agents-preview) and `nodrail eject` to write one out in full later.

## What it writes

- `nodrail.yaml`, with the hosts it found (`runtime` or `runtimes`), the resources and the connections.
- `agents/agents.yaml`: an `Agent` for each agent, and a `Team` named `imported` with all of them as members, no handoffs and no `entry`, so your sessions start as your own, as they did.
- `agents/<name>.md`: each agent's instructions, exactly as written.
- `agents/skills/<skill>/`: each skill an agent preloads, copied.

`--into <folder>` puts them somewhere else. Everything `nodrail.yaml` names is a file in the project, so a folder outside it, or your user folders, are copied in, never referenced. It won't write over a `nodrail.yaml` or another file that is already there with other content unless you pass `--force`.

Each agent keeps its `description`, instructions, `model`, `effort`, `maxTurns`, `tools`, `disallowedTools` and the skills it preloads. See [host-native limits](playbooks.md#give-the-roles-to-your-agents-preview) for how each host takes them.

## The same agent on several hosts

An agent with the same name on several hosts becomes one `Agent`. Each field is compared only between the hosts that can say it: Codex has no tool list, and Copilot has no effort, so their silence isn't a difference. Copilot's tool names (`read`, `search`, `execute`, `server/tool`…) are read as Claude Code's (`Read`, `Grep` and `Glob`, `Bash`, `mcp__server__tool`), which Copilot also takes.

When they differ, import shows both files and stops. Make them agree, or choose with `--prefer claude`, `--prefer codex` or `--prefer copilot`: the plan then says which field came from where. Two agents of the same name on the same host, say one in the project and one you pointed at, always stop it, naming both files.

## What it can't carry

Every field, file or server Nodrail has no place for is listed under **Can't carry over**, never dropped quietly. `--strict` stops when there is any. For example:

- a field such as `color`, `memory`, `isolation` or Codex's `sandbox_mode`;
- `permissionMode`: what an agent may do is your policy's to decide, on every call, so the host's permission mode isn't carried;
- an agent's own `hooks` and `mcpServers`: put what the hooks check in rules or [checks](objects/checks.md), and declare the servers under `connections`;
- a remote MCP server at an `http://` URL, or an SSE one: a connection reaches a remote server only at an `https://` URL, over streamable HTTP, never SSE. One that signs in with OAuth is carried as its URL alone: add [`sign_in: host`](objects/connections.md#remote-servers-that-sign-in-with-oauth) to it, so the host signs in. One at an `https://` URL is carried with its headers, each read from the variable it names (`Bearer ${TOKEN}` becomes `bearer`), and Codex's `bearer_token_env_var` and `env_http_headers` too;
- a value written into a remote server's header: it is never copied, and the connection reads it from a variable named after the header;
- an MCP server no agent's tools name: a connection lists the tools agents may call (`mcp__<server>__<tool>`), so add it under `connections` with its operations;
- a value written into an MCP server's `env`: it is never copied, and the connection reads the variable of the same name from your environment;
- a skill from outside the project's own host folders that [runs commands or allows tools by itself](#skills-that-run-commands-by-themselves), until you name it;
- a skill no agent preloads: one in the project stays where it is, the host keeps offering it, and your policy decides which agents may load it. One you pointed at with `--skills` isn't copied. A plugin's is carried: see below.

## A Claude Code plugin

`--plugin <folder>` reads a Claude Code plugin, a folder with `.claude-plugin/plugin.json`, as if its agents, skills and MCP servers were the project's own: its `agents/`, `skills/` and `.mcp.json` (or the `agents`, `skills` and `mcpServers` its manifest names). It can be given more than once. Every path in the manifest must stay in the plugin's folder, links followed: one that doesn't stops the import, whichever part it is for.

- **Agents** become Agents, read `from` their files when the plugin is in the project, copied in otherwise.
- **Skills** its agents preload come with them. Every other skill is copied to `.claude/skills/<name>/`, so it is still there once you uninstall the plugin. Import lists each under **Project skills** with its files. They are yours from then on: `apply` and `destroy` leave them. One already there with other content stops the import, and so does one whose name differs only in case from another skill's, as both would be one folder on macOS and Windows.
- **MCP servers** become connections. A tool an agent names as Claude Code names a plugin's (`mcp__plugin_<plugin>_<server>__<tool>`) is renamed as its connection names it (`mcp__<server>__<tool>`). A server that runs from `${CLAUDE_PLUGIN_ROOT}` is carried with the plugin's folder in its place when the plugin is in the project; from a plugin outside the project it isn't carried, so copy the plugin in first.
- **Hooks** aren't carried. While the plugin stays installed they keep running beside Nodrail's hook, which judges agents' tool calls, not what another hook runs; put what they check in rules or checks to have Nodrail enforce it.
- **Commands**, output styles and every other part of the plugin aren't carried either, each named under **Can't carry over**.

A plugin's skills are someone else's instructions and scripts. Import copies them as they are, without execute permission, and doesn't judge what they say: read each before you commit it. Import never follows a link out of the plugin, also one to another file of your project, or writes through a link in `.claude/skills/`. It names what it leaves out: a link it doesn't follow, a file over 1 MB, a skill's own `.git`, a skill whose folder name has anything but letters, digits, `-` and `_`. It names a `.claude` folder inside a skill, which a host working there may load as its own setup. A long list of files is shortened; `--dry-run --json` lists them all. A skill that names `${CLAUDE_PLUGIN_ROOT}` is copied and listed under **Can't carry over**, as only an installed plugin has that folder: change it to a path in the project.

Once `nodrail.yaml` carries its agents and skills, uninstall the plugin, or the host offers each of them twice. To keep a plugin as a plugin instead, declare it under [`plugins`](objects/plugins.md).

### Skills that run commands by themselves

Your policy decides the tool calls agents make. A Claude Code skill can also do things that are not tool calls, so no rule decides them, also with a hook that denies every call:

- **`hooks`** in its frontmatter: Claude Code runs them while the skill is in use.
- **Commands in its text**, `` !`command` `` or a code block whose fence is followed by `!`: Claude Code runs them when the skill loads.

And **`allowed-tools`** lets the tools it names run without Claude Code asking you. The policy hook still judges those calls.

So import doesn't copy a skill that has any of them, or frontmatter it can't read, whether an agent preloads it or not. It lists what each one has under **Can't carry over**. Read the skill, then name it to copy it as it is, as in `nodrail import --plugin ./vendor/kit --allow-skill deploy`. `--allow-skill` can be given more than once.

Import looks for these anywhere in the skill's text, examples included, and takes a `SKILL.md` in any letter case, as macOS and Windows do. So it may hold back a skill that only shows such a command; it doesn't run anything to find out.

A skill this project already has is carried without being named only when every host `nodrail.yaml` is for loads it today: Claude Code from `.claude/skills`, Codex from `.agents/skills`, Copilot from either or `.github/skills`. `apply` gives each of those hosts a copy, so a skill only Codex has would be new to Claude Code, and waits. For one that is carried, import lists what it has under **Notes**. Read those again before you add a host to `nodrail.yaml`.

## Your host files, after apply

import changes none of your host files. It records the agent files, skills and `.mcp.json` servers `nodrail.yaml` now describes in `.nodrail/adopted.json`, with a copy of each in `.nodrail/adopted/`. The record is version 2 once it holds a link that leads outside the project; an older nodrail then refuses it. Then:

- `plan` marks each of those agent files `~`: apply rewrites it from `nodrail.yaml`, with a header naming its source. Its fields and instructions stay the same. The skills it copied are `=`, unchanged. No file is `!` because import took it over.
- `apply` writes them, and owns them from then on.
- `destroy` puts each file and server entry back as it was before import, from its copy. It keeps `.nodrail/adopted.json` and the copies, so the project is as import left it and `apply` sets it up again, and says so. Remove both to treat those files as yours again: `apply` then leaves them as they are. A file or server entry you remove while nodrail holds none of it, after `destroy` or before the first `apply`, stays removed: `plan` names it as a conflict until you restore it or take its entry out of `.nodrail/adopted.json`.

### Links you keep

When `.claude/agents/*.md` link to agent files you keep elsewhere, such as a folder beside the project shared with other tools, you can keep the links. Add this to `nodrail.yaml`, then run `nodrail policy lock`:

```yaml
links: write-through
```

`apply` then writes each agent file through its link, in place, to the file the link led to when you imported it. The first time, it keeps a copy of that file in `.nodrail/adopted/`. `destroy` puts the file's content back exactly, and the link stays. An agent that leaves the team gets its file's content back the same way, and nodrail lets go of the link. `plan` marks each such file `~` and names the file it writes.

That file is outside the project: when it is shared, such as one in your user folders or a folder other projects link to, writing it changes it for every project and tool that uses it. And `apply` trusts the project's `.nodrail/adopted.json` for where each link led, as it trusts the project's hooks: review a change to either as you would a change to code.

It writes through a link only while the link still leads to the file recorded at import. A link that now leads anywhere else is `!`, and nothing is written there: point the link back, or import again with `--force` to take it over. A file the link leads to that changed since import, or that you can't write, is `!` too. A file edited after `apply` wrote it is kept by `destroy`, with its copy from before. A link inside the project is still replaced, since what it leads to may be a file `nodrail.yaml` reads. Once `apply` has written through a link, going back to `links: replace` (the default) is `!` until you run `nodrail destroy`, so the file it wrote is never left behind.

A file in a host's own agents folder that apply would write elsewhere, such as an agent file whose name isn't its agent's name, stays where it is, and import says the host would see both until you remove it. A file outside the hosts' folders, such as one in `skills/agents/`, isn't read by any host, so it isn't listed.
