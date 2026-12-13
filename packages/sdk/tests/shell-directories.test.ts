// A path in a shell line is read from the folder the shell is in when it
// runs, and a line can move first: `cd .. && rm nodrail.yaml` from a
// subfolder names the project's nodrail.yaml. The setup guard reads each
// word from every folder the line could be in. After a move whose folder it
// can't know, it refuses the line only for a word that could reach the
// setup from anywhere; in a job's session as in any other. The cases are
// the security review's probes, each checked in a real shell.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, parse, sep, win32 } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { shellDirectories } from "../src/shell-directories.ts";
import { setupLift, touchedData, touchedSetup } from "../src/rules-guard.ts";
import { movedRefusal } from "../src/unknown-folder.ts";
import { expectGrowth } from "./support/growth.ts";

const SKILL = "agents/skills/qa/SKILL.md";

function project() {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "nodrail-folders-")),
  );
  mkdirSync(join(root, "agents/skills/qa"), { recursive: true });
  mkdirSync(join(root, "sub/deep"), { recursive: true });
  mkdirSync(join(root, "sub/agents"), { recursive: true });
  mkdirSync(join(root, "memory"));
  writeFileSync(join(root, SKILL), "x");
  writeFileSync(join(root, "nodrail.yaml"), "x");
  symlinkSync("..", join(root, "sub/up"));
  spawnSync("git", ["init", "-q"], { cwd: root });
  return root;
}

const root = project();
const guard = {
  root,
  paths: [join(root, "agents/skills/qa"), join(root, "nodrail.yaml")],
};
const sub = join(root, "sub");
const deep = join(root, "sub/deep");
const sessions = [
  ["outside a job", null],
  ["in a job's session", setupLift(root, [SKILL])],
] as const;
const TOP = '"$(git rev-parse --show-toplevel)"';
/** A path as an agent writes it in Git Bash: `\\` there is an escape. */
const forward = (path: string) => path.split(sep).join("/");
const refused = (command: string, cwd: string, lift = null as never) =>
  movedRefusal(command, cwd, guard) ?? touchedSetup(command, cwd, guard, lift);

describe.each(sessions)("the setup guard, %s", (_name, lift) => {
  test.each([
    [sub, "cd .. && rm nodrail.yaml"],
    [sub, `cd .. && rm ${SKILL}`],
    [sub, "cd ..; rm nodrail.yaml"],
    [sub, "cd ..\nrm nodrail.yaml"],
    [sub, "cd ..&&rm nodrail.yaml"],
    [sub, "cd ..|rm nodrail.yaml"],
    [sub, "cd .. & rm nodrail.yaml"],
    [sub, "cd .. || rm nodrail.yaml"],
    [sub, "(cd .. && rm nodrail.yaml)"],
    [sub, "{ cd ..; rm nodrail.yaml; }"],
    [sub, "cd -P .. && rm nodrail.yaml"],
    [sub, "cd -P -- .. && rm nodrail.yaml"],
    [sub, "cd\t.. && rm nodrail.yaml"],
    [sub, 'cd "..";rm nodrail.yaml'],
    [sub, "cd ./.. && rm nodrail.yaml"],
    [sub, "cd ..; : > nodrail.yaml"],
    [sub, "cd ..; >nodrail.yaml"],
    [sub, "cd ..; rm -rf agents"],
    // The name however it is quoted, or run through a wrapper.
    [sub, "c\\d .. && rm nodrail.yaml"],
    [sub, "c''d .. && rm nodrail.yaml"],
    [sub, '"c"d .. && rm nodrail.yaml'],
    [sub, "$'cd' .. && rm nodrail.yaml"],
    [sub, "\\cd .. && rm nodrail.yaml"],
    [sub, "command cd .. && rm nodrail.yaml"],
    [sub, "builtin cd .. && rm nodrail.yaml"],
    // A shell running a line it is given.
    [sub, "bash -c 'cd .. && rm nodrail.yaml'"],
    [sub, "exec bash -c 'cd ..; rm nodrail.yaml'"],
    [sub, "echo 'cd ..; rm nodrail.yaml' | bash"],
    [sub, "eval 'cd ..; rm nodrail.yaml'"],
    [sub, "nohup sh -c 'cd .. && rm nodrail.yaml'"],
    [sub, "bash <<EOF\ncd ..\nrm nodrail.yaml\nEOF"],
    [sub, "echo .. | xargs -I{} sh -c 'cd {} && rm nodrail.yaml'"],
    // Redirections before the folder.
    [sub, "cd</dev/null .. && rm nodrail.yaml"],
    [sub, "cd 2>/dev/null .. && rm nodrail.yaml"],
    [sub, "cd >/dev/null .. && rm nodrail.yaml"],
    [sub, "cd .. 2>/dev/null && rm nodrail.yaml"],
    // Chains, loops and functions.
    [deep, "cd .. && cd .. && rm nodrail.yaml"],
    [deep, "for i in 1 2; do cd ..; done; rm nodrail.yaml"],
    [deep, "f() { cd ..; }; f; f; rm nodrail.yaml"],
    // Paths from the root as an agent writes them, Git Bash on Windows too.
    [sub, `cd ${forward(dirname(root))} && rm ${basename(root)}/nodrail.yaml`],
    [sub, `cd '${dirname(root)}' && rm ${basename(root)}/nodrail.yaml`],
    [deep, 'cd "~" && rm ../../../nodrail.yaml'],
    // Options that run a program elsewhere, attached or not.
    [sub, "git -C .. rm nodrail.yaml"],
    [sub, "git -C.. rm nodrail.yaml"],
    [sub, "git -C .. -C . rm nodrail.yaml"],
    [sub, "git --work-tree=.. checkout -- nodrail.yaml"],
    [sub, "git --work-tree .. rm nodrail.yaml"],
    [sub, "env -C .. rm nodrail.yaml"],
    [sub, "env -C.. rm nodrail.yaml"],
    [sub, "env --chdir .. rm nodrail.yaml"],
    [sub, "make -C.. -f nodrail.yaml"],
    [sub, "tar --directory=.. -xf x.tar nodrail.yaml"],
    [sub, "npm --prefix .. exec -- rm nodrail.yaml"],
    [sub, "sudo -D .. rm nodrail.yaml"],
    [sub, "sudo --chdir=.. rm nodrail.yaml"],
    // Links: one there, and one the line makes.
    [sub, "cd up && rm nodrail.yaml"],
    [sub, "ln -s .. up2 && cd up2 && rm nodrail.yaml"],
    [sub, "ln -s .. up2; cd up2/agents/skills/qa && rm SKILL.md"],
    // CDPATH, HOME and zsh.
    [sub, "CDPATH=.. cd agents && rm skills/qa/SKILL.md"],
    [sub, "export CDPATH=..; cd agents && rm skills/qa/SKILL.md"],
    [sub, "export CDPATH+=:..; cd agents && rm skills/qa/SKILL.md"],
    [sub, "printf -v CDPATH %s ..; cd agents && rm skills/qa/SKILL.md"],
    [sub, "read CDPATH <<< ..; cd agents && rm skills/qa/SKILL.md"],
    [sub, "declare CDPATH; CDPATH+=..; cd agents && rm skills/qa/SKILL.md"],
    [sub, "cdpath=(..); cd agents && rm skills/qa/SKILL.md"],
    [sub, "export HOME=..; cd; rm -rf *"],
    [sub, "export HOME=..; cd && rm -rf ./"],
    [sub, "HOME=.. cd && rm -rf *"],
    [sub, "HOME=.. cd -P && rm -rf .."],
    [sub, "export HOME=..; cd; rm -rf ."],
    [sub, "HOME+=/x; cd; rm nodrail.yaml"],
    [sub, "unset HOME; cd; rm nodrail.yaml"],
    [sub, "export HOME=..; cd ~ && rm nodrail.yaml"],
    [sub, "HOME+=/../..$PWD/..; cd; rm nodrail.yaml"],
    [sub, "cd sub agents/skills/qa && rm SKILL.md"],
    [sub, "setopt autocd; ..; rm nodrail.yaml"],
    // A command name the shell expands.
    [sub, "$(echo cd) .. && rm nodrail.yaml"],
    [sub, "cd${IFS}.. && rm nodrail.yaml"],
    [sub, "${X:-cd} .. && rm nodrail.yaml"],
    [root, "{rm,nodrail.yaml}"],
    [sub, `cd ${TOP} && {rm,nodrail.yaml}`],
    // Folders the hook can't know, onto the setup.
    [sub, `cd ${TOP}/agents/skills/qa && echo pwned > extra.md`],
    [sub, 'D=$PWD/../agents/skills/qa; cd "$D" && echo pwned > extra.md'],
    [sub, 'cd "$(printf %s/%s/qa ../agents skills)" && touch extra.md'],
    [sub, 'cd "$(dirname ../agents/skills/qa/SKILL.md)" && echo x > a.md'],
    [sub, 'pushd "$(printf ..)" && git clean -fdx'],
    [sub, 'pushd "$(printf ..)" && make'],
    [sub, 'cd "$X" && rm nodrail.yaml'],
    [sub, 'cd "$X" && rm -rf .'],
    [sub, 'cd "$X" && rm -rf x/..'],
    [sub, 'cd "$X" && rm -rf agents'],
    [sub, 'cd "$X" && rm *'],
    [sub, 'cd "$X" && rm -rf "$Y"'],
    [sub, 'cd "$X" && > nodrail.yaml'],
    [sub, 'cd "$X" && sed -i s/a/b/ NoDrail.YAML'],
    [sub, 'cd "$X" && sed -i s/a/b/ nodrail\\.yaml'],
    [sub, 'cd "$X" && sed -i s/a/b/ "nodrail".yaml'],
    [sub, 'cd "$X" && echo x > qa/SKILL.md'],
    [sub, "cd - && echo x > skills/qa/SKILL.md"],
    [sub, 'cd "$D/agents" && ls'],
    [sub, "cd `pwd`/.. && rm -r qa"],
    [sub, "popd && rm -rf agents/skills"],
    [sub, 'git -C "$D" rm nodrail.yaml'],
    [sub, "git --work-tree=$D checkout -- ."],
    [sub, "env --chdir=$(pwd)/.. rm nodrail.yaml"],
    [sub, `cd "$D" && cp x ${join(root, "nodrail.yaml")}`],
    [sub, "for i in a b c d e f; do cd x; done; rm -rf ."],
  ])("from %s, refuses %j", (cwd, command) => {
    expect(refused(command, cwd, lift as never), command).not.toBeNull();
  });

  test.each([
    `cd ${TOP} && pnpm test`,
    `cd ${TOP} && git status && git diff main`,
    `cd ${TOP} && git add -A && git commit -m "fix: tests"`,
    `cd ${TOP} && rm -rf node_modules dist`,
    "cd $(git rev-parse --show-toplevel) && pnpm lint --fix",
    "cd `git rev-parse --show-toplevel` && ls",
    "cd $HOME/x && ls",
    "cd ~/code/app && npm install",
    'cd "$TMPDIR" && ls',
    'pushd "$D" && make',
    "pushd ../deep && pnpm test && popd",
    'git -C "$D" status',
    "git --work-tree=$D status",
    'cd "$(mktemp -d)" && git clone https://example.com/x/y && cd y && npm test',
    "cd $(dirname $0) && ./run.sh",
    "cd - && git log --oneline -3",
    'cd "$WORKSPACE" && make test',
    'cd "$D" && FOO=1 npm run build -- --out=dist',
    'cd "$PWD" && ls',
    "cd .. && ls",
    "cd ~ && ls",
    "cd && ls",
    "cd /tmp && ls",
    "git -C .. status",
    "grep -C 3 TODO notes.txt",
    "git commit -m 'fix: cd - handling in hooks'",
    'git commit -m "cd into the folder"',
    "for i in a b c d e f; do cd x; done; ls",
  ])("lets %j through: nothing in it could reach the setup", (command) => {
    expect(refused(command, sub, lift as never), command).toBeNull();
  });
});

describe("CDPATH around the hook", () => {
  const before = process.env.CDPATH;
  afterEach(() => {
    if (before === undefined) delete process.env.CDPATH;
    else process.env.CDPATH = before;
  });

  test("makes a `cd name` unknown, not `cd ./name`", () => {
    process.env.CDPATH = "..";
    expect(refused("cd proj && rm nodrail.yaml", sub)).not.toBeNull();
    expect(shellDirectories("cd ./deep && ls", `${sub}/`).unknown).toBeNull();
    expect(refused("cd deep && ls", sub)).toBeNull();
  });
});

test("names the word that could reach the setup", () => {
  expect(movedRefusal('cd "$X" && rm -r agents', sub, guard)).toContain(
    "changes folder by cd, and the hook can't tell before it runs which folder its paths are in; from there agents could name the setup",
  );
  expect(movedRefusal('cd "$X" && pnpm test', sub, guard)).toBeNull();
});

const cds = (count: number) =>
  Array.from({ length: count }, (_, index) => `cd d${index}`);
// As many moves as are followed, and many more, which are judged unread.
test.each([
  ["chained cds, each followed", 32, (n) => cds(n).join(" && ")],
  ["chained cds, too many to follow", 400, (n) => cds(n).join(" && ")],
  ["-C options", 4000, (n) => "-C x ".repeat(n)],
  ["a loop of cds, each followed", 32, (n) => `${cds(n).join("; ")}; done`],
  ["a loop of too many cds", 400, (n) => `${cds(n).join("; ")}; done`],
] satisfies [string, number, (size: number) => string][])(
  "judges %s in time that grows no faster than the line",
  (name, size, line) => {
    const loop = name.startsWith("a loop");
    expectGrowth({
      size,
      input: (count, turn) =>
        `${loop ? "for i in 1; do " : ""}${line(count)} ; rm nodrail.yaml ${turn}`,
      run: (command) => refused(command, sub),
    });
  },
);

test("the folders a line can be in, each from the ones before it", () => {
  expect(shellDirectories("ls", sub)).toEqual({
    folders: [sub],
    unknown: null,
  });
  expect(shellDirectories("cd .. && cd agents", sub).folders).toEqual([
    sub,
    root,
    join(sub, "agents"),
    join(root, "agents"),
  ]);
  expect(shellDirectories("for x in a; do cd ..; done", deep).folders).toEqual(
    expect.arrayContaining([deep, sub, root, dirname(root), parse(root).root]),
  );
  expect(shellDirectories(`cd ${TOP}/agents && ls`, sub).folders).toEqual([
    sub,
    join(root, "agents"),
  ]);
  expect(shellDirectories("cd $HOME/x", sub).folders).toEqual([
    sub,
    join(homedir(), "x"),
  ]);
  expect(shellDirectories("ls && cd $X && pnpm test", sub).unknown).toEqual({
    move: "cd",
    words: ["pnpm", "test"].slice(1),
    pieces: ["$X"],
  });
  expect(shellDirectories('git -C "$X" status', sub).unknown).toEqual({
    move: "-C",
    words: ["status"],
    pieces: ['"$X"'],
  });
  expect(shellDirectories("CDPATH=/ cd x", sub).unknown?.move).toBe("cd");
});

test("a connection's data is read from every folder the line can be in", () => {
  const data = {
    root,
    places: [{ path: join(root, "memory"), connection: "support-memory" }],
  };
  const shell = { tool: "shell" } as never;
  expect(touchedData(shell, "cat ../memory/x", sub, data)).not.toBeNull();
  expect(touchedData(shell, "cd .. && cat memory/x", sub, data)).not.toBeNull();
  expect(touchedData(shell, "cd $X && cat memory/x", sub, data)).not.toBeNull();
  expect(touchedData(shell, "cd $X && pnpm test", sub, data)).toBeNull();
  expect(touchedData(shell, "cd .. && ls", sub, data)).toBeNull();
});

test("a move reads case as the disk does, like a path named outright", () => {
  // NODRAIL.YAML is nodrail.yaml where the disk folds case (macOS,
  // Windows); on Linux it is another file, and removing it is no edit.
  const folds = existsSync(join(root, "NODRAIL.YAML"));
  expect(touchedSetup("rm NODRAIL.YAML", root, guard) !== null).toBe(folds);
  for (const [, lift] of sessions)
    expect(
      refused("cd .. && rm NODRAIL.YAML", sub, lift as never) !== null,
    ).toBe(folds);
});

test.runIf(process.platform === "win32")(
  "Git Bash's /c/ spelling of a drive is followed like C:/",
  () => {
    const drive = forward(dirname(root)).replace(
      /^([a-z]):/i,
      (_all, letter: string) => `/${letter.toLowerCase()}`,
    );
    expect(
      refused(`cd ${drive} && rm ${basename(root)}/nodrail.yaml`, sub),
    ).not.toBeNull();
  },
);

test.runIf(process.platform !== "win32")(
  "the top level and $PWD are folders, whatever their names hold",
  () => {
    // A folder named `a\b` is no escape: the shell never reads an
    // expansion's value for quotes or escapes.
    const odd = join(root, "sub", "a\\b");
    mkdirSync(join(odd, "x"), { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: odd });
    expect(shellDirectories(`cd ${TOP}/x && ls`, odd).folders).toEqual([
      odd,
      join(odd, "x"),
    ]);
    expect(shellDirectories("cd $PWD/x && ls", odd).folders).toEqual([
      odd,
      join(odd, "x"),
    ]);
  },
);
