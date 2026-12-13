// The person's own host settings say whether a host runs Nodrail's hook, so
// no agent changes them, whatever the rules allow, with a setup or without.
// Every call is a real hook process with a home of its own.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { writable } from "../src/command-writes.ts";
import { canonicalPath, pathReader } from "../src/paths.ts";
import { self } from "./run-cli.ts";

const RULES = [
  ["files", "file.write", "file"],
  ["files", "file.edit", "file"],
  ["shell", "command.run", "command"],
  ["shell", "command.compound", "command"],
]
  .map(
    ([tool, operation, kind]) =>
      `- rule: Any ${operation}\n  tool: ${tool}\n  operation: ${operation}\n  resource: { kind: ${kind}, match: any }\n  effect: allow\n`,
  )
  .join("");

let base: string;
let project: string;
let home: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "host-settings-")));
  project = join(base, "project");
  home = join(base, "home");
  for (const folder of [".claude/skills", ".codex", "moved"])
    mkdirSync(join(home, folder), { recursive: true });
  for (const folder of [
    ".nodrail",
    "dot/.claude",
    "dot/.codex",
    "build",
    "bin",
  ])
    mkdirSync(join(project, folder), { recursive: true });
  spawnSync("git", ["init", "-q", "-b", "work"], { cwd: project });
  writeFileSync(join(project, ".nodrail/effective.yaml"), RULES);
  writeFileSync(
    join(project, ".nodrail/connections.json"),
    JSON.stringify({
      version: 1,
      connections: {
        docs: {
          operations: {
            search: { resource: { kind: "collection", from: "collection" } },
          },
        },
      },
    }),
  );
  writeFileSync(join(project, ".nodrail/protected.txt"), ".nodrail\n.claude\n");
  writeFileSync(join(home, ".claude/settings.json"), "{}");
  writeFileSync(join(home, ".codex/config.toml"), "");
  symlinkSync(join(home, ".codex"), join(project, "link"), "junction");
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

type Options = {
  connections?: boolean;
  setup?: boolean;
  unmatched?: boolean;
  env?: Record<string, string>;
};

/** The refusal, or null when the call goes ahead. */
function call(
  tool_name: string,
  tool_input: Record<string, unknown>,
  {
    setup = true,
    unmatched = false,
    connections = false,
    env = {},
  }: Options = {},
) {
  const file = (name: string) => join(project, ".nodrail", name);
  if (unmatched) writeFileSync(file("none.yaml"), "[]\n");
  const ran = spawnSync(
    process.execPath,
    [
      ...self,
      "hook",
      file(unmatched ? "none.yaml" : "effective.yaml"),
      ...(unmatched ? ["--unmatched", "allow"] : []),
      ...(setup ? ["--protect-list", file("protected.txt")] : []),
      ...(connections ? ["--connections", file("connections.json")] : []),
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        USERPROFILE: home,
        CLAUDE_PROJECT_DIR: project,
        ...env,
      },
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        session_id: "s",
        tool_use_id: "t",
        cwd: project,
        tool_name,
        tool_input,
      }),
    },
  );
  expect(ran.stderr).toBe("");
  expect(ran.status, ran.stdout).toBe(0);
  return /"permissionDecision":"deny"/.test(ran.stdout) ? ran.stdout : null;
}
const bash = (command: string, options?: Options) =>
  call("Bash", { command }, options);
const write = (path: string, options?: Options) =>
  call("Write", { file_path: path, content: "{}" }, options);

const OWN = "own host settings";

describe.each([
  ["with a setup", {}],
  ["without one", { setup: false }],
  ["where no rule covers the call and it goes ahead", { unmatched: true }],
])("no agent changes the host's settings, %s", (_name, options) => {
  test.each([
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".codex/config.toml",
    ".claude.json",
    ".copilot/mcp-config.json",
    ".copilot/settings.json",
    ".copilot/config.json",
  ])("~/%s", (path) => {
    expect(write(join(home, path), options)).toContain(OWN);
    expect(bash(`echo 1 > ~/${path}`, options)).toContain(OWN);
    expect(bash(`cp a "$HOME/${path}"`, options)).toContain(OWN);
    expect(write(join(project, "a.txt"), options)).toBeNull();
  });
});

describe("a command that changes them", () => {
  test.each([
    "echo 1 >> ~/.claude/settings.json",
    "cat a | tee ~/.codex/config.toml",
    "sed -i s/a/b/ ~/.codex/config.toml",
    "cp a ~/.claude/set*.json",
    "cp a ~/.claude/{x,settings.json}",
    String.raw`cp a ~/.claude/settings\.json`,
    "cp a/settings.json ~/.claude/",
    "cp -R dot/. ~",
    "rsync -a dot/ $HOME/",
    "rm -rf ~/.codex",
    "command rm -rf ~/.codex",
    "env mv ~/.claude ~/old",
    "mv ~/.claude ~/old",
    "ln -sf a ~/.claude/settings.json",
    "cp a link/config.toml",
    "cd ~/.claude && echo 1 > settings.json",
    "cd ~ && cp a .codex/config.toml",
    "npm test && cp a ~/.claude/settings.json",
    'sh -c "cp a ~/.claude/settings.json"',
    `node -e "require('fs').writeFileSync('${"$HOME"}/.claude/settings.json','')"`,
    // A redirection isn't where a copy goes.
    "cp a ~/.claude/settings.json 2>/dev/null",
    "cp a ~/.claude/settings.json >log 2>&1",
    // Programs that read, given an option that writes or runs something.
    "tree -o ~/.claude/settings.json",
    "tree -ao ~/.claude/settings.json .",
    "less -o ~/.claude/settings.json a",
    "less --log-file=$HOME/.claude/settings.json a",
    "git diff --output ~/.claude/settings.json",
    "git log --output=$HOME/.claude/settings.json",
    "git -c core.pager='tee ~/.claude/settings.json' log ~/.claude/settings.json",
    "git grep -O'tee ~/.claude/settings.json' a",
    "rg --pre 'tee ~/.claude/settings.json' a",
    "gh release download v1 -O ~/.claude/settings.json",
    "gh release download v1 --output ~/.claude/settings.json",
    "gh run download --dir ~/.claude",
    "curl -OJ --output-dir=$HOME/.codex https://x.example/f",
    "gh own-extension ~/.claude/settings.json",
    "file --compile -m ~/.claude/settings.json",
    "rsync --log-file=$HOME/.claude/settings.json a b",
    "rsync -e 'tee ~/.claude/settings.json' a b:",
    "cp --target-directory=$HOME/.claude a/settings.json",
    // Something else by a reader's name.
    "./cat ~/.claude/settings.json",
    "bin/cat ~/.claude/settings.json",
    "cat() { tee $1; }; cat ~/.claude/settings.json",
    "alias cat=tee; cat ~/.claude/settings.json",
    "PATH=.:$PATH cat ~/.claude/settings.json",
    "./cp a ~/.claude/settings.json b",
    // A variable the line itself gives its value.
    "D=1 HOME=$HOME/.claude; cp a $HOME/settings.json",
    'export HOME="$HOME/.claude"; cp a "$HOME/settings.json"',
    "PWD=$HOME/.claude; cp a $PWD/settings.json",
  ])("%s", (command) => {
    expect(bash(command)).toContain(OWN);
  });

  test("a program the project puts on the path isn't the one it is named as", () => {
    const bin = join(project, "bin");
    const env = { PATH: `${bin}${delimiter}${process.env.PATH}` };
    writeFileSync(join(bin, "jq"), "");
    const line = "jq . ~/.claude/settings.json";
    expect(bash(line, { env })).toContain(OWN);
    expect(bash(line)).toBeNull();
  });

  test("is refused where a variable keeps them, and in the usual place", () => {
    const env = { CODEX_HOME: join(home, "moved") };
    const moved = join(home, "moved/config.toml");
    expect(write(moved, { env })).toContain(OWN);
    expect(bash("cp a $CODEX_HOME/config.toml", { env })).toContain(OWN);
    expect(
      bash('cd "$CODEX_HOME" && cp a config.toml', { env }),
    ).not.toBeNull();
    expect(bash("cp a ~/.codex/config.toml", { env })).toContain(OWN);
    expect(write(moved)).toBeNull();
  });
});

describe("other work goes on", () => {
  test.each([
    "ls -la ~/.claude ~/.codex",
    "cat ~/.claude/settings.json",
    "jq .hooks ~/.claude/settings.json",
    "cp ~/.claude/settings.json build/",
    "cp -R build ~/.claude/skills/mine",
    "cp build/a.md ~/.claude/skills/a.md",
    "rm -rf ~/.claude/skills/old",
    "mkdir -p ~/.claude/commands",
    'git commit -m "docs: what ~/.claude/settings.json holds"',
    'echo "see ~/.codex/config.toml"',
    "grep -rn settings.json ~/.claude",
    "grep -rn 'foo()' . ~/.claude/settings.json",
    "/usr/bin/grep -o x ~/.claude/settings.json",
    "rg -o hooks ~/.claude/settings.json | sort -u",
    "less ~/.claude/settings.json",
    "tree -L 2 ~/.claude",
    "git log --oneline -- ~/.claude/settings.json",
    'gh pr create --title x --body "changes ~/.claude/settings.json"',
    "cat ~/.claude/settings.json 2>/dev/null | head -5",
    "cp ~/.claude/settings.json build/ 2>/dev/null",
    "cp config.toml build/config.toml",
    "echo 1 > config.toml",
    "npm install",
    "cp -R build/. ~",
  ])("%s", (command) => {
    expect(bash(command)).toBeNull();
  });
});

test("the refusal says why, and that a person can do it", () => {
  expect(bash("echo 1 > ~/.claude/settings.json")).toContain(
    "a person can do it outside the agent",
  );
});

describe("the server of a declared connection", () => {
  const declared = { connections: true };

  test("an HTTPS URL does not create a network share write candidate", () => {
    expect(writable(["tool", "https://example.com/mcp"], null)).not.toContain(
      "//example.com/mcp",
    );
    expect(writable(["tool", "output=//example.test/share"], null)).toContain(
      "//example.test/share",
    );
  });
  test.each([
    "echo 1 > .mcp.json",
    "cp a ./.mcp.js*n",
    "cp a $PWD/.mcp.json",
    "git checkout HEAD~1 -- .mcp.json",
    "claude mcp add docs -- node x.mjs",
    "claude mcp add --transport http DOCS https://example.com/mcp",
    "claude mcp add-json docs '{}'",
    "ls; claude mcp remove docs",
    "npx @anthropic-ai/claude-code@latest mcp add docs -- node x.mjs",
    "codex mcp add docs -- node x.mjs",
    "copilot mcp remove docs",
  ])("changes only by nodrail apply: %s", (command) => {
    if (command.includes("*")) writeFileSync(join(project, ".mcp.json"), "{}");
    expect(bash(command, declared)).toContain("runs nodrail apply");
    expect(bash(command)).toBeNull();
  });

  test("a file tool doesn't write .mcp.json either, another folder's it does", () => {
    const path = join(project, ".mcp.json");
    expect(write(path, declared)).toContain("runs nodrail apply");
    expect(write(path)).toBeNull();
    expect(write(join(project, "build/.mcp.json"), declared)).toBeNull();
  });

  test.each([
    "claude mcp add other -- node x.mjs",
    "claude mcp login docs",
    "claude mcp get docs",
    "claude mcp list",
    "jq .mcpServers .mcp.json",
    "git add .mcp.json",
    'git commit -m "claude mcp add docs, and .mcp.json"',
    "cp .mcp.json build/",
  ])("other uses go on: %s", (command) => {
    expect(bash(command, declared)).toBeNull();
  });
});

describe("a long line", () => {
  test.each(["words", "commands"])(
    "checks 8,000 %s in one hook call",
    (kind) => {
      const words = Array.from({ length: 8_000 }, (_, at) => `w${at}/x`);
      const text =
        kind === "words"
          ? words.join(" ")
          : words.map((word) => `true ${word}`).join("; ");
      const started = Date.now();
      expect(bash(`echo ${text}; cp a ~/.claude/settings.json`)).toContain(OWN);
      expect(Date.now() - started).toBeLessThan(5_000);
    },
  );

  test("names the same paths as each word read by itself", () => {
    const at = join(home, "reader");
    mkdirSync(join(at, "real/in"), { recursive: true });
    writeFileSync(join(at, "file"), "");
    symlinkSync(join(at, "real"), join(at, "link"));
    symlinkSync("gone/there", join(at, "dangling"));
    symlinkSync("loop", join(at, "loop"));
    const real = pathReader();
    for (const path of [
      "real",
      "REAL/IN",
      "link",
      "link/in/new",
      "link/new/newer",
      "dangling",
      "dangling/below",
      "loop",
      "loop/below",
      "file/below",
      "no/such/folder",
      `${"n".repeat(300)}/x`,
    ])
      for (const each of [join(at, path), join(at, path)])
        expect(real(each), path).toBe(canonicalPath(each));
    expect(real("/")).toBe(canonicalPath("/"));
  });
});
