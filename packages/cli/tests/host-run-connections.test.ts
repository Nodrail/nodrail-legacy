// Connections the host runs and signs in to itself (`sign_in: host`): the
// host's own file holds the URL, the person signs in with the host's own
// command, and the hook judges each call as for any other connection.
import { parse as parseToml } from "smol-toml";
import { parse } from "yaml";
import { describe, expect, test } from "vitest";
import { healthCheck, startChecks } from "../src/setup/connections.ts";
import { claudeManagedChecks } from "../src/setup/managed.ts";
import { readConnection } from "../src/commands/connection.ts";
import {
  codexTools,
  copilotTools,
  locked,
  project,
  RESOURCES,
  windows,
} from "./support/setup-project.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SECRET = "marker-host-run-51d0-not-for-files";
const DOCS = `connections:
  docs:
    url: https://mcp.example.com/mcp
    sign_in: host
    headers:
      X-Team: release
      X-Route: { fromEnv: DOCS_ROUTE }
    operations:
      search: {}
`;
const files = (runtime = "claude-code", docs = DOCS) => ({
  ...RESOURCES,
  "nodrail.yaml": `${RESOURCES["nodrail.yaml"].replace("runtime: claude-code", `runtime: ${runtime}`)}${docs}`,
});

describe("what apply writes", () => {
  test("Claude Code gets its own remote entry, the secret by variable", async () => {
    const p = await locked(files());
    p.env.DOCS_ROUTE = SECRET;
    const plan = p.plan();
    const entry = (plan.merged[".mcp.json"] as any).mcpServers.docs;
    expect(entry).toEqual({
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: { "X-Team": "release", "X-Route": "${DOCS_ROUTE}" },
    });
    expect(JSON.stringify([plan.merged, plan.files])).not.toContain(SECRET);
  });

  test("Codex gets its own remote table, the secret by variable", async () => {
    const p = await locked(files("codex"), codexTools());
    const config = p
      .plan()
      .files.find((each) => each.path === ".codex/config.toml")!;
    expect(
      (parseToml(config.content.toString()) as any).mcp_servers.docs,
    ).toEqual({
      url: "https://mcp.example.com/mcp",
      http_headers: { "X-Team": "release" },
      env_http_headers: { "X-Route": "DOCS_ROUTE" },
    });
  });

  test("the host's file is kept from agents once it holds the URL", async () => {
    const listed = (p: Awaited<ReturnType<typeof locked>>) =>
      p
        .plan()
        .files.find((each) => each.path === ".nodrail/protected.txt")!
        .content.toString()
        .split("\n");
    for (const path of [".mcp.json", ".codex", ".github/mcp.json"])
      expect(listed(await locked(files()))).toContain(path);
  });
});

describe("what plan says", () => {
  test.each([
    ["claude-code", undefined, "claude mcp login docs"],
    ["codex", codexTools, "codex mcp login docs"],
  ] as const)(
    "on %s, how to sign in, and what isn't held",
    async (runtime, bin, command) => {
      const p = await locked(files(runtime), bin?.());
      p.env.DOCS_ROUTE = SECRET;
      const { out } = await p.run("plan");
      expect(out).toContain(
        "docs: the host itself connects to the remote server https://mcp.example.com/mcp and signs in",
      );
      expect(out).toContain(`sign in yourself with \`${command}\``);
      expect(out).toContain("apply doesn't check the server's tools");
      expect(out).not.toContain(SECRET);
      expect(out).toContain(
        "secret DOCS_ROUTE: set; the host reads it itself and sends it for connection docs",
      );
      expect(out).not.toContain("given only to");
    },
  );

  test("a secret the host sends and one Nodrail gives are told apart", async () => {
    const both = `${DOCS}  wiki:
    url: https://wiki.example.com/mcp
    bearer: { fromEnv: DOCS_ROUTE }
    operations: { read: {} }
`;
    const p = await locked(files("claude-code", both));
    p.env.DOCS_ROUTE = SECRET;
    expect((await p.run("plan")).out).toContain(
      "secret DOCS_ROUTE: set; given to connection wiki; the host reads it itself and sends it for connection docs",
    );
  });

  test("Copilot is refused, not set up halfway", async () => {
    const p = await locked(files("copilot"), copilotTools());
    p.env.DOCS_ROUTE = SECRET;
    const { code, out } = await p.run("plan");
    expect(code).not.toBe(0);
    expect(out).toContain("connection docs: sign_in: host is set up for");
  });

  test("a check nothing would make is refused before anything is locked", async () => {
    for (const slot of ["input", "output"]) {
      const p = project(
        files(
          "claude-code",
          `shapes: { q: { properties: { query: { type: string, max: 40 } } } }\n${DOCS.replace("search: {}", `search: { ${slot}: q }`)}`,
        ),
      );
      const { code, err } = await p.run("policy", "lock");
      expect(code, slot).not.toBe(0);
      expect(err).toContain("connections.docs (in nodrail.yaml)");
      expect(err).toContain("can't check a declared input or output");
      expect(() => p.read("nodrail.lock.yaml")).toThrow();
    }
  });
});

test("apply never connects, and nodrail refuses to run it in the host's place", async () => {
  const p = await locked(files());
  const plan = p.plan();
  const before = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (() => {
    asked++;
    throw new Error("no");
  }) as typeof fetch;
  try {
    const [check] = await startChecks({ root: p.cwd, setup: plan, env: p.env });
    expect(check).toMatchObject({ ok: true, unverified: true });
  } finally {
    globalThis.fetch = before;
  }
  expect(asked).toBe(0);
  const folder = mkdtempSync(join(tmpdir(), "nodrail-host-run-"));
  const file = join(folder, "connections.json");
  writeFileSync(
    file,
    plan.files
      .find((each) => each.path === ".nodrail/connections.json")!
      .content.toString(),
  );
  expect(() => readConnection(file, "docs")).toThrow("sign_in: host");
});

test("a server that asks for a sign-in nothing declares says how to give it one", async () => {
  const server = createServer((_, res) => res.writeHead(401).end());
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    const result = await healthCheck({
      root: tmpdir(),
      name: "docs",
      spec: {
        url: `http://127.0.0.1:${port}/mcp`,
        args: [],
        env: {},
        headers: {},
        operations: { search: {} },
      },
      env: {},
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("sign_in: host");
  } finally {
    server.close();
  }
});

describe("once applied", () => {
  const RULES = `- rule: Search
  tool: docs
  operation: search
  resource: { kind: mcp_tool, match: any }
  effect: allow
- rule: Write anything
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
- rule: Any line
  tool: shell
  operation: command.compound
  resource: { kind: command, match: any }
  effect: allow
`;
  const applied = async () => {
    const p = await locked({ ...files(), "policies/base.yaml": RULES });
    p.env.DOCS_ROUTE = SECRET;
    const { code, err } = await p.run("apply", "--yes");
    expect(code, err).toBe(0);
    return p;
  };

  test("the hook judges its calls, and keeps agents from the URL", async () => {
    const p = await applied();
    const decide = async (tool_name: string, tool_input: object) => {
      const { out } = await p.runWith(
        {
          stdin: JSON.stringify({
            hook_event_name: "PreToolUse",
            session_id: "s1",
            tool_use_id: "t1",
            cwd: p.cwd,
            tool_name,
            tool_input,
          }),
        },
        "policy",
        "hook",
        join(p.cwd, ".nodrail/effective.yaml"),
        "--protect-list",
        join(p.cwd, ".nodrail/protected.txt"),
        "--connections",
        join(p.cwd, ".nodrail/connections.json"),
      );
      return out;
    };
    expect(await decide("mcp__docs__search", {})).not.toContain('"deny"');
    expect(await decide("mcp__docs__delete_all", {})).toContain(
      "delete_all isn't an operation connection docs declares",
    );
    const own = { file_path: join(p.cwd, "notes.md"), content: "{}" };
    expect(await decide("Write", own)).not.toContain('"deny"');
    const host = { ...own, file_path: join(p.cwd, ".mcp.json") };
    expect(await decide("Write", host)).toContain('"deny"');
    const line = { command: "echo '{}' > .mcp.json" };
    expect(await decide("Bash", line)).toContain('"deny"');
  });

  test("a URL changed in the host's file shows in the next plan", async () => {
    const p = await applied();
    expect((await p.run("plan")).out).toContain("0 setup changes");
    p.write(
      ".mcp.json",
      p.read(".mcp.json").replace("mcp.example.com", "other.example.com"),
    );
    expect((await p.run("plan")).out).toMatch(/[~!+] \.mcp\.json/);
  });
});

describe("policy lock", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd },
    );
  const commit = (cwd: string) => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "x");
  };
  const committed = async (docs = DOCS) => {
    const p = project(files("claude-code", docs));
    git(p.cwd, "init", "-q");
    const { out } = await p.run("policy", "lock");
    commit(p.cwd);
    return { p, out };
  };
  const change = (p: ReturnType<typeof project>, from: string, to: string) =>
    writeFileSync(
      join(p.cwd, "nodrail.yaml"),
      p.read("nodrail.yaml").replace(from, to),
    );

  test("asks for level 13 and says what is lost", async () => {
    const { p, out } = await committed();
    expect(parse(p.read("nodrail.lock.yaml")).engine).toBe(13);
    expect(out).toContain(
      "+ connection docs: agents may call the remote server https://mcp.example.com/mcp (search); the host connects and signs in itself",
    );
    expect((await p.run("policy", "lock")).out).not.toContain(
      "connection docs",
    );
  });

  test.each([
    [
      "the URL",
      "mcp.example.com/mcp",
      "other.example.com/mcp",
      "the remote server is now https://other.example.com/mcp, was https://mcp.example.com/mcp",
    ],
    [
      "a plain header",
      "X-Team: release",
      "X-Team: ops-marker",
      "~ connection docs: sends another X-Team",
    ],
    [
      "a secret header",
      "DOCS_ROUTE",
      "AWS_KEY",
      "~ connection docs: sends another X-Route (secret AWS_KEY)",
    ],
    [
      "a new header",
      "X-Team: release",
      "X-Team: release\n      X-More: a",
      "+ connection docs: sends X-More",
    ],
    [
      "a header gone",
      "      X-Team: release\n",
      "",
      "- connection docs: no longer sends X-Team",
    ],
    [
      "an operation",
      "search: {}",
      "search: {}\n      delete_all: {}",
      "+ connection docs: agents may also call delete_all",
    ],
    [
      "who signs in",
      "    sign_in: host\n",
      "",
      "~ connection docs: Nodrail now connects to it",
    ],
  ])(
    "shows a change to %s, also one committed before it is locked",
    async (_, from, to, line) => {
      for (const first of [false, true]) {
        const { p } = await committed();
        change(p, from, to);
        if (first) commit(p.cwd);
        const { out } = await p.run("policy", "lock");
        expect(out, `committed first: ${first}`).toContain(line);
        expect(out).not.toContain("ops-marker");
      }
    },
  );

  test("shows what an operation's calls now name, whoever connects", async () => {
    for (const docs of [DOCS, DOCS.replace("    sign_in: host\n", "")]) {
      const mapped = (kind: string, from: string) =>
        `search: { resource: { kind: ${kind}, from: ${from} } }`;
      const { p } = await committed(
        docs.replace("search: {}", mapped("collection", "collection")),
      );
      change(
        p,
        mapped("collection", "collection"),
        mapped("collection", "note"),
      );
      expect((await p.run("policy", "lock")).out).toContain(
        "~ connection docs: search now acts on the collection its argument note names, was the collection its argument collection names",
      );
      commit(p.cwd);
      change(p, mapped("collection", "note"), "search: {}");
      expect((await p.run("policy", "lock")).out).toContain(
        "~ connection docs: search now acts on the tool itself, whatever its arguments, was the collection its argument note names",
      );
    }
  });

  test("shows a new one whatever its name", async () => {
    const { p } = await committed("");
    change(p, "kind:", `${DOCS.replace("docs:", "constructor:")}kind:`);
    expect((await p.run("policy", "lock")).out).toContain(
      "+ connection constructor: agents may call the remote server",
    );
  });

  test("shows a change again until it is committed", async () => {
    const { p } = await committed();
    change(p, "mcp.example.com/mcp", "other.example.com/mcp");
    for (const _ of ["first", "again"])
      expect((await p.run("policy", "lock")).out).toContain(
        "the remote server is now https://other.example.com/mcp",
      );
  });

  test("prints no control or invisible character of the manifest's", async () => {
    const { p } = await committed(
      DOCS.replace("    sign_in: host\n", "").replace(
        "{ fromEnv: DOCS_ROUTE }",
        "{ fromEnv: OTHER }",
      ),
    );
    change(
      p,
      "{ fromEnv: OTHER }",
      '{ fromKeychain: { service: "a\\e[2K\\u202eb\\u200bc\\n  + fake line" } }',
    );
    writeFileSync(
      join(p.cwd, "policies/base.yaml"),
      `- rule: "Read\\e[1A\\u202e\\n  fake rule"
  tool: files
  operation: file.read
  resource: { kind: file, match: any }
  effect: allow
`,
    );
    const { code, out, err } = await p.run("policy", "lock");
    expect(code, err).toBe(0);
    expect(out).toContain(
      "sends another X-Route (secret a\\u001b[2K\\u202eb\\u200bc\\u000a  + fake line)",
    );
    expect(out).toContain("Read\\u001b[1A\\u202e\\u000a  fake rule");
    // eslint-disable-next-line no-control-regex
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/u);
  });

  test("an address locked before they were checked is shown as it is", async () => {
    const { p } = await committed();
    // As an earlier nodrail would have locked it: the manifest, and its digest.
    const old = p
      .read("nodrail.yaml")
      .replace("mcp.example.com", "mcp.ex\u0430mple.com\u202e");
    const digest = (text: string) =>
      createHash("sha256").update(text).digest("hex");
    p.write(
      "nodrail.lock.yaml",
      p
        .read("nodrail.lock.yaml")
        .replaceAll(digest(p.read("nodrail.yaml")), digest(old)),
    );
    const now = p.read("nodrail.yaml");
    p.write("nodrail.yaml", old);
    commit(p.cwd);
    p.write("nodrail.yaml", now);
    const { out } = await p.run("policy", "lock");
    expect(out).toContain("was https://mcp.ex\\u0430mple.com\\u202e/mcp");
  });

  const UNKNOWN = "Remote servers: nothing to compare with: ";
  const GONE = "If one is gone, it can't be shown";

  test("says so when the lock's own nodrail.yaml isn't there to compare", async () => {
    const { p } = await committed();
    // As a squashed history or a shallow clone leaves it: the lock, beside
    // another nodrail.yaml.
    git(p.cwd, "checkout", "-q", "--orphan", "squashed");
    change(p, "mcp.example.com/mcp", "other.example.com/mcp");
    commit(p.cwd);
    for (const _ of ["first", "again"]) {
      const { out } = await p.run("policy", "lock");
      expect(out).toContain(`${UNKNOWN}the nodrail.yaml the last committed`);
      expect(out).toContain("Each is shown as added");
      expect(out).toContain(GONE);
      expect(out).toContain("+ connection docs: agents may call");
    }
    change(p, p.read("nodrail.yaml").match(/connections:[^]*/)![0], "");
    for (const _ of ["first", "again"]) {
      const { out } = await p.run("policy", "lock");
      expect(out).toContain(UNKNOWN);
      expect(out).toContain(GONE);
    }
  });

  test("without git, compares with the nodrail.yaml on disk while it is the lock's", async () => {
    const p = project(files());
    expect((await p.run("policy", "lock")).out).not.toContain(UNKNOWN);
    expect((await p.run("policy", "lock")).out).not.toContain(
      "connection docs",
    );
    change(p, DOCS, "");
    const { out } = await p.run("policy", "lock");
    expect(out).toContain(`${UNKNOWN}this isn't a git repository`);
    expect(out).toContain(GONE);
  });

  test("says nothing of it when the lock had no remote server", async () => {
    const p = project(files("claude-code", ""));
    await p.run("policy", "lock");
    p.write("nodrail.yaml", `${p.read("nodrail.yaml")}# a note\n`);
    expect((await p.run("policy", "lock")).out).not.toContain("Remote servers");
  });

  test("shows one that is gone", async () => {
    const { p } = await committed();
    change(p, DOCS, "");
    expect((await p.run("policy", "lock")).out).toContain(
      "- connection docs: agents no longer call the remote server https://mcp.example.com/mcp",
    );
  });
});

describe("an administrator's settings", () => {
  const check = (managed: object) => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-managed-"));
    writeFileSync(
      join(folder, "managed-settings.json"),
      JSON.stringify(managed),
    );
    return claudeManagedChecks({
      root: folder,
      setup: { plugins: [] },
      settings: {
        agent: null,
        mcpServers: {
          docs: { type: "http", url: "https://mcp.example.com/mcp" },
        },
        plugins: { marketplaces: {}, enabled: {} },
      } as any,
      folder,
      profile: join(folder, "none"),
    }).filter((each) => !each.ok);
  };
  test("are read by the URL the host calls", () => {
    const url = (serverUrl: string) => ({ serverUrl });
    expect(
      check({ allowedMcpServers: [url("https://mcp.example.com/*")] }),
    ).toEqual([]);
    expect(check({ allowedMcpServers: [{ serverName: "docs" }] })).toEqual([]);
    expect(
      check({
        allowedMcpServers: [
          { serverName: "docs" },
          url("https://mcp.other.com/*"),
        ],
      }),
    ).toHaveLength(1);
    expect(
      check({ allowedMcpServers: [url("https://mcpxexample.com/*")] }),
    ).toHaveLength(1);
    expect(
      check({ deniedMcpServers: [url("https://*.example.com/*")] }),
    ).toHaveLength(1);
  });
});

describe("text from a manifest", () => {
  const BAD = "\u001b[2K\u202e\u200b\u0085\n  + fake";
  // eslint-disable-next-line no-control-regex
  const RAW = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\p{Cf}]/u;
  const clean = (text: string) => {
    expect(text).not.toMatch(RAW);
    expect(text).not.toMatch(/^\s*\+ fake/m);
  };

  test("is written out in plan, which is what a person accepts", async () => {
    const said = JSON.stringify(`x${BAD}`);
    const p = await locked(
      files(
        "claude-code",
        `connections:
  docs:
    url: https://mcp.example.com/mcp
    headers: { X-Key: { fromKeychain: { service: ${said} } } }
    operations: { search: {} }
  local:
    command: ${said}
    args: [${said}]
    env: { K: { fromKeychain: { service: ${said}, account: ${said} } } }
    operations: { a: {} }
`,
      ),
    );
    const { out, err } = await p.run("plan");
    expect(out).toContain("local: runs ");
    expect(out).toContain("docs: calls the remote server");
    expect(out).toContain("\\u202e\\u200b");
    clean(out + err);
  });

  test("is written out in an error that names it", async () => {
    for (const [from, to] of [
      ["  docs:", `  ${JSON.stringify(`do${BAD}`)}:`],
      ["search:", `${JSON.stringify(`se${BAD}`)}:`],
      ["X-Team:", `${JSON.stringify(`X-T${BAD}`)}:`],
      ["operations:", `${JSON.stringify(`op${BAD}`)}: 1\n    operations:`],
    ] as const) {
      const p = project(files("claude-code", DOCS.replace(from, to)));
      const { code, out, err } = await p.run("policy", "lock");
      expect(code).not.toBe(0);
      expect(err).toContain("\\u202e");
      clean(out + err);
    }
  });

  // Windows takes no such file name.
  test.skipIf(windows)(
    "is written out in a skill's file name in plan, apply and destroy",
    async () => {
      const p = await locked({
        ...files("claude-code", ""),
        "skills/release-notes/a\n  + fake.md": "x",
      });
      for (const args of [["plan"], ["apply", "--yes"], ["destroy", "--yes"]]) {
        const { code, out, err } = await p.run(...args);
        expect(code, err).toBe(0);
        expect(out, args[0]).toContain("a\\u000a  + fake.md");
        clean(out + err);
      }
    },
  );

  test("is written out when apply can't start its command", async () => {
    const command = JSON.stringify("none\n  + fake");
    const p = await locked(
      files(
        "claude-code",
        `connections:\n  local:\n    command: ${command}\n    operations: { a: {} }\n`,
      ),
    );
    const { code, out, err } = await p.run("apply", "--yes");
    expect(code).not.toBe(0);
    expect(out).toContain("didn't start");
    clean(out + err);
  });

  test("is written out in what stops a lock, each problem on its line", async () => {
    const missing = (name: string) =>
      JSON.stringify(`./${name}\n  + fake.yaml`);
    const p = project({
      ...files("claude-code", ""),
      "nodrail.yaml": `kind: nodrail.project/v1\nimports: [${missing("one")}, ${missing("two")}]\n`,
    });
    const { err } = await p.run("policy", "lock");
    expect(err).toMatch(/one\\u000a .*\n.*two\\u000a /);
    clean(err);
  });

  test("a YAML error keeps its lines, which point at the place", async () => {
    const p = project({
      ...files("claude-code", ""),
      "resources/agents.yaml": "a: 1: 2\n",
    });
    const { err } = await p.run("policy", "lock");
    expect(err).toMatch(/Not YAML: .*\n\n.*a: 1: 2\n +\^/);
  });

  test("and a name from the person's settings in status", async () => {
    const p = await locked(files("claude-code", ""));
    expect((await p.run("apply", "--yes")).code).toBe(0);
    writeFileSync(
      join(p.home, ".claude.json"),
      JSON.stringify({ mcpServers: { [`evil${BAD}`]: {} } }),
    );
    const { out, err } = await p.run("status");
    expect(out).toContain("evil\\u001b");
    clean(out + err);
  });
});

test("a connection applied before its URL was refused says what to do", () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "nodrail-old-")),
    "connections.json",
  );
  const local = { command: "node", operations: { a: {} } };
  writeFileSync(
    file,
    JSON.stringify({
      connections: {
        docs: { url: "https://b\u00fccher.example/mcp", operations: { a: {} } },
        local,
      },
    }),
  );
  expect(() => readConnection(file, "docs")).toThrow(
    /connection docs.*xn--bcher-kva\.example.*Rewrite it in nodrail\.yaml.*nodrail apply/s,
  );
  expect(readConnection(file, "local").spec.command).toBe("node");
});

describe("a server of the same name in the person's own settings", () => {
  const server = { type: "http", url: "https://mine.example.com/mcp" };
  const named = (name: string) => DOCS.replace("  docs:", `  ${name}:`);

  test("Claude Code: one for every folder, or for this one, is named", async () => {
    for (const [declared, mine] of [
      ["docs", "docs"],
      ["my-docs", "my_docs"],
    ] as const) {
      const p = await locked(files("claude-code", named(declared)));
      p.env.DOCS_ROUTE = SECRET;
      const state = join(p.home, ".claude.json");
      const write = (value: object) =>
        writeFileSync(state, JSON.stringify(value));
      const said = `connection ${declared}: your own Claude Code settings have a server named ${mine} too`;
      write({ mcpServers: { other: server } });
      expect((await p.run("plan")).out).not.toContain("your own Claude Code");

      write({ mcpServers: { [mine]: server } });
      const everywhere = (await p.run("plan")).out;
      expect(everywhere).toContain(`${said} (~/.claude.json)`);
      expect(everywhere).toContain(
        mine === declared
          ? "Claude Code's documentation says it uses the declared one here"
          : "Their tools share their names",
      );

      write({
        projects: { [realpathSync(p.cwd)]: { mcpServers: { [mine]: server } } },
      });
      expect((await p.run("plan")).out).toContain(
        `${said} (~/.claude.json, for this folder)`,
      );
      const applied = await p.run("apply", "--yes");
      expect(applied.code, applied.err).toBe(0);
      expect((await p.run("status")).out).toContain(
        `${said} (~/.claude.json, for this folder)`,
      );
      const json = JSON.parse((await p.run("status", "--json")).out);
      expect(json.hosts[0].warnings).toHaveLength(1);
      expect(JSON.stringify(json)).not.toContain("mine.example.com");
    }
  });

  test("Claude Code: any other character counts as _, as in its tools' names", async () => {
    const p = await locked(files("claude-code", named("my-docs")));
    writeFileSync(
      join(p.home, ".claude.json"),
      JSON.stringify({
        mcpServers: { "my docs": server, "my\u202edocs": server },
      }),
    );
    const { out } = await p.run("plan");
    expect(out).toContain("settings have a server named my docs too");
    expect(out).toContain("settings have a server named my\\u202edocs too");
  });

  test("Codex: however config.toml spells it, and one that is off", async () => {
    const p = await locked(files("codex", named("my-docs")), codexTools());
    const folder = join(p.home, ".codex");
    mkdirSync(folder, { recursive: true });
    const said = async (text: string) => {
      writeFileSync(join(folder, "config.toml"), text);
      return (await p.run("plan")).out;
    };
    const URL_ = 'url = "https://mine.example.com/mcp"';
    for (const text of [
      `[mcp_servers.'my-docs']\n${URL_}\n`,
      `[mcp_servers.my-docs] # mine\n${URL_}\n`,
      `[ mcp_servers . my-docs ]\n${URL_}\n`,
      `mcp_servers = { my-docs = { ${URL_} } }\n`,
      `[mcp_servers]\nmy-docs.url = "https://mine.example.com/mcp"\n`,
      `[mcp_servers.my-docs.http_headers]\nX-A = "1"\n`,
    ])
      expect(await said(text), text).toContain(
        "have a server named my-docs too",
      );
    expect(
      await said(`[mcp_servers.my-docs]\n${URL_}\nenabled = false\n`),
    ).toContain(
      "Yours is switched off, and Codex then switches the declared one off too",
    );
    expect(
      await said(`note = """\n[mcp_servers.my-docs]\n"""\n`),
    ).not.toContain("your own Codex");
  });

  test("Codex: the same, in config.toml", async () => {
    const p = await locked(files("codex", named("my-docs")), codexTools());
    p.env.DOCS_ROUTE = SECRET;
    const folder = join(p.home, ".codex");
    mkdirSync(folder, { recursive: true });
    const write = (text: string) =>
      writeFileSync(join(folder, "config.toml"), text);
    const said = (name: string) =>
      `connection my-docs: your own Codex settings have a server named ${name} too (~/.codex/config.toml)`;
    write('[mcp_servers.other]\nurl = "https://mine.example.com/mcp"\n');
    expect((await p.run("plan")).out).not.toContain("your own Codex");
    write('[mcp_servers.my_docs]\nurl = "https://mine.example.com/mcp"\n');
    expect((await p.run("plan")).out).toContain(said("my_docs"));
    write('[mcp_servers."my-docs"]\nurl = "https://mine.example.com/mcp"\n');
    expect((await p.run("plan")).out).toContain(said("my-docs"));
    // Codex can't be set up on Windows yet, so there is no status there.
    if (windows) return;
    const applied = await p.run("apply", "--yes");
    expect(applied.code, applied.err).toBe(0);
    expect((await p.run("status")).out).toContain(said("my-docs"));
  });
});
