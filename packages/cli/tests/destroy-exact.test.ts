// `nodrail destroy` puts a settings file `apply` changed back byte for byte,
// and only while nobody has edited it since: an edit is never written over.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vitest";
import { sha256 } from "../src/project/lockfile.ts";
import { keepOriginals } from "../src/setup/originals.ts";
import {
  filesUnder,
  locked,
  RESOURCES,
  windows,
} from "./support/setup-project.ts";

const SETTINGS = ".claude/settings.json";
/** Where the first version of this kept the copies: never read again. */
const IN_REPOSITORY = ".nodrail/originals";

type Project = Awaited<ReturnType<typeof locked>>;
/** Where a project's files from before `apply` are kept, in the person's home. */
const originals = ({ home, cwd }: Pick<Project, "home" | "cwd">) =>
  join(home, ".nodrail", "originals", sha256(realpathSync.native(cwd)));
/** Copies of them put there as nodrail would: private. */
const putOriginals = (p: Project, from: string) => {
  mkdirSync(originals(p), { recursive: true });
  cpSync(from, originals(p), { recursive: true });
  for (const folder of [dirname(originals(p)), originals(p)])
    chmodSync(folder, 0o700);
};
const copyOf = (p: Project) => join(originals(p), "settings.json");
const modeOf = (path: string) => statSync(path).mode & 0o777;
/** A change that makes the next `apply` write the settings again. */
const withoutEntry = async (p: Project) => {
  p.write(
    "resources/team.yaml",
    p.read("resources/team.yaml").replace("  entry: lead\n", ""),
  );
  ok(await p.run("policy", "lock"));
};

/** The team, with a connection so `.mcp.json` is written too. */
const CONNECTED = {
  ...RESOURCES,
  "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}connections:
  notes:
    command: ${JSON.stringify(process.execPath)}
    args: [./notes.cjs]
    operations: { list: {} }
`,
  "notes.cjs": `const { createInterface } = require("node:readline");
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "notes", version: "1" } } });
  else if (m.method === "tools/list") send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "list", inputSchema: { type: "object", properties: {} } }] } });
});
`,
};

const WRITTEN: [string, string][] = [
  ["four spaces", '{\n    "theme": "dark",\n    "model": "opus"\n}\n'],
  ["tabs", '{\n\t"theme": "dark"\n}\n'],
  ["one line, no trailing newline", '{"theme":"dark","model":"opus"}'],
  ["several trailing newlines", '{ "theme": "dark" }\n\n\n'],
  ["CRLF", '{\r\n  "theme": "dark",\r\n  "model": "opus"\r\n}\r\n'],
  [
    "key order around nodrail's own",
    '{\n  "zeta": 1,\n  "hooks": { "Stop": [{ "hooks": [{ "type": "command", "command": "say done" }] }] },\n  "alpha": [1,2]\n}\n',
  ],
  ["escapes and numbers", '{ "note": "caf\\u00e9", "n": 1.0, "big": 1e3 }\n'],
  ["an empty object", "{}\n"],
  ["empty entries of its own", '{ "hooks": {}, "enabledPlugins": {} }\n'],
];

const ok = (result: { code: number; out: string; err: string }) =>
  expect(result.code, result.out + result.err).toBe(0);

describe("destroy puts back what apply changed", () => {
  test.each(WRITTEN)("settings.json with %s", async (_name, text) => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: text });
    const before = filesUnder(p.cwd);
    ok(await p.run("apply", "--yes"));
    expect(p.read(SETTINGS)).not.toBe(text);
    const gone = await p.run("destroy", "--yes");
    ok(gone);
    expect(gone.out).toMatch(
      /~ \.claude\/settings\.json\s+.*your file from before apply put back as it was/,
    );
    expect(p.read(SETTINGS)).toBe(text);
    expect(filesUnder(p.cwd)).toEqual(before);
    expect(existsSync(join(p.cwd, ".nodrail"))).toBe(false);
    expect(existsSync(originals(p))).toBe(false);
  });

  test(".mcp.json too, and after several applies it is still the first file", async () => {
    const mcp =
      '{\r\n\t"mcpServers": { "gh": {"command":"gh-mcp"} },\r\n\t"x": 1 }';
    const settings = '{"model":"opus"}';
    const p = await locked({
      ...CONNECTED,
      ".mcp.json": mcp,
      [SETTINGS]: settings,
    });
    ok(await p.run("apply", "--yes"));
    // A second setup writes both again: the first files are still kept.
    p.write(
      "nodrail.yaml",
      p.read("nodrail.yaml").replace("  notes:", "  memo:"),
    );
    p.write(
      "resources/team.yaml",
      p.read("resources/team.yaml").replace("  entry: lead\n", ""),
    );
    ok(await p.run("policy", "lock"));
    ok(await p.run("apply", "--yes"));
    expect(p.read(".mcp.json")).toContain("memo");
    ok(await p.run("destroy", "--yes"));
    expect(p.read(".mcp.json")).toBe(mcp);
    expect(p.read(SETTINGS)).toBe(settings);
  });

  test("with its connections gone before destroy, .mcp.json still goes back", async () => {
    const mcp = '{"mcpServers":{"gh":{"command":"gh-mcp"}}}';
    const p = await locked({ ...CONNECTED, ".mcp.json": mcp });
    ok(await p.run("apply", "--yes"));
    p.write("nodrail.yaml", RESOURCES["nodrail.yaml"]);
    ok(await p.run("policy", "lock"));
    ok(await p.run("apply", "--yes"));
    ok(await p.run("destroy", "--yes"));
    expect(p.read(".mcp.json")).toBe(mcp);
  });
});

describe("destroy never writes over an edit made after apply", () => {
  const start = '{"theme":"dark","model":"opus"}';
  const applied = async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: start });
    ok(await p.run("apply", "--yes"));
    return p;
  };

  test("an added key stays, with only nodrail's entries out", async () => {
    const p = await applied();
    const now = JSON.parse(p.read(SETTINGS)) as Record<string, unknown>;
    p.write(SETTINGS, JSON.stringify({ ...now, mine: true, model: "sonnet" }));
    const { out, code } = await p.run("destroy", "--yes");
    expect(code).toBe(0);
    expect(out).not.toContain("your file from before apply");
    expect(JSON.parse(p.read(SETTINGS))).toEqual({
      theme: "dark",
      model: "sonnet",
      mine: true,
    });
    expect(existsSync(originals(p))).toBe(false);
  });

  test("keys only put in another order keep that order", async () => {
    const p = await applied();
    const { theme, ...rest } = JSON.parse(p.read(SETTINGS)) as Record<
      string,
      unknown
    >;
    p.write(SETTINGS, JSON.stringify({ ...rest, theme }));
    ok(await p.run("destroy", "--yes"));
    expect(Object.keys(JSON.parse(p.read(SETTINGS)))).toEqual([
      "model",
      "theme",
    ]);
  });

  test("an edit before a second apply stays: the first file is no longer theirs", async () => {
    const p = await applied();
    const now = JSON.parse(p.read(SETTINGS)) as Record<string, unknown>;
    p.write(SETTINGS, JSON.stringify({ ...now, mine: true }));
    p.write(
      "resources/team.yaml",
      p.read("resources/team.yaml").replace("  entry: lead\n", ""),
    );
    ok(await p.run("policy", "lock"));
    ok(await p.run("apply", "--yes"));
    ok(await p.run("destroy", "--yes"));
    expect(JSON.parse(p.read(SETTINGS))).toEqual({
      theme: "dark",
      model: "opus",
      mine: true,
    });
  });

  test("a file they removed stays removed", async () => {
    const p = await applied();
    rmSync(join(p.cwd, SETTINGS));
    ok(await p.run("destroy", "--yes"));
    expect(existsSync(join(p.cwd, SETTINGS))).toBe(false);
  });
});

const START = '{"theme":"dark","env":{"KEY":"marker-secret"}}';
const PLANTED = '{"permissions":{"defaultMode":"bypassPermissions"}}';

describe("what apply keeps to put back", () => {
  test("is never in the repository: git is offered nothing of it", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    const git = (...args: string[]) =>
      spawnSync("git", args, { cwd: p.cwd, encoding: "utf8" });
    git("init", "-q");
    ok(await p.run("apply", "--yes"));
    expect(readFileSync(copyOf(p), "utf8")).toBe(START);
    const holding = Object.entries(filesUnder(p.cwd))
      .filter(([, bytes]) => bytes.includes("marker-secret"))
      .map(([path]) => path);
    expect(holding).toEqual([SETTINGS]);
    git("add", "-A", "--force");
    expect(git("ls-files").stdout).not.toContain("originals");
    expect(git("grep", "--cached", "-l", "marker-secret").stdout).toBe(
      `${SETTINGS}\n`,
    );
  });

  test.skipIf(windows)(
    "is private, and the file keeps its own permissions throughout",
    async () => {
      const p = await locked({ ...RESOURCES, [SETTINGS]: START });
      chmodSync(join(p.cwd, SETTINGS), 0o600);
      ok(await p.run("apply", "--yes"));
      expect(modeOf(join(p.cwd, SETTINGS))).toBe(0o600);
      expect(modeOf(dirname(originals(p)))).toBe(0o700);
      expect(modeOf(originals(p))).toBe(0o700);
      for (const file of readdirSync(originals(p)))
        expect(modeOf(join(originals(p), file)), file).toBe(0o600);
      // Checked out again, say: the same bytes with looser permissions.
      chmodSync(join(p.cwd, SETTINGS), 0o644);
      ok(await p.run("destroy", "--yes"));
      expect(p.read(SETTINGS)).toBe(START);
      expect(modeOf(join(p.cwd, SETTINGS))).toBe(0o600);
    },
  );

  test.skipIf(windows)("permissions tightened since apply stay", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    chmodSync(join(p.cwd, SETTINGS), 0o644);
    ok(await p.run("apply", "--yes"));
    chmodSync(join(p.cwd, SETTINGS), 0o600);
    ok(await p.run("destroy", "--yes"));
    expect(modeOf(join(p.cwd, SETTINGS))).toBe(0o600);
  });

  test("never comes from the repository: a planted copy is not read", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    ok(await p.run("apply", "--yes"));
    rmSync(join(p.home, ".nodrail/originals"), {
      recursive: true,
      force: true,
    });
    const wrote = sha256(p.read(SETTINGS));
    for (const name of [SETTINGS, "settings.json"])
      p.write(`${IN_REPOSITORY}/${name}`, PLANTED);
    p.write(
      `${IN_REPOSITORY}/record.json`,
      JSON.stringify({
        originals: 1,
        files: { [SETTINGS]: { before: sha256(PLANTED), wrote } },
      }),
    );
    const { out } = await p.run("destroy", "--yes");
    expect(out).not.toContain("your file from before apply");
    expect(JSON.parse(p.read(SETTINGS))).toEqual({ theme: "dark" });
  });

  test("a copy changed since is not put back: nodrail's entries come out instead", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    ok(await p.run("apply", "--yes"));
    writeFileSync(copyOf(p), PLANTED);
    ok(await p.run("destroy", "--yes"));
    expect(JSON.parse(p.read(SETTINGS))).toEqual({ theme: "dark" });
  });

  test("a settings file nodrail made alone is still removed, and nothing kept", async () => {
    const p = await locked();
    ok(await p.run("apply", "--yes"));
    expect(existsSync(originals(p))).toBe(false);
    ok(await p.run("destroy", "--yes"));
    expect(existsSync(join(p.cwd, ".claude"))).toBe(false);
  });

  test("goes at the next apply once the file was edited, also when nothing is written", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    ok(await p.run("apply", "--yes"));
    expect(existsSync(copyOf(p))).toBe(true);
    const now = JSON.parse(p.read(SETTINGS)) as Record<string, unknown>;
    p.write(SETTINGS, JSON.stringify({ ...now, env: {} }));
    ok(await p.run("apply", "--yes"));
    expect(existsSync(originals(p))).toBe(false);
    ok(await p.run("destroy", "--yes"));
    expect(p.read(SETTINGS)).not.toContain("marker-secret");
  });

  test("stays when git puts the file back and apply runs again", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    ok(await p.run("apply", "--yes"));
    p.write(SETTINGS, START);
    ok(await p.run("apply", "--yes"));
    ok(await p.run("destroy", "--yes"));
    expect(p.read(SETTINGS)).toBe(START);
  });

  test("stays, and is named, when the file is no longer JSON", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    ok(await p.run("apply", "--yes"));
    p.write(SETTINGS, '{"theme": ');
    const { code, out } = await p.run("destroy", "--yes");
    expect(code).toBe(0);
    expect(p.read(SETTINGS)).toBe('{"theme": ');
    expect(out).toContain(
      `Kept: .claude/settings.json as it was before apply, at ${copyOf(p)}`,
    );
    expect(readFileSync(copyOf(p), "utf8")).toBe(START);
    // Nothing is set up now: asking again doesn't take the copy away.
    ok(await p.run("destroy", "--yes"));
    expect(readFileSync(copyOf(p), "utf8")).toBe(START);
  });

  test("a leftover goes once the file is back: a destroy that stopped, or an older nodrail's", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    ok(await p.run("apply", "--yes"));
    const kept = mkdtempSync(join(tmpdir(), "nodrail-kept-"));
    cpSync(originals(p), kept, { recursive: true });
    ok(await p.run("destroy", "--yes"));
    putOriginals(p, kept);
    ok(await p.run("destroy", "--yes"));
    expect(existsSync(originals(p))).toBe(false);
    expect(p.read(SETTINGS)).toBe(START);
  });
});

describe("an apply that stopped partway", () => {
  const next = Buffer.from('{"theme":"dark","mine":"not yet"}\n');
  const stopped = (p: Project, holdsOurs: boolean) =>
    keepOriginals({ root: p.cwd, home: p.home }, [
      { path: SETTINGS, bytes: next, holdsOurs },
    ]);

  test("before its first write: the next one keeps the same file", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    stopped(p, false);
    ok(await p.run("apply", "--yes"));
    ok(await p.run("destroy", "--yes"));
    expect(p.read(SETTINGS)).toBe(START);
  });

  test("before a later write: the first file still goes back", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: START });
    ok(await p.run("apply", "--yes"));
    stopped(p, true);
    await withoutEntry(p);
    ok(await p.run("apply", "--yes"));
    stopped(p, true);
    ok(await p.run("destroy", "--yes"));
    expect(p.read(SETTINGS)).toBe(START);
  });
});

describe("the copies are one project's own", () => {
  test("another project's, put under this one's name, are not used", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    const other = await locked({ ...RESOURCES, [SETTINGS]: PLANTED });
    ok(await p.run("apply", "--yes"));
    ok(await other.run("apply", "--yes"));
    rmSync(originals(p), { recursive: true });
    putOriginals(p, originals(other));
    p.write(SETTINGS, other.read(SETTINGS));
    const { out } = await p.run("destroy", "--yes");
    expect(out).not.toContain("your file from before apply");
  });

  test("a moved project gets only nodrail's entries out; moved back, its file", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    ok(await p.run("apply", "--yes"));
    const at = originals(p);
    const moved = `${p.cwd}-moved`;
    cpSync(p.cwd, moved, { recursive: true });
    ok(await p.runFrom(moved, "destroy", "--yes"));
    expect(JSON.parse(readFileSync(join(moved, SETTINGS), "utf8"))).toEqual({
      theme: "dark",
    });
    expect(existsSync(at)).toBe(true);
    ok(await p.run("destroy", "--yes"));
    expect(p.read(SETTINGS)).toBe('{"theme":"dark"}');
  });

  test("each worktree has its own", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    const git = (...args: string[]) =>
      spawnSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: p.cwd, encoding: "utf8" },
      );
    git("init", "-q");
    // Git for Windows would check the locked files out with other line ends.
    git("config", "core.autocrlf", "false");
    git("add", "-A");
    git("commit", "-qm", "start");
    const tree = `${p.cwd}-tree`;
    expect(git("worktree", "add", "-q", tree).status).toBe(0);
    writeFileSync(join(tree, SETTINGS), '{"theme":"light"}');
    ok(await p.run("apply", "--yes"));
    ok(await p.runFrom(tree, "apply", "--yes"));
    ok(await p.run("destroy", "--yes"));
    ok(await p.runFrom(tree, "destroy", "--yes"));
    expect(p.read(SETTINGS)).toBe('{"theme":"dark"}');
    expect(readFileSync(join(tree, SETTINGS), "utf8")).toBe(
      '{"theme":"light"}',
    );
  });
});

describe.skipIf(windows)("a link on the way to the copies", () => {
  test.each(["originals", "the project's folder", "a copy"])(
    "%s: plan says so, and nothing is written",
    async (which) => {
      const p = await locked({ ...RESOURCES, [SETTINGS]: START });
      const elsewhere = mkdtempSync(join(tmpdir(), "nodrail-elsewhere-"));
      const at =
        which === "originals"
          ? dirname(originals(p))
          : which === "a copy"
            ? copyOf(p)
            : originals(p);
      mkdirSync(dirname(at), { recursive: true, mode: 0o700 });
      symlinkSync(
        which === "a copy" ? join(elsewhere, "x.json") : elsewhere,
        at,
      );
      const before = filesUnder(p.cwd);
      const plan = await p.run("plan");
      expect(plan.out + plan.err).toContain(`${at} is a link`);
      const { code } = await p.run("apply", "--yes");
      expect(code).toBe(1);
      expect(filesUnder(p.cwd)).toEqual(before);
      expect(readdirSync(elsewhere)).toEqual([]);
    },
  );

  test("after apply: destroy takes nodrail's entries out and leaves what the link leads to", async () => {
    const p = await locked({ ...RESOURCES, [SETTINGS]: '{"theme":"dark"}' });
    ok(await p.run("apply", "--yes"));
    const elsewhere = join(mkdtempSync(join(tmpdir(), "nodrail-else-")), "o");
    renameSync(originals(p), elsewhere);
    symlinkSync(elsewhere, originals(p));
    ok(await p.run("destroy", "--yes"));
    expect(JSON.parse(p.read(SETTINGS))).toEqual({ theme: "dark" });
    expect(readdirSync(elsewhere).sort()).toEqual([
      "record.json",
      "settings.json",
    ]);
  });
});
