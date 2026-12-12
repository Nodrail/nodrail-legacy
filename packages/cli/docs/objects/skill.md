# Skill

A Skill is a folder of guidance an agent can load when it needs it: a `SKILL.md` with a `name` and a `description` in its frontmatter, and any files beside it. Skills are not a kind of their own in Nodrail: an [Agent](agent.md) lists the folders it uses in `spec.skills`, and `apply` copies each into the host's skills folder. Use a Skill for know-how several agents share, or that an agent needs only sometimes, and keep the agent's instructions short.

**Stability: preview.** It works and is tested, and may change in a minor release; the changelog says how. See [Stability tiers](README.md#stability-tiers).

- **Declared in:** an Agent's `spec.skills`, as `./` folders read from the resource file's folder.
- **Written to:** `.claude/skills/<skill>/` (Claude Code), `.agents/skills/<skill>/` (Codex), `.github/skills/<skill>/` (Copilot).
- **Protected:** each Skill's files are in the lock and in `.nodrail/protected.txt`, so no agent can change one with its file tools, except a [job](jobs.md) that lists the file under `changes`.

## Minimal example

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: writer }
spec:
  instructions: ./writer.md
  skills: [./skills/style]
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: docs }
spec: { entry: writer, members: [writer] }
```

```markdown writer.md
Write the docs page you were asked for.
```

```markdown skills/style/SKILL.md
---
name: style
description: The team's writing style. Use before writing any docs page.
---

Short sentences. Name things the way the code does.
```

## Full example

Two agents share one Skill, and one has a second of its own. A weekly [job](jobs.md) may edit the shared Skill's `SKILL.md`, and only that file.

```yaml nodrail.yaml
kind: nodrail.project/v1
runtime: claude-code
resources: ./resources.yaml
imports:
  - "@nodrail/read-only"
jobs:
  refresh-style:
    on: [{ manual: {} }]
    runs_on: local
    agent: writer
    host: claude-code
    brief:
      template: "Tighten the style skill using this week's review comments."
    changes: [skills/style/SKILL.md]
```

```yaml resources.yaml
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: writer }
spec:
  instructions: ./writer.md
  skills: [./skills/style]
---
apiVersion: nodrail.com/v1alpha1
kind: Agent
metadata: { name: editor }
spec:
  instructions: ./editor.md
  skills: [./skills/style, ./skills/links]
---
apiVersion: nodrail.com/v1alpha1
kind: Team
metadata: { name: docs }
spec:
  entry: writer
  members: [writer, editor]
  handoffs: [{ from: writer, to: editor }]
```

```markdown writer.md
Write the page, then start the editor.
```

```markdown editor.md
Edit the page against the style and links skills.
```

```markdown skills/style/SKILL.md
---
name: style
description: The team's writing style. Use before writing any docs page.
---

Short sentences. Name things the way the code does.
```

```markdown skills/links/SKILL.md
---
name: links
description: How to link between docs pages.
---

Link with relative paths, and to a heading when it helps.
```

## Fields

| Field           | Type                          | Default | Meaning                                                                                             |
| --------------- | ----------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `spec.skills[]` | `./` folder paths, at most 20 | `[]`    | On an [Agent](agent.md): each folder holds a `SKILL.md`. The folder may hold no links.              |
| `skills[]`      | `.md` paths, at most 20       | none    | In a [module manifest](modules.md): guidance shipped with the module. Installing it grants nothing. |

A Skill's own `SKILL.md` frontmatter (`name`, `description`) is the host's format; Nodrail copies it as it is.

## How it is enforced

- `plan` checks each folder exists, holds a `SKILL.md` and no links, and isn't in a folder `apply` writes (`.claude`, `.codex`, `.agents`, `.nodrail`).
- The lock pins every file of every Skill, so an edit is a change `nodrail policy lock` shows and the next `apply` writes out.
- The setup guard denies agents' file tools and shell commands that name a Skill's files. A job's `changes` is the one exception, in that job's own verified session.
- A Skill an agent loads is guidance, not permission: the rules decide each tool call the agent makes with it. They don't decide what Claude Code runs for the Skill itself: `hooks` in its frontmatter, and commands in its text (`` !`command` ``). Read a Skill you didn't write before you add it; `nodrail import` [holds back](../import.md#skills-that-run-commands-by-themselves) one that has any.

## Commands

- `nodrail plan` lists the Skills it would copy for each host.
- `nodrail import` brings a project's existing host skills in as Agent skills ([import](../import.md)).

## See also

- [Learnings](../learnings.md): a scheduled job that proposes a Skill change as a pull request.
- [Jobs: changing a Skill](../jobs.md#changing-a-skill-changes).
