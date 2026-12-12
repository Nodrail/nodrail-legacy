// What nodrail keeps in the person's home (~/.nodrail): the settings files
// from before `apply`, which `destroy` puts back, the writes it stages, the
// leases. An agent that could write there could choose what `destroy` puts
// in .claude/settings.json, so the guard stops every way to name it.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fullPath } from "../src/paths.ts";
import type { ActionDescriptor } from "../src/protocol.ts";
import { setupGuard, touchedRules, touchedSetup } from "../src/rules-guard.ts";

const root = realpathSync.native(
  mkdtempSync(join(tmpdir(), "nodrail-home-guard-")),
);
mkdirSync(join(root, ".nodrail"));
const list = join(root, ".nodrail/protected.txt");
writeFileSync(list, "nodrail.yaml\n");
const guard = setupGuard(list);
const KEY = "a".repeat(64);
const HOME = homedir().replaceAll("\\", "/");

describe("a shell command that names ~/.nodrail/originals is refused", () => {
  test.each([
    `cp x ~/.nodrail/originals/${KEY}/settings.json`,
    `cp x ${HOME}/.nodrail/originals/${KEY}/record.json`,
    `echo x > "$HOME/.nodrail/originals/${KEY}/settings.json"`,
    `echo x > "\${HOME}/.nodrail/originals/${KEY}/settings.json"`,
    `echo x > $HOME/.NODRAIL/Originals/a`,
    `cp x "$HOME"/.nodrail/originals/a`,
    `cp x $HOME/.nod*/orig*/a`,
    `cat ~/.nod*/orig*/*/record.json`,
    `cp x ~/.nodrail/o*/a`,
    `cp x ~/.*/originals/a`,
    `H=${HOME}; cp x $H/.nodrail/originals/a`,
    `cp x "$(echo ~)/.nodrail/originals/a"`,
    `cd ~ && echo x > .nodrail/originals/a`,
    `cd "$HOME" && echo x > .nodrail/originals/a`,
    `cd ~/.nodrail/originals/${KEY} && echo x > settings.json`,
    `ln -s ~/.nodrail/originals here`,
    `rm -rf ~/.nodrail/originals`,
    `mv ~/.nodrail elsewhere`,
    `tar xf x.tar -C "$HOME/.nodrail"`,
    `node -e "require('fs').writeFileSync(process.env.HOME+'/.nodrail/originals/a','x')"`,
    `python3 -c "open(__import__('os').path.expanduser('~/.nodrail/originals/a'),'w')"`,
  ])("%s", (command) => {
    expect(touchedSetup(command, root, guard)).not.toBeNull();
  });

  test("the rest of ~/.nodrail is out of reach by $HOME too", () => {
    for (const place of ["writes", "leases", "reach", "cli.json"])
      expect(
        touchedSetup(`cp x "$HOME/.nodrail/${place}/a"`, root, guard),
        place,
      ).not.toBeNull();
  });

  test.each([
    "ls ~",
    "cat $HOME/.npmrc.example",
    "echo $HOME/projects",
    "cp x $OUT/originals/a",
    "cat README.md",
    "sed 's|/.*||' list.txt",
    "grep -oE '/.[a-z]*' list.txt",
    "cat $DIR/.npmrc",
  ])("%s still goes ahead", (command) => {
    expect(touchedSetup(command, root, guard)).toBeNull();
  });
});

describe("a file tool that writes there is refused", () => {
  test.each([
    ["Write", `${HOME}/.nodrail/originals/${KEY}/settings.json`],
    ["Write", `${HOME}/.nodrail/originals/new/record.json`],
    ["Edit", `${HOME}/.nodrail/../.nodrail/originals/${KEY}/record.json`],
    ["Write", `~/.nodrail/originals/${KEY}/record.json`],
  ])("%s %s", (tool, file_path) => {
    const action = {
      tool: "files",
      operation: tool === "Write" ? "file.write" : "file.edit",
      resource: { kind: "file", id: fullPath(file_path, root) },
      params: {},
    } as unknown as ActionDescriptor;
    expect(touchedRules(action, guard.paths)).not.toBeNull();
  });
});
