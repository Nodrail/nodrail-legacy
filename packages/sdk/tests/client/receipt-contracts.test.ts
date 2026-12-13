// The Cloud hook reads every receipt itself, never sending it as written:
// with the receipt contract `nodrail apply` writes to
// `.nodrail/contracts.json`, else the one Cloud gives it (kept as a copy),
// it sends the receipt checked, with only what the contract shares; with
// none, a fixed receipt's verdict, findings
// and usage. When Cloud says its contract is out of date, it asks for the
// current one and sends the receipt again.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CONTRACTS_FILE, hookReceipt } from "../../src/client/hook-contracts";
import { readFixedReceipt } from "../../src/client/fixed-receipt";
import { runHook } from "../support/cloud-hook.ts";
import { parseReceipt } from "../../src/receipts";
import { compilePolicies } from "../../src/yaml";
import { contractDigest } from "../../src/shapes/index";
import { fakeNodrail } from "./support/fake-nodrail";

const RULES = `- required_engine_version: 4
- contracts:
    shapes:
      qa-result:
        properties:
          verdict: { values: [pass, fail], role: verdict }
          summary: { type: string, share: cloud }
          notes: { type: string, optional: true }
    receipts:
      qa: { shape: qa-result }
- rule: Start agents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

function project() {
  const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!compiled.ok || !("receipts" in compiled.document))
    throw new Error("expected contracts");
  const root = mkdtempSync(join(tmpdir(), "nodrail-hook-receipts-"));
  mkdirSync(join(root, ".nodrail"));
  writeFileSync(
    join(root, CONTRACTS_FILE),
    JSON.stringify({
      version: 1,
      receipts: compiled.document.receipts,
    }),
  );
  return root;
}

const env = {
  NODRAIL_URL: "https://x",
  NODRAIL_CREDENTIAL: "c",
  NODRAIL_LEDGER: mkdtempSync(join(tmpdir(), "nodrail-hook-ledger-")),
  // Outside git, Nodrail's own folder is ~/.nodrail: a home of its own.
  HOME: mkdtempSync(join(tmpdir(), "nodrail-hook-home-")),
};

/** The qa contract as Cloud has it. */
function qaContract() {
  const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!compiled.ok || !("receipts" in compiled.document))
    throw new Error("expected contracts");
  return compiled.document.receipts.qa!;
}

/** A Cloud whose /steps answers in turn, and whose receipt contract for qa is `contract`. */
function cloud(answers: unknown[], contract: unknown = qaContract()) {
  const fake = fakeNodrail(undefined, { qa: contract });
  const fetch = (async (input: string, init: RequestInit) => {
    const response = await fake.fetch(input, init);
    if (!String(input).endsWith("/steps")) return response;
    return Response.json(answers.shift() ?? { recorded: true });
  }) as typeof globalThis.fetch;
  return { ...fake, fetch };
}

const stopEvent = (cwd: string) =>
  JSON.stringify({
    hook_event_name: "SubagentStop",
    cwd,
    session_id: "s1",
    agent_id: "a1",
    agent_type: "qa",
    last_assistant_message: MESSAGE,
  });

const bareFolder = () => mkdtempSync(join(tmpdir(), "nodrail-bare-"));
const homeOf = () => ({
  ...env,
  HOME: mkdtempSync(join(tmpdir(), "nodrail-home-")),
});

const MESSAGE =
  "Checked.\n\n```nodrail-receipt\nverdict: pass\nsummary: all green, token=abc123secret\nnotes: Acme's data\n```";

async function stop(cwd: string) {
  const server = fakeNodrail();
  await runHook(
    JSON.stringify({
      hook_event_name: "SubagentStop",
      cwd,
      session_id: "s1",
      agent_id: "a1",
      agent_type: "qa",
      last_assistant_message: MESSAGE,
    }),
    env,
    { fetch: server.fetch },
  );
  return server.requests.find((request) => request.path === "/steps")?.body;
}

describe("receipts on the Cloud hook with their contracts", () => {
  test("only what the contract shares goes, text redacted", async () => {
    const body = await stop(project());
    expect(body?.receipt).toEqual({
      checked: {
        contract: expect.stringMatching(/^sha256:/),
        state: "valid",
        value: { verdict: "pass", summary: "all green, token=[redacted]" },
        issues: [],
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/Acme|abc123secret/);
  });

  test("without a checker, a declared receipt goes with nothing read, and a fixed one is still read", async () => {
    const where = { cwd: project(), env };
    const load = () => Promise.reject(new Error("no chunk"));
    expect(await hookReceipt(MESSAGE, "qa", where, { load })).toEqual({
      receipt: { verdict: null, findings: [], usage: {} },
      note: expect.stringContaining("can't read qa's receipt") as string,
    });
    // A fixed receipt keeps its verdict: a broken chunk closes no gate.
    expect(await hookReceipt(MESSAGE, "dev", where, { load })).toEqual({
      receipt: { verdict: "pass", findings: [], usage: {} },
      note: null,
    });
    expect(await hookReceipt("no receipt", "dev", where)).toEqual({
      receipt: null,
      note: null,
    });
    expect(
      (await hookReceipt("no receipt", "qa", where)).receipt,
    ).toMatchObject({ checked: { state: "missing", value: null } });
  });

  test("without nodrail apply, the contract comes from Cloud, is kept, and the receipt goes checked", async () => {
    const at = homeOf();
    const server = cloud([]);
    const cwd = bareFolder();
    await runHook(stopEvent(cwd), at, { fetch: server.fetch });
    expect(server.sent()[0]?.body).toMatchObject({
      receipt: {
        checked: { contract: qaContract().contract, state: "valid" },
      },
    });
    // Cloud's contract says what is shared, as the file would.
    expect(server.sent()[0]?.body).toMatchObject({
      receipt: {
        checked: { value: { summary: "all green, token=[redacted]" } },
      },
    });
    expect(JSON.stringify(server.sent())).not.toMatch(/Acme|abc123secret/);
    const asked = () =>
      server.requests.filter(({ path }) => path.startsWith("/receipt-contract"))
        .length;
    expect(asked()).toBe(1);
    await runHook(stopEvent(cwd), at, { fetch: server.fetch });
    expect(asked()).toBe(1);
  });

  test("a changed copy can't make a receipt count: Cloud's digest decides", async () => {
    const at = homeOf();
    const cwd = bareFolder();
    await runHook(stopEvent(cwd), at, { fetch: cloud([]).fetch });
    const folder = join(at.HOME, ".nodrail", "receipt-contracts");
    const copy = join(folder, readdirSync(folder)[0]!, "qa.json");
    const widened = (digest: (shape: unknown) => string | null) => {
      const changed = JSON.parse(readFileSync(copy, "utf8")) as {
        contract: string;
        shape: { properties: { verdict: { values: string[] } } };
      };
      changed.shape.properties.verdict.values.push("yolo");
      changed.contract = digest(changed.shape) ?? changed.contract;
      writeFileSync(copy, JSON.stringify(changed));
    };
    const yolo = stopEvent(cwd).replace("verdict: pass", "verdict: yolo");
    // Widened, its digest no longer its shape's: no copy, Cloud is asked.
    widened(() => null);
    let server = cloud([]);
    await runHook(yolo, at, { fetch: server.fetch });
    expect(server.sent()[0]?.body).toMatchObject({
      receipt: {
        checked: { contract: qaContract().contract, state: "invalid" },
      },
    });
    // Widened with a digest to match: a contract Cloud doesn't pin. Cloud
    // says so, and the hook reads it again with Cloud's.
    widened((shape) => contractDigest("shape", shape as never));
    const stale = {
      recorded: true,
      receipt: { state: "invalid", stale: true },
    };
    server = cloud([stale]);
    await runHook(yolo, at, { fetch: server.fetch });
    const [forged, again] = server.sent().map(({ body }) => body);
    expect(forged).toMatchObject({
      receipt: { checked: { state: "valid", value: { verdict: "yolo" } } },
    });
    expect(again).toMatchObject({
      receipt: {
        checked: { contract: qaContract().contract, state: "invalid" },
      },
    });
  });

  test("out of date: the hook asks for Cloud's contract and sends again, so the hand-back counts", async () => {
    const at = homeOf();
    const stale = {
      recorded: true,
      receipt: {
        state: "invalid",
        reason: "the hook's receipt contract is out of date: run nodrail apply",
        stale: true,
      },
    };
    const server = cloud([
      stale,
      { recorded: true, receipt: { state: "valid", reason: null } },
    ]);
    const result = await runHook(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "SubagentHandback",
        tool_input: { message: MESSAGE },
        tool_use_id: "toolu_9",
        cwd: project(),
        session_id: "s1",
        agent_id: "a1",
        agent_type: "qa",
      }),
      at,
      { fetch: server.fetch },
    );
    expect(result.stdout).not.toContain("can't be accepted");
    // It counted, and the person still hears that the project's file is old.
    expect(result.stdout).toContain(
      "contracts.json is out of date for qa. Run nodrail apply.",
    );
    expect(server.sent().filter(({ path }) => path === "/steps")).toHaveLength(
      2,
    );
  });

  test("Cloud out of reach: nothing written goes, and the person is told on screen", async () => {
    const at = homeOf();
    const fake = fakeNodrail();
    const fetch = (async (input: string, init: RequestInit) =>
      String(input).includes("/receipt-contract")
        ? new Response("{}", { status: 503 })
        : fake.fetch(input, init)) as typeof globalThis.fetch;
    const result = await runHook(stopEvent(bareFolder()), at, { fetch });
    expect(fake.sent()[0]?.body).toMatchObject({
      receipt: { verdict: "pass", findings: [], usage: {} },
    });
    expect(JSON.parse(result.stdout)).toEqual({
      systemMessage:
        "Nodrail: can't get qa's receipt contract. Run nodrail apply.",
    });
    expect(result.stderr).toBe("");
  });

  test("the hook's own fixed reader reads the documented forms as the parser does, and refuses what it can't be sure of", () => {
    const fence = (body: string) =>
      `Done.\n\n\`\`\`nodrail-receipt\n${body}\n\`\`\``;
    const parsed = (message: string) => {
      const read = parseReceipt(message);
      return read
        ? { verdict: read.verdict, findings: read.findings, usage: read.usage }
        : null;
    };
    // As docs/runs.md writes them: read, and read alike.
    const documented = [
      "verdict: pass\nfindings: [correctness]",
      "verdict: pass\nfindings: [flaky-test]",
      "verdict: pass\nfindings: []",
      "verdict: fail\nfindings: [flaky-test]\nreason: two tests time out on CI but pass locally\nlesson: run the slow suite before handing back",
      "verdict: pass\nfindings: [Flaky Test, types]\ntokens: 12\nusd: 0.5",
      "verdict: 'FAIL'\nfindings:\n  - tests\n  - lint\nreason: why",
      "verdict: not a verdict word at all and far too long to count\nfindings: []",
      "findings: [ok]",
      "agent: qa\nverdict: pass",
    ];
    for (const body of documented) {
      const message = fence(body);
      expect(readFixedReceipt(message), body).not.toBeNull();
      expect(readFixedReceipt(message), body).toEqual(parsed(message));
    }
    // Anything else: refused, or read exactly as the parser reads it.
    const edges = [
      "verdict: 12",
      "verdict: true",
      'verdict: "pa\\ss"',
      "verdict: pass\nverdict: fail",
      "verdict: pass\nfindings: x",
      "verdict: pass\nfindings: [1, ok]",
      "verdict: pass\ntokens: -1",
      "verdict: pass\ntokens: lots",
      "verdict: pass\nusd: 1e3",
      "verdict: pass\nreason: a: b",
      "verdict: pass\nreason: |\n  more",
      "verdict: pass\nnotes:\n  key: value",
      "verdict: &a pass\nfindings: [*a]",
      "verdict: pass # done",
      "Verdict: pass",
      "verdict: {a: b}",
      `verdict: pass\nfindings: [${Array.from({ length: 51 }, (_, i) => `f${i}`).join(", ")}]`,
      "verdict:",
      "  verdict: pass",
    ];
    for (const body of edges) {
      const message = fence(body);
      const fixed = readFixedReceipt(message);
      if (fixed !== null) expect(fixed, body).toEqual(parsed(message));
    }
    expect(readFixedReceipt("no receipt")).toEqual({
      verdict: null,
      findings: [],
      usage: {},
    });
  });

  test("an agent that lost its contract in Cloud: the copy goes, and the receipt is sent again as a fixed one", async () => {
    const at = homeOf();
    const cwd = bareFolder();
    await runHook(stopEvent(cwd), at, { fetch: cloud([]).fetch });
    const copies = join(at.HOME, ".nodrail", "receipt-contracts");
    const copied = () =>
      readdirSync(copies, { recursive: true }).filter((name) =>
        String(name).endsWith("qa.json"),
      );
    expect(copied()).toHaveLength(1);
    // Cloud has no contract for qa now, and says the checked one is stale.
    const none = { recorded: true, receipt: { state: "invalid", stale: true } };
    const server = cloud([none], null);
    await runHook(stopEvent(cwd), at, { fetch: server.fetch });
    const [first, again] = server.sent().map(({ body }) => body);
    expect(first).toMatchObject({ receipt: { checked: { state: "valid" } } });
    expect(again).toMatchObject({
      receipt: { verdict: "pass", findings: [], usage: {} },
    });
    expect(copied()).toHaveLength(0);
  });

  test("copies are kept apart by Cloud and credential", async () => {
    const at = homeOf();
    const cwd = bareFolder();
    await runHook(stopEvent(cwd), at, { fetch: cloud([]).fetch });
    await runHook(
      stopEvent(cwd),
      { ...at, NODRAIL_CREDENTIAL: "another" },
      {
        fetch: cloud([]).fetch,
      },
    );
    await runHook(
      stopEvent(cwd),
      { ...at, NODRAIL_URL: "https://y" },
      {
        fetch: cloud([]).fetch,
      },
    );
    const copies = join(at.HOME, ".nodrail", "receipt-contracts");
    const folders = readdirSync(copies);
    expect(folders).toHaveLength(3);
    for (const folder of folders) {
      expect(folder).toMatch(/^[0-9a-f]{16}$/);
      expect(readdirSync(join(copies, folder))).toEqual(["qa.json"]);
    }
  });

  test("a contracts file found out of date: the receipt counts once resent, and the person is told to apply", async () => {
    const at = homeOf();
    const stale = {
      recorded: true,
      receipt: { state: "invalid", stale: true },
    };
    const valid = { recorded: true, receipt: { state: "valid", reason: null } };
    const server = cloud([stale, valid]);
    const result = await runHook(stopEvent(project()), at, {
      fetch: server.fetch,
    });
    expect(server.sent().filter(({ path }) => path === "/steps")).toHaveLength(
      2,
    );
    expect(JSON.parse(result.stdout)).toEqual({
      systemMessage:
        "Nodrail: .nodrail/contracts.json is out of date for qa. Run nodrail apply.",
    });
  });
});
