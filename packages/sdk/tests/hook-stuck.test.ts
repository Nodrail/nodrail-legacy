// A hook that waits for ever is a call let through: some hosts run the tool
// once a hook outlasts its time limit. So it opens nothing that can wait, and
// a thread ends it when something still holds its main one.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { hostOf, stuckAnswer } from "../src/hook-guard.ts";
import {
  appendRegular,
  readGrowing,
  readRegular,
  readRegularBytes,
  writeRegular,
} from "../src/regular-file.ts";
import { self } from "./run-cli.ts";

const RULES = `- required_engine_version: 6
- contracts:
    shapes:
      ci: { properties: { status: { values: [passed, failed], report: true } } }
    evidence:
      tests: { shape: ci, producers: [{ class: runtime-observed }], subject: revision }
- rule: Shell
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- run_limit: Sessions
  id: sessions
  max_active_runs: 5
  count: sessions
  across: project
- gate: Tested
  id: tested
  command: { prefix: echo gated }
  requires:
    - { evidence: tests, authority: runtime-observed, subject: revision, where: { status: passed } }
  otherwise: deny
`;

const unix = process.platform !== "win32";
let base: string;
let root: string;
beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "hook-stuck-")));
  root = join(base, "app");
  mkdirSync(join(root, ".nodrail"), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args],
      {
        cwd: root,
      },
    );
  git("init", "-q", "-b", "work");
  git("commit", "-q", "--allow-empty", "-m", "first");
  writeFileSync(join(root, ".nodrail/effective.yaml"), RULES);
  writeFileSync(join(root, ".nodrail/protected.txt"), ".nodrail\n");
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const REPLACED: Record<string, (path: string) => void> = {
  "a named pipe": (path) => execFileSync("mkfifo", [path]),
  "a link to a device": (path) => symlinkSync("/dev/zero", path),
  "a folder": (path) => mkdirSync(path),
};

/** Under the watchdog's, so a hook that waits fails here and not there. */
const AT_ONCE_MS = 10_000;

/**
 * What a script prints, in a process of its own: one that waits holds its
 * thread, so here it would hold the test runner and never be reported.
 */
function printed(module: string, script: string) {
  const file = new URL(module, import.meta.url).href;
  const ran = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "--eval",
      `import * as used from ${JSON.stringify(file)};\n${script}`,
    ],
    { encoding: "utf8", timeout: AT_ONCE_MS },
  );
  expect(ran.error, `${module} waited`).toBeUndefined();
  return ran.stdout.trim() || ran.stderr;
}

describe.runIf(unix)("a file that isn't one throws, and never waits", () => {
  for (const [what, put] of Object.entries(REPLACED))
    test.each(["readRegular", "readGrowing", "writeRegular", "appendRegular"])(
      `${what}: %s`,
      (use) => {
        const path = join(base, "file");
        put(path);
        expect(
          printed(
            "../src/regular-file.ts",
            `try { used.${use}(${JSON.stringify(path)}, "x"); console.log("went on"); } catch { console.log("threw"); }`,
          ),
        ).toBe("threw");
      },
    );
});

test("reads a regular file whole, and through a link", () => {
  const path = join(base, "file");
  writeRegular(path, "one");
  appendRegular(path, "é\n");
  expect(readRegular(path)).toBe("oneé\n");
  writeRegular(path, "");
  expect(readRegular(path)).toBe("");
  writeRegular(path, "x".repeat(200_000));
  if (unix) symlinkSync(path, join(base, "link"));
  expect(readRegular(unix ? join(base, "link") : path)).toHaveLength(200_000);
});

test("a ledger other hooks add to is never refused for growing", async () => {
  const path = join(base, "ledger.jsonl");
  const line = `${"x".repeat(200)}\n`;
  writeFileSync(path, line.repeat(5_000));
  const adding = spawn(process.execPath, [
    "-e",
    `const { appendFileSync } = require("node:fs");
     const end = Date.now() + 1000;
     while (Date.now() < end) appendFileSync(${JSON.stringify(path)}, ${JSON.stringify(line)});`,
  ]);
  const ended = new Promise((done) => adding.on("close", done));
  const sizes = new Set<number>();
  while (adding.exitCode === null) {
    const text = readGrowing(path);
    expect(text.startsWith(line)).toBe(true);
    sizes.add(text.length);
    await new Promise((next) => setImmediate(next));
  }
  await ended;
  // It did grow between reads, or this says nothing.
  expect(sizes.size).toBeGreaterThan(1);
});

test("a file over the limit isn't read", () => {
  const path = join(base, "file");
  writeFileSync(path, "12345");
  expect(readRegularBytes(path, 5).toString()).toBe("12345");
  expect(() => readRegularBytes(path, 4)).toThrow("larger than 4 bytes");
  truncateSync(path, 10_000_000_000);
  expect(() => readRegular(path)).toThrow("too large");
  expect(() => readGrowing(path)).toThrow("larger than");
});

describe.runIf(unix)("the hook refuses a call, and at once", () => {
  const call = (command: string) => {
    const ran = spawnSync(
      process.execPath,
      [
        ...self,
        "hook",
        join(root, ".nodrail/effective.yaml"),
        "--protect-list",
        join(root, ".nodrail/protected.txt"),
      ],
      {
        encoding: "utf8",
        timeout: AT_ONCE_MS,
        env: { ...process.env, HOME: base, CLAUDE_PROJECT_DIR: root },
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          session_id: "s",
          tool_use_id: "t",
          cwd: root,
          tool_name: "Bash",
          tool_input: { command },
        }),
      },
    );
    expect(ran.error, "the hook waited").toBeUndefined();
    return { code: ran.status, stdout: ran.stdout };
  };
  const only = (folder: string) => {
    const [name] = readdirSync(folder, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.endsWith(".lock"))
      .map((entry) => entry.name);
    return join(folder, name!);
  };
  const FILES: Record<string, () => string> = {
    "the leases": () => join(root, ".git/nodrail/leases.json"),
    "the ledger": () => only(join(root, ".git/nodrail/runs")),
    "the session's run": () => only(join(root, ".git/nodrail/sessions")),
    evidence: () => {
      const folder = join(root, ".git/nodrail/runs/evidence");
      mkdirSync(folder, { recursive: true });
      return join(folder, "tests.jsonl");
    },
    "the policy": () => join(root, ".nodrail/effective.yaml"),
    "the protected list": () => join(root, ".nodrail/protected.txt"),
  };
  for (const [file, find] of Object.entries(FILES))
    for (const [what, put] of Object.entries(REPLACED))
      test(`with ${what} in place of ${file}`, () => {
        // Evidence is read for the gate only; the rest for every call.
        const command = file === "evidence" ? "echo gated" : "echo plain";
        expect(call("echo plain").stdout).not.toContain('"deny"');
        const path = find();
        rmSync(path, { recursive: true, force: true });
        put(path);
        const { code, stdout } = call(command);
        expect(code === 2 || stdout.includes('"deny"')).toBe(true);
      });
});

describe.runIf(unix)("a subagent's file, which a repository can bring", () => {
  for (const [what, put] of Object.entries(REPLACED))
    test(`${what} names no model, and doesn't hold the hook`, () => {
      const folder = join(root, ".claude/agents");
      mkdirSync(folder, { recursive: true });
      const start = (type: string) => {
        const event = {
          hook_event_name: "PreToolUse",
          tool_name: "Agent",
          cwd: root,
          tool_input: { subagent_type: type },
        };
        return printed(
          "../src/hook-budget-standing.ts",
          `console.log(used.declaredModel(${JSON.stringify(event)}, ${JSON.stringify({ HOME: base })}));`,
        );
      };
      writeFileSync(join(folder, "fine.md"), "---\nmodel: opus\n---\n");
      expect(start("fine")).toBe("opus");
      put(join(folder, "dev.md"));
      expect(start("dev")).toBe("null");
    });
});

describe.runIf(unix)("the watchdog", () => {
  /** Runs `then` after the watchdog starts, in a process of its own. */
  function watched(host: string, then: string) {
    const guard = pathToFileURL(
      join(import.meta.dirname, "../src/hook-guard.ts"),
    );
    const script = `
      import { readFileSync } from "node:fs";
      import { hookIsStep, stuckAnswer, watchHook } from ${JSON.stringify(guard.href)};
      const finished = watchHook(stuckAnswer(${JSON.stringify(host)}), 300);
      ${then}`;
    return new Promise<{
      out: string;
      code: number | null;
      signal: string | null;
    }>((done) => {
      const child = spawn(process.execPath, [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        script,
      ]);
      let out = "";
      child.stdout.on("data", (chunk) => (out += String(chunk)));
      child.on("close", (code, signal) => done({ out, code, signal }));
    });
  }
  const stuck = () => {
    const pipe = join(base, "pipe");
    execFileSync("mkfifo", [pipe]);
    return `readFileSync(${JSON.stringify(pipe)});`;
  };

  test("denies and ends a hook held by a synchronous read", async () => {
    const { out, signal } = await watched("claude-code", stuck());
    expect(signal).toBe("SIGKILL");
    expect(JSON.parse(out)).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });

  test("ends a step's hook with no answer", async () => {
    const { out, signal } = await watched(
      "claude-code",
      `hookIsStep(); ${stuck()}`,
    );
    expect({ out, signal }).toEqual({ out: "", signal: "SIGKILL" });
  });

  test("leaves a hook that finished alone, and doesn't hold it", async () => {
    const { out, code } = await watched(
      "claude-code",
      `finished(); const end = Date.now() + 600; while (Date.now() < end);`,
    );
    expect({ out, code }).toEqual({ out: "", code: 0 });
    expect((await watched("claude-code", "")).code).toBe(0);
  });

  test("answers in each host's own words", () => {
    expect(JSON.parse(stuckAnswer("copilot"))).toMatchObject({
      permissionDecision: "deny",
    });
    // Codex's command prints its own deny once the hook fails.
    expect(stuckAnswer("codex")).toBe("");
    expect(hostOf(["hook", "a.yaml"])).toBe("claude-code");
    expect(hostOf(["hook", "a.yaml", "--host", "copilot"])).toBe("copilot");
  });
});
