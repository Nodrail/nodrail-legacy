// A path in a command counts however the shell would come to it: the guard
// reads the line as written, and as the shell has it.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { namedSetup } from "../src/named-setup.ts";
import { setupGuard } from "../src/rules-guard.ts";
import { spelledLines } from "../src/shell-spelling.ts";

const root = realpathSync.native(
  mkdtempSync(join(tmpdir(), "nodrail-spelling-")),
);
for (const folder of [".nodrail", "evil/.nodrail", "evil/.claude", "build"])
  mkdirSync(join(root, folder), { recursive: true });
writeFileSync(join(root, "evil/.nodrail/effective.yaml"), "");
writeFileSync(join(root, "build/app.js"), "");
const list = join(root, ".nodrail/protected.txt");
writeFileSync(list, ".nodrail\n.claude\nnodrail.yaml\n");
const guard = setupGuard(list);
const FOLDERS = { HOME: "/home/me", CLAUDE_PROJECT_DIR: root };

describe("a line as the shell has it", () => {
  test.each([
    [String.raw`cp a \.x/b`, "cp a .x/b"],
    [String.raw`cp a .x\y/b`, "cp a .xy/b"],
    [`cp a ".x"/'y'`, "cp a .x/y"],
    [String.raw`cp a $'\x2ex/b'`, "cp a .x/b"],
    ["cp a {b,.c}/d", "cp a b/d .c/d"],
    ["cp a '{b,c}'", "cp a '{b,c}'"],
    ["cp a $HOME/b", "cp a /home/me/b"],
    ['cp a "${HOME}"/b', "cp a /home/me/b"],
    ["cp a $PWD/b", "cp a ./b"],
    ['cp a "$(pwd)"/b', "cp a ./b"],
    ["cp a '$HOME/b'", "cp a '$HOME/b'"],
    ["cp a $OTHER/b", "cp a $OTHER/b"],
    ['cp "a b" c', "cp 'a b' c"],
    ["cp a b # it's", "cp a b "],
  ])("%s", (line, spelled) => {
    expect([line, ...spelledLines(line, FOLDERS)]).toContain(spelled);
  });

  test("lines inside quotes and substitutions are read too", () => {
    expect(
      spelledLines(String.raw`sh -c "cp a \\.x" && echo "$(rm \.y)"`, FOLDERS),
    ).toEqual(expect.arrayContaining(["cp a .x", "rm .y"]));
  });

  test("a line of any shape ends, and soon", () => {
    const started = Date.now();
    for (const line of [
      "$(".repeat(5000),
      '"'.repeat(9999),
      "`'\"".repeat(3000),
      "{a,b}".repeat(2000),
      "\\",
      "$",
      "$'\\",
    ])
      expect(spelledLines(line, FOLDERS).length).toBeLessThanOrEqual(64);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("the setup is out of reach by any of them", () => {
  test.each([
    String.raw`cp a \.nodrail/effective.yaml`,
    String.raw`cp a .nod\rail/effective.yaml`,
    String.raw`cp a .nodrail\/effective.yaml # it's`,
    "cat a | tee .{nodrail,x}/effective.yaml",
    "cat a | tee {.nodrail,x}/effective.yaml",
    String.raw`cp a $'\x2enodrail/effective.yaml'`,
    String.raw`sh -c "cp a \\.nodrail/effective.yaml"`,
    String.raw`echo "$(cp a \.nodrail/effective.yaml)"`,
    "cp a $HOME/.nodrail/x",
    'cp a "${HOME}/.nodrail/x"',
    "cp -R evil/. $PWD",
    'cp -R evil/. "${PWD}/"',
    "cp -R evil/. $(pwd)",
    'cp -R evil/. "$CLAUDE_PROJECT_DIR"',
    "cp -R evil/. ${CLAUDE_PROJECT_DIR}",
    "rsync -a evil/ $PWD/",
    "tar xf a.tar -C $PWD",
    String.raw`cd build && cp a ../\.nodrail/effective.yaml`,
    "D=.nodrail; cp a $D/effective.yaml",
    "A=.nod; cp a ${A}rail/effective.yaml",
    "D=$PWD; cp -R evil/. $D",
    'D=x; D=$PWD; cp -R evil/. "$D"',
    "for d in x .nod; do cp a ${d}rail/effective.yaml; done",
    "cp -R evil/. ${PWD%/}",
    "cp -R evil/. ${NOT_SET:-$PWD}",
    "cp -R evil/. ~+",
    'cp -R evil/. "$(git rev-parse --show-toplevel)"',
    "cp a .(nodrail|x)/effective.yaml",
    "cp a .@(nodrail|x)/effective.yaml",
  ])("%s", (command) => {
    expect(namedSetup(command, root, guard)).not.toBeNull();
  });

  test.each([
    'cp a "$(node pick.mjs)"',
    "cp a $1",
    'echo 1 > "$(node pick.mjs)"',
    "cat a | tee $(node pick.mjs)/effective.yaml",
    "cp a ./$(node pick.mjs)",
    "read -r X; mv a $X",
    "tar xf a.tar -C $(node pick.mjs)",
  ])("nor by a write where the hook can't read: %s", (command) => {
    expect(namedSetup(command, root, guard)).not.toBeNull();
  });

  test.each([
    'T=$(mktemp -d) && cp -R build "$T/" && rm -rf "$T"',
    "cp a $(node pick.mjs)/app.js",
    "cp a build/$(node pick.mjs)",
    'for f in build/*.js; do cp "$f" "$f.bak"; done',
    'for f in build/*.js; do rm "$f"; done',
    "OUT=public; cp -R build/. $OUT/",
    'echo "$(node pick.mjs)"',
    "npm test -- $(node pick.mjs)",
    "cat $(node pick.mjs)",
  ])("what it can tell apart goes ahead: %s", (command) => {
    expect(namedSetup(command, root, guard)).toBeNull();
  });

  test.each([
    "cp -R build/. $PWD",
    "cp -R build $HOME/backup",
    "rsync -a build/ $PWD/public/",
    "tar xf a.tar -C $HOME/tmp",
    "mkdir -p {src,test}/{unit,e2e}",
    "npm install --prefix $PWD/tools",
    "ls $PWD $HOME",
    String.raw`find . -name \*.ts -exec wc -l {} \;`,
    String.raw`git commit -m "fix: don't escape \$HOME"`,
    "git commit -m \"$(cat <<'EOF'\nfix: it's done\n\nBody (with parens).\nEOF\n)\"",
    `awk '{print $1, "it"}' a.txt`,
  ])("%s goes ahead", (command) => {
    expect(namedSetup(command, root, guard)).toBeNull();
  });
});
