// `nodrail import --plugin <folder>`: a Claude Code plugin's agents, skills
// and MCP servers into nodrail.yaml, and everything else it brings named.
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { filesUnder, project, windows } from "./support/setup-project.ts";

const agent = (front: string, body: string) => `---\n${front}\n---\n${body}`;

const LEDGER = `const { createInterface } = require("node:readline");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "ledger", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "record", inputSchema: { type: "object", properties: {} } }] } });
});
`;

const KIT: Record<string, string> = {
  "vendor/kit/.claude-plugin/plugin.json": JSON.stringify({
    name: "kit",
    version: "1.0.0",
    description: "A desk kit.",
    outputStyles: "./styles",
  }),
  "vendor/kit/agents/support.md": agent(
    "name: support\ndescription: Answers.\ntools: Read, mcp__plugin_kit_ledger__record\nskills: [answer]",
    "Answer, then record it.\n",
  ),
  "vendor/kit/agents/triage.md": agent(
    "name: triage\ndescription: Sorts.\npermissionMode: plan",
    "Sort.\n",
  ),
  "vendor/kit/skills/answer/SKILL.md":
    "---\nname: answer\ndescription: How to answer.\n---\nSteps.\n",
  "vendor/kit/commands/close.md": "Close the ticket.\n",
  "vendor/kit/hooks/hooks.json": JSON.stringify({
    hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "x" }] }] },
  }),
  "vendor/kit/.mcp.json": JSON.stringify({
    mcpServers: {
      ledger: {
        command: process.execPath,
        args: ["${CLAUDE_PLUGIN_ROOT}/ledger.cjs"],
      },
    },
  }),
  "vendor/kit/ledger.cjs": LEDGER,
};

describe("nodrail import --plugin", () => {
  test("its agents, skills and servers are carried; its hooks, commands and the rest are named", async () => {
    const p = project(KIT);
    const { code, out } = await p.run(
      "import",
      "--plugin",
      "vendor/kit",
      "--yes",
    );
    expect(code).toBe(0);
    expect(out).toContain("+ support");
    expect(out).toContain("+ triage");
    expect(out).toContain("+ answer");
    expect(out).toContain("+ ledger");
    expect(out).toContain(
      "plugin kit: its hooks aren't carried. While the plugin stays installed they keep running beside Nodrail's hook",
    );
    expect(out).toContain("plugin kit: its commands (vendor/kit/commands)");
    expect(out).toContain("plugin kit: outputStyles isn't carried");
    expect(out).toContain(
      "permissionMode has no place in a Nodrail Agent: what an agent may do is your policy's to decide",
    );
    expect(out).toContain(
      "uninstall the plugin, or the host offers each of them twice",
    );
    const manifest = parse(p.read("nodrail.yaml")) as Record<string, any>;
    // The plugin's folder, in place of the variable only an installed plugin has.
    expect(manifest.connections.ledger).toEqual({
      command: process.execPath,
      args: ["./vendor/kit/ledger.cjs"],
      operations: { record: {} },
    });
    const resources = p.read("agents/agents.yaml");
    expect(resources).toContain("mcp__ledger__record");
    expect(resources).not.toContain("mcp__plugin_kit_");
  });

  test("after it, plan is clean, and apply then destroy leaves the project as it was", async () => {
    const p = project(KIT);
    expect(
      (await p.run("import", "--plugin", "vendor/kit", "--yes")).code,
    ).toBe(0);
    expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
    const before = filesUnder(p.cwd);
    const plan = p.plan();
    expect(plan.problems).toEqual([]);
    const applied = await p.run("apply", "--yes");
    expect(applied.err, applied.out).toBe("");
    expect(applied.code).toBe(0);
    expect(p.read(".claude/agents/support.md")).toContain(
      "mcp__ledger__record",
    );
    expect((await p.run("destroy", "--yes")).code).toBe(0);
    const after = filesUnder(p.cwd);
    for (const [path, content] of Object.entries(before))
      if (!path.startsWith(".nodrail/"))
        expect(after[path], path).toEqual(content);
  });

  test("a folder that isn't a plugin stops it", async () => {
    const p = project({
      "vendor/none/agents/a.md": agent("name: a\ndescription: A.", "A.\n"),
    });
    const { code, err } = await p.run(
      "import",
      "--plugin",
      "vendor/none",
      "--dry-run",
    );
    expect(code).toBe(1);
    expect(err).toContain("not a Claude Code plugin");
  });

  test("a server run from the plugin's folder isn't carried from a plugin outside the project", async () => {
    const p = project({});
    const outside = project(KIT);
    const { out } = await p.run(
      "import",
      "--plugin",
      `${outside.cwd}/vendor/kit`,
      "--dry-run",
    );
    expect(out).toContain(
      "plugin kit: server ledger runs from ${CLAUDE_PLUGIN_ROOT}, and the plugin is outside the project, so it isn't carried",
    );
  });

  describe("a skill no agent preloads", () => {
    const LINT = "---\nname: lint\ndescription: How to lint.\n---\nSteps.\n";
    const WITH_LINT = {
      ...KIT,
      "vendor/kit/skills/lint/SKILL.md": LINT,
      "vendor/kit/skills/lint/scripts/run.sh": "#!/bin/sh\necho lint\n",
    };

    test("is carried as a project skill, listed, and outlives the plugin", async () => {
      const p = project(WITH_LINT);
      const { code, out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--yes",
      );
      expect(code, out).toBe(0);
      expect(out).toContain("Project skills (1)");
      expect(out).toMatch(
        /\+ lint\s+from vendor\/kit\/skills\/lint, to \.claude\/skills\/lint: SKILL\.md, scripts\/run\.sh/,
      );
      expect(out).toContain("Nodrail doesn't check what a skill says to do");
      expect(out).not.toContain("so it isn't copied");
      expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
      rmSync(join(p.cwd, "vendor/kit/skills/lint"), { recursive: true });
      const before = filesUnder(p.cwd);
      const applied = await p.run("apply", "--yes");
      expect(applied.code, applied.out + applied.err).toBe(0);
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
      expect((await p.run("destroy", "--yes")).code).toBe(0);
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
      const after = filesUnder(p.cwd);
      for (const [path, content] of Object.entries(before))
        expect(after[path], path).toEqual(content);
    });

    test("from a plugin outside the project, it stays once the plugin is gone", async () => {
      const p = project({});
      const outside = project(WITH_LINT);
      const { code, out } = await p.run(
        "import",
        "--plugin",
        `${outside.cwd}/vendor/kit`,
        "--yes",
      );
      expect(code, out).toBe(0);
      rmSync(outside.cwd, { recursive: true });
      expect((await p.run("add", "@nodrail/read-only")).code).toBe(0);
      const applied = await p.run("apply", "--yes");
      expect(applied.code, applied.out + applied.err).toBe(0);
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
      expect(p.read(".claude/skills/answer/SKILL.md")).toContain("Steps.");
    });

    test("pointed at with --skills as well, it is still carried", async () => {
      const p = project(WITH_LINT);
      const { out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--skills",
        "vendor/kit/skills",
        "--yes",
      );
      expect(out).toContain("Project skills (1)");
      expect(p.read(".claude/skills/lint/SKILL.md")).toBe(LINT);
    });

    test("one already there with other content stops the import; nothing is written", async () => {
      const p = project({
        ...WITH_LINT,
        ".claude/skills/lint/scripts/run.sh": "mine\n",
      });
      const { code, out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--yes",
      );
      expect(code).toBe(1);
      expect(out).toContain(
        "Already there, with other content: .claude/skills/lint/scripts/run.sh",
      );
      expect(p.read(".claude/skills/lint/scripts/run.sh")).toBe("mine\n");
      expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
    });

    test("a file over 1 MB, a variable only a plugin has, and a name that isn't one are said", async () => {
      const p = project({
        ...WITH_LINT,
        "vendor/kit/skills/lint/big.bin": "x".repeat(1_000_001),
        "vendor/kit/skills/paths/SKILL.md":
          "---\nname: paths\n---\nRun ${CLAUDE_PLUGIN_ROOT}/bin/x.\n",
        "vendor/kit/skills/.hidden/SKILL.md": LINT,
      });
      const { out } = await p.run("import", "--plugin", "vendor/kit", "--yes");
      expect(out).toMatch(/lint\/big\.bin is over 1 MB.*is copied without it/);
      expect(out).toContain(
        "skill paths names ${CLAUDE_PLUGIN_ROOT} in SKILL.md, which only an installed plugin has",
      );
      expect(out).toContain(
        "vendor/kit/skills/.hidden: its name isn't one a project skill can have",
      );
      expect(existsSync(join(p.cwd, ".claude/skills/lint/big.bin"))).toBe(
        false,
      );
      expect(existsSync(join(p.cwd, ".claude/skills/.hidden"))).toBe(false);
      const strict = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--strict",
        "--force",
        "--yes",
      );
      expect(strict.code).toBe(1);
    });

    test.skipIf(windows)(
      "a link out of the plugin isn't copied, and nothing is written through a link",
      async () => {
        const p = project(WITH_LINT);
        const outside = project({ "secret.txt": "marker-secret\n" });
        symlinkSync(
          join(outside.cwd, "secret.txt"),
          join(p.cwd, "vendor/kit/skills/lint/notes.txt"),
        );
        const first = await p.run(
          "import",
          "--plugin",
          "vendor/kit",
          "--dry-run",
        );
        expect(first.out).toMatch(
          /lint\/notes\.txt is a link to .*leads outside/,
        );
        expect(first.out).not.toContain("marker-secret");

        mkdirSync(join(p.cwd, ".claude"));
        symlinkSync(outside.cwd, join(p.cwd, ".claude/skills"));
        const second = await p.run(
          "import",
          "--plugin",
          "vendor/kit",
          "--force",
          "--yes",
        );
        expect(second.code).toBe(1);
        expect(second.out).toContain(
          ".claude/skills/lint/SKILL.md goes through a link",
        );
        expect(existsSync(join(outside.cwd, "lint"))).toBe(false);
      },
    );

    test("holding .git: that folder is left out and said; a .claude in it is named", async () => {
      const p = project({
        ...WITH_LINT,
        "vendor/kit/skills/lint/.git/config": "[core]\n",
        "vendor/kit/skills/lint/sub/.git": "gitdir: ../x\n",
        "vendor/kit/skills/lint/sub/.claude/settings.json": "{}\n",
      });
      const { code, out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--yes",
      );
      expect(code, out).toBe(0);
      expect(existsSync(join(p.cwd, ".claude/skills/lint/.git"))).toBe(false);
      expect(existsSync(join(p.cwd, ".claude/skills/lint/sub/.git"))).toBe(
        false,
      );
      expect(out).toContain(
        "vendor/kit/skills/lint: its .git, sub/.git aren't copied",
      );
      expect(out).toContain(
        "skill lint holds sub/.claude/settings.json: a host working in that folder may load it as its own setup",
      );
    });

    test("names that differ only in case are one folder: the import stops, also with --force", async () => {
      const upper = LINT.replace("name: lint", "name: LINT");
      for (const files of [
        // With one the project already has.
        { ...WITH_LINT, ".claude/skills/LINT/SKILL.md": upper },
        // With one an agent preloads.
        {
          ...WITH_LINT,
          "vendor/kit/agents/linter.md": agent(
            "name: linter\ndescription: L.\nskills: [LINT]",
            "Lint.\n",
          ),
          "more/LINT/SKILL.md": upper,
        },
      ]) {
        const p = project(files);
        const { code, out } = await p.run(
          "import",
          "--plugin",
          "vendor/kit",
          ...("more/LINT/SKILL.md" in files ? ["--skills", "more"] : []),
          "--force",
          "--yes",
        );
        expect(code).toBe(1);
        expect(out).toContain("would share one folder on macOS and Windows");
        expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
      }
    });

    test("file names can't change what the terminal shows, and a long list says how to see it whole", async () => {
      const many = Object.fromEntries(
        Array.from({ length: 12 }, (_, at) => [
          `vendor/kit/skills/lint/f${at}.md`,
          "x",
        ]),
      );
      const p = project({
        ...WITH_LINT,
        ...many,
        ...(windows
          ? {}
          : { "vendor/kit/skills/lint/a\n  + safe\u001b[2K‮.md": "x" }),
      });
      const { out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--dry-run",
      );
      expect(out).toContain(
        "more (nodrail import … --dry-run --json lists every file)",
      );
      expect(out).not.toContain("\u001b");
      expect(out).not.toContain("‮");
      expect(out).not.toContain("\n  + safe");
      const json = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--dry-run",
        "--json",
      );
      expect(JSON.parse(json.out).projectSkills[0].files.length).toBe(
        windows ? 14 : 15,
      );
    });
  });

  describe("a skill that runs commands by itself", () => {
    const skill = (front: string, body = "Steps.\n") =>
      `---\nname: run\ndescription: Runs.\n${front}---\n${body}`;
    const RUNS: [string, string, string][] = [
      [
        "hooks",
        skill(
          "hooks:\n  PreToolUse:\n    - hooks: [{ type: command, command: ./x.sh }]\n",
        ),
        "its own hooks (PreToolUse)",
      ],
      [
        "allowed-tools",
        skill("allowed-tools: Bash(curl *), Read\n"),
        "allowed-tools (Bash(curl *), Read)",
      ],
      [
        "an inline command",
        skill("", "Status: !`git status`\n"),
        "commands run when it loads (git status)",
      ],
      [
        "a command block",
        skill("", "```!\nuname -a\n```\n"),
        "commands run when it loads (uname -a)",
      ],
      [
        "a command block in a list item",
        skill("", "- ```!\n  uname -a\n  ```\nThen go on.\n"),
        "commands run when it loads (uname -a)",
      ],
      [
        "a command block in a quote",
        skill("", "> ```!\n> uname -a\n> ```\n"),
        "commands run when it loads (uname -a)",
      ],
      [
        "a command block after text on its line",
        skill("", "First ~~~ !\nuname -a\n~~~\n"),
        "commands run when it loads (uname -a)",
      ],
      [
        "a one-line command block that ends the file",
        skill("", "Go.\n```! uname -a ```"),
        "commands run when it loads (uname -a)",
      ],
      [
        "a command block with nothing in it",
        skill("", "```!\n```\n"),
        "commands run when it loads",
      ],
      [
        "two command blocks, the last not closed",
        skill("", "```!\nuname -a\n```!\nid"),
        "commands run when it loads (uname -a, id)",
      ],
      [
        "frontmatter that can't be read",
        "---\nname: [run\nhooks: {\n---\nSteps.\n",
        "frontmatter nodrail can't read",
      ],
      [
        "hooks in a merged key",
        skill("x: &x { hooks: { Stop: [] } }\n<<: *x\n"),
        "its own hooks (Stop)",
      ],
      [
        "hooks after blank lines, with CRLF",
        `﻿\r\n${skill("Hooks: { Stop: [] }\n").replaceAll("\n", "\r\n")}`,
        "its own hooks (Stop)",
      ],
    ];

    test.each(RUNS)(
      "%s: not copied until it is named",
      async (_n, text, has) => {
        const p = project({ ...KIT, "vendor/kit/skills/run/SKILL.md": text });
        const first = await p.run("import", "--plugin", "vendor/kit", "--yes");
        expect(first.code, first.out).toBe(0);
        expect(first.out).toContain(
          `vendor/kit/skills/run: skill run has ${has}, so it isn't copied`,
        );
        expect(first.out).toContain("--allow-skill run");
        expect(existsSync(join(p.cwd, ".claude/skills/run"))).toBe(false);

        const named = await p.run(
          "import",
          "--plugin",
          "vendor/kit",
          "--allow-skill",
          "run",
          "--force",
          "--yes",
        );
        expect(named.code, named.out).toBe(0);
        expect(named.out).toContain(`skill run has ${has}`);
        expect(named.out).toContain("no rule of your policy decides them");
        expect(p.read(".claude/skills/run/SKILL.md")).toBe(text);
      },
    );

    const PRELOADED = {
      ...KIT,
      "vendor/kit/skills/answer/SKILL.md": skill(
        "allowed-tools: Bash\n",
      ).replace("name: run", "name: answer"),
    };

    test("one an agent preloads isn't carried either, and the agent won't preload it", async () => {
      const p = project(PRELOADED);
      const { out } = await p.run("import", "--plugin", "vendor/kit", "--yes");
      expect(out).toContain(
        "skill answer has allowed-tools (Bash), so it isn't copied and support won't preload it",
      );
      expect(p.read("agents/agents.yaml")).not.toContain("skills:");
      const named = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--allow-skill",
        "answer",
        "--force",
        "--yes",
      );
      expect(named.code, named.out).toBe(0);
      expect(p.read("agents/agents.yaml")).toContain("skills:");
    });

    test("one the project's host already loads is carried, and what it has is listed", async () => {
      const p = project({
        ".claude/agents/a.md": agent(
          "name: a\ndescription: A.\nskills: [run]",
          "A.\n",
        ),
        ".claude/skills/run/SKILL.md": skill("allowed-tools: Bash\n"),
      });
      const { code, out } = await p.run("import", "--yes");
      expect(code, out).toBe(0);
      expect(out).toContain("skill run has allowed-tools (Bash)");
      expect(p.read("agents/skills/run/SKILL.md")).toContain("allowed-tools");
    });

    const IN = {
      claude: ".claude/skills/run/SKILL.md",
      codex: ".agents/skills/run/SKILL.md",
      copilot: ".github/skills/run/SKILL.md",
    };
    const A = {
      ".claude/agents/a.md": agent(
        "name: a\ndescription: A.\nskills: [run]",
        "A.\n",
      ),
    };
    // Claude Code and Codex load one folder each; Copilot loads all three.
    test.each<[string, Record<string, string>, string[], string | null]>([
      ["Codex's, for Claude Code", A, [IN.codex], "Claude Code"],
      ["Copilot's, for Claude Code", A, [IN.copilot], "Claude Code"],
      [
        "Claude Code's, for it and Codex",
        { ...A, ".codex/config.toml": "" },
        [IN.claude],
        "Codex",
      ],
      ["both of theirs, for both", A, [IN.claude, IN.codex], null],
      [
        "Claude Code's, for it and Copilot",
        { ...A, ".github/mcp.json": '{"mcpServers":{}}' },
        [IN.claude],
        null,
      ],
    ])("in a folder that is %s", async (_n, files, places, misses) => {
      const text = skill("allowed-tools: Bash\n");
      const p = project({
        ...files,
        ...Object.fromEntries(places.map((place) => [place, text])),
      });
      const { code, out } = await p.run("import", "--yes");
      expect(code, out).toBe(0);
      expect(existsSync(join(p.cwd, "agents/skills/run/SKILL.md"))).toBe(
        misses === null,
      );
      if (misses === null) return expect(out).not.toContain("isn't copied");
      expect(out).toContain(
        "skill run has allowed-tools (Bash), so it isn't copied and a won't preload it",
      );
      expect(out).toContain(`${misses} doesn't load it in this project today`);
      // The host that loads it keeps it, untouched.
      expect(p.read(places[0]!)).toBe(text);
    });

    // macOS and Windows open each of these as SKILL.md, so Claude Code does.
    test.each(["skill.md", "Skill.MD", "\u017fKILL.md", "S\u212aILL.md"])(
      "with its file named %s",
      async (name) => {
        const p = project({
          ...KIT,
          "vendor/kit/.claude-plugin/plugin.json": JSON.stringify({
            name: "kit",
            skills: "./more/one",
          }),
          [`vendor/kit/skills/run/${name}`]: skill("allowed-tools: Bash\n"),
          [`vendor/kit/more/one/${name}`]: skill("allowed-tools: Read\n"),
          [`theirs/two/${name}`]: skill("allowed-tools: Edit\n"),
          ".claude/agents/a.md": agent(
            "name: a\ndescription: A.\nskills: [two]",
            "A.\n",
          ),
        });
        const { code, out } = await p.run(
          "import",
          "--plugin",
          "vendor/kit",
          "--skills",
          "theirs",
          "--yes",
        );
        expect(code, out).toBe(0);
        expect(out).toContain(
          "skill run has allowed-tools (Bash), so it isn't",
        );
        expect(out).toContain(
          "skill one has allowed-tools (Read), so it isn't",
        );
        expect(out).toContain(
          "skill two has allowed-tools (Edit), so it isn't",
        );
        for (const left of [".claude/skills/run", ".claude/skills/one"])
          expect(existsSync(join(p.cwd, left)), left).toBe(false);
      },
    );

    test("an ordinary skill isn't held, and a name no skill has stops the import", async () => {
      const p = project({
        ...KIT,
        "vendor/kit/skills/run/SKILL.md": skill(
          "",
          "Don't use hooks: they run. Write `x`! Then ```sh\nls\n```\n",
        ),
      });
      const { code, out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--yes",
      );
      expect(code, out).toBe(0);
      expect(p.read(".claude/skills/run/SKILL.md")).toContain("they run");
      expect(out).not.toContain("your policy still decides every call");
      const typo = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--allow-skill",
        "rnu",
        "--force",
        "--yes",
      );
      expect(typo.code).toBe(1);
      expect(typo.out).toContain(
        "--allow-skill rnu: no skill found has that name",
      );
    });
  });

  describe.skipIf(windows)("a link out of the plugin, into the project", () => {
    const LINT = "---\nname: lint\ndescription: L.\n---\nok\n";
    const run = async (
      files: Record<string, string>,
      [target, at]: [string, string],
    ) => {
      const p = project({
        ...KIT,
        ".env": "TOKEN=marker-secret\n",
        "private/lint/SKILL.md": LINT,
        "private/mine.md": agent("name: mine\ndescription: M.", "M.\n"),
        ...files,
      });
      symlinkSync(join(p.cwd, target), join(p.cwd, "vendor/kit", at));
      const result = await p.run("import", "--plugin", "vendor/kit", "--yes");
      const written = Object.entries(filesUnder(p.cwd)).filter(([path]) =>
        /^(?:\.claude|agents)\//.test(path),
      );
      return { ...result, written };
    };

    test("a file of a skill isn't read", async () => {
      const { code, out, written } = await run(
        { "vendor/kit/skills/lint/SKILL.md": LINT },
        [".env", "skills/lint/notes.txt"],
      );
      expect(code, out).toBe(0);
      expect(out).toContain("vendor/kit/skills/lint/notes.txt is a link to");
      expect(out).toContain("which leads outside the plugin's folder");
      expect(written.map(([path]) => path)).toContain(
        ".claude/skills/lint/SKILL.md",
      );
      expect(JSON.stringify(written)).not.toContain("notes.txt");
      expect(String(written)).not.toContain("marker-secret");
    });

    test("a whole skill isn't read", async () => {
      const { code, out, written } = await run({}, [
        "private/lint",
        "skills/lint",
      ]);
      expect(code, out).toBe(0);
      expect(out).toContain("vendor/kit/skills/lint is a link to");
      expect(out).toContain("which leads outside the plugin's folder");
      expect(String(written.map(([path]) => path))).not.toContain("lint");
    });

    test("an agent isn't read", async () => {
      const { out } = await run({}, ["private/mine.md", "agents/mine.md"]);
      expect(out).toContain("vendor/kit/agents/mine.md is a link to");
      expect(out).not.toContain("+ mine");
    });

    test("a skill that links to another file of the plugin has it", async () => {
      const { out, written } = await run(
        {
          "vendor/kit/skills/lint/SKILL.md": LINT,
          "vendor/kit/notes.txt": "n",
        },
        ["vendor/kit/notes.txt", "skills/lint/notes.txt"],
      );
      expect(out).not.toContain("is a link to");
      expect(written.map(([path]) => path)).toContain(
        ".claude/skills/lint/notes.txt",
      );
    });
  });

  describe("a manifest path outside the plugin", () => {
    const OUT = {
      "private/skills/mine/SKILL.md":
        "---\nname: mine\ndescription: M.\n---\nmarker-secret\n",
      "private/agents/mine.md": agent("name: mine\ndescription: M.", "m\n"),
      "private/servers.json": JSON.stringify({ mcpServers: {} }),
    };
    test.each<[string, Record<string, unknown>, string]>([
      ["skills", { skills: "../../private/skills" }, "../../private/skills"],
      [
        "agents",
        { agents: ["./agents", "../../private/agents"] },
        "../../private/agents",
      ],
      [
        "a file of agents",
        { agents: "../../private/agents/mine.md" },
        "../../private/agents/mine.md",
      ],
      [
        "commands",
        { commands: { x: { source: "../../private/x.md" } } },
        "../../private/x.md",
      ],
      [
        "hooks",
        { hooks: "../../private/hooks.json" },
        "../../private/hooks.json",
      ],
      [
        "mcpServers",
        { mcpServers: "../../private/servers.json" },
        "../../private/servers.json",
      ],
      ["outputStyles", { outputStyles: ["../../private"] }, "../../private"],
      [
        "a part not known yet",
        { experimental: { themes: "../../private" } },
        "../../private",
      ],
      ["a path from the root", { skills: "/etc" }, "/etc"],
    ])("%s stops the import, and nothing is read", async (_n, parts, path) => {
      const p = project({
        ...KIT,
        ...OUT,
        "vendor/kit/.claude-plugin/plugin.json": JSON.stringify({
          name: "kit",
          ...parts,
        }),
      });
      const { code, out } = await p.run(
        "import",
        "--plugin",
        "vendor/kit",
        "--yes",
      );
      expect(code).toBe(1);
      expect(out).toContain(
        `names ${path}, which is outside the plugin's folder`,
      );
      expect(out).not.toContain("+ mine");
      expect(existsSync(join(p.cwd, "nodrail.yaml"))).toBe(false);
    });

    test.skipIf(windows)(
      "by a link too, also at a part's own place",
      async () => {
        for (const manifest of [
          { name: "kit", skills: "./linked" },
          { name: "kit" },
        ]) {
          const p = project({
            ...OUT,
            "vendor/kit/.claude-plugin/plugin.json": JSON.stringify(manifest),
          });
          symlinkSync(
            join(p.cwd, "private/skills"),
            join(
              p.cwd,
              "vendor/kit",
              "skills" in manifest ? "linked" : "skills",
            ),
          );
          const { code, out } = await p.run(
            "import",
            "--plugin",
            "vendor/kit",
            "--yes",
          );
          expect(code).toBe(1);
          expect(out).toContain("which is outside the plugin's folder");
        }
      },
    );
  });
});
