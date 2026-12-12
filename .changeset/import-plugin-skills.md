---
"@nodrail/cli": minor
---

`nodrail import --plugin` copies the plugin's skills that no agent preloads to `.claude/skills/`, so they stay once the plugin is uninstalled. It lists each with its files, and names what it leaves out.

Import no longer copies a skill that has `hooks`, `allowed-tools` or commands of its own, also one an agent preloads, unless every host `nodrail.yaml` is for already loads it in this project: it lists what each has, and `--allow-skill <name>` copies it. A plugin whose manifest names a path outside its folder stops the import, and a link in a plugin to anything outside it, your project's other files included, isn't followed. A `SKILL.md` is found in any letter case. Names in the output are escaped.
