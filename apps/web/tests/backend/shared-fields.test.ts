// Cloud keeps a step's verdict, findings, usage and state, and of its
// receipt's value only what the contract shares (`share`), text redacted
// and capped, however the receipt arrives: as the block written (a hook
// without the contract) or as the hook's checked reading (Cloud checks it
// again and drops whatever it shouldn't have). Gates read what is kept.
// GET /runs/steps reads it, the ScrubReceiptText migration takes the rest
// out of rows kept before, and GET /runtime/capabilities says what a hook
// may send.
import { NextRequest } from "next/server";
import { describe, expect, test } from "vitest";
import { SHARED_TEXT } from "@nodrail/sdk/shapes";
import { compilePolicies } from "@nodrail/sdk/yaml";
import { DataSource, type QueryRunner } from "typeorm";
import { ScrubReceiptText9999997200000 } from "@/server/db/migrations/9999997200000-ScrubReceiptText";
import {
  cutoverOf,
  scrubbedValue,
  scrubReceiptText,
} from "@/server/db/receipt-scrub";
import { backendTestDatabase, testDatabaseUrl } from "../support/local-stack";
import { GET as stepsRoute } from "@/app/api/v1/runs/steps/route";
import { GET as receiptContractRoute } from "@/app/api/v1/runtime/receipt-contract/route";
import { GET as capabilitiesRoute } from "@/app/api/v1/runtime/capabilities/route";
import { dispatch, ENV, publish, step } from "./runs-world";
import {
  admin,
  readerToken,
  useDatabase,
  workspaceWithToken,
  type TestWorkspace,
} from "./world";

useDatabase();

const RULES = `- required_engine_version: 4

- contracts:
    shapes:
      reviewer-result:
        properties:
          verdict: { values: [ship, fix-first], role: verdict }
          summary: { type: string, share: cloud, report: true }
          private: { type: string, optional: true, report: true }
          area: { values: [api, ui], optional: true, report: true }
    receipts:
      reviewer: { shape: reviewer-result }

- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow

- gate: Reviewed before the pull request
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: exact, value: github }
  requires:
    - agent: reviewer
      verdict: [ship]
`;

async function rig() {
  const { w, token } = await workspaceWithToken();
  await publish(w, RULES);
  // The receipt contract's digest, as the hook that compiled the rules has it.
  const compiled = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!compiled.ok || !("receipts" in compiled.document))
    throw new Error("the test's rules don't compile");
  return { w, token, contract: compiled.document.receipts.reviewer!.contract };
}

let steps = 0;

async function finished(
  token: string,
  key: string,
  receipt: object | undefined,
  agent = "reviewer",
) {
  steps += 1;
  const id = `${agent}-${steps}`;
  await step(token, { run: { key }, step: { id, agent }, event: "started" });
  return step(token, {
    run: { key },
    step: { id, agent },
    event: "finished",
    ...(receipt ? { receipt } : {}),
  });
}

/** Everything Cloud holds about the workspace's receipts, as text. */
async function kept(w: TestWorkspace) {
  const rows = await admin.query(
    `SELECT receipt::text AS receipt FROM nodrail.run_steps WHERE workspace_id = $1
     UNION ALL
     SELECT payload::text FROM nodrail.contract_events WHERE workspace_id = $1`,
    [w.id],
  );
  return JSON.stringify(rows);
}

const block = (body: string) =>
  `Done.\n\n\`\`\`nodrail-receipt\n${body}\n\`\`\``;

const LONG = `Fixed it. Bearer abcdefghijklmnopqrstuvwx ${"x".repeat(900)}`;

describe("a block as written", () => {
  test("from an older hook: Cloud judges it, and keeps only what the contract shares", async () => {
    const { w, token } = await rig();
    const answer = await finished(token, "feat/text", {
      text: block(
        "verdict: ship\nsummary: the shared summary\nprivate: Acme's outage\narea: api",
      ),
    });
    expect(answer).toMatchObject({ receipt: { state: "valid" } });
    expect((await dispatch(token, "github", { key: "feat/text" })).code).toBe(
      "READY",
    );
    const text = await kept(w);
    expect(text).not.toContain("Acme");
    expect(text).toContain("the shared summary");
    expect(text).toContain("api");
  });
});

/** Rules whose gate reads receipt text with `where`. */
const WHERE_RULES = (where: string) =>
  RULES.replace(
    "      verdict: [ship]\n",
    `      verdict: [ship]\n      where: { ${where} }\n`,
  );

describe("a gate's where on receipt text in Cloud", () => {
  test("is met on shared text, from a checked receipt or an older hook's block", async () => {
    const { w, token, contract } = await rig();
    await publish(w, WHERE_RULES("summary: done"));
    await finished(token, "feat/raw", {
      text: block("verdict: ship\nsummary: done"),
    });
    expect((await dispatch(token, "github", { key: "feat/raw" })).code).toBe(
      "READY",
    );
    await finished(token, "feat/checked", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "done" },
        issues: [],
      },
    });
    expect(
      (await dispatch(token, "github", { key: "feat/checked" })).code,
    ).toBe("READY");
  });

  test("is never met on a local value: Cloud doesn't have it", async () => {
    const { w, token } = await rig();
    await publish(w, WHERE_RULES("private: done"));
    await finished(token, "feat/private", {
      text: block("verdict: ship\nsummary: x\nprivate: done"),
    });
    expect(
      await dispatch(token, "github", { key: "feat/private" }),
    ).toMatchObject({ code: "DENIED", reason: "gate" });
  });
});

describe("why a receipt was refused", () => {
  test("is kept from paths and codes only, and answered by declared path", async () => {
    const { w, token } = await rig();
    const answer = await finished(token, "feat/why", {
      text: block(
        "agent: reviewer\nverdict: ship\nsummary: 5\nacme_merger_plan: secret",
      ),
    });
    expect(answer).toMatchObject({
      receipt: {
        state: "invalid",
        reason: expect.stringContaining("summary: type") as string,
      },
    });
    expect(JSON.stringify(answer)).not.toContain("acme_merger_plan");
    const other = await finished(token, "feat/who", {
      text: block("agent: someone-else-entirely\nverdict: ship\nsummary: x"),
    });
    expect(JSON.stringify(other)).not.toContain("someone-else");
    const stored = await admin.query(
      `SELECT receipt->'contract'->>'reason' AS reason,
              receipt->'contract'->'issues' AS issues
       FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    );
    const text = JSON.stringify(stored);
    expect(text).not.toMatch(/acme_merger_plan|someone-else|expected/);
    expect(text).toContain("summary: type");
    expect(text).toContain(": identity");
  });
});

describe("a checked receipt", () => {
  test("keeps only shared text, capped and redacted, even when the hook sends more", async () => {
    const { w, token, contract } = await rig();
    const answer = await finished(token, "feat/checked", {
      checked: {
        contract,
        state: "valid",
        value: {
          verdict: "ship",
          summary: LONG,
          private: "Acme's outage",
          area: "api",
        },
        issues: [],
      },
    });
    expect(answer).toMatchObject({ receipt: { state: "valid" } });
    expect(
      (await dispatch(token, "github", { key: "feat/checked" })).code,
    ).toBe("READY");
    const [row] = (await admin.query(
      `SELECT verdict, receipt FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    )) as { verdict: string; receipt: { contract: { value: object } } }[];
    expect(row?.verdict).toBe("ship");
    const value = row!.receipt.contract.value as Record<string, string>;
    expect(Object.keys(value).sort()).toEqual(["area", "summary", "verdict"]);
    expect(Array.from(value.summary!)).toHaveLength(500);
    expect(value.summary).toContain("Bearer [redacted]");
    const text = await kept(w);
    expect(text).not.toContain("Acme");
    expect(text).not.toContain("abcdefghijklmnop");
  });

  test("is valid with its required text kept home, and checked again for the rest", async () => {
    const { token, contract } = await rig();
    const sent = (value: object) =>
      finished(token, "feat/home", {
        checked: { contract, state: "valid", value, issues: [] },
      });
    expect(await sent({ verdict: "ship" })).toMatchObject({
      receipt: { state: "valid" },
    });
    // A hook whose copy of the contract was changed still sends Cloud's
    // digest: Cloud reads the value with its own contract, and the gate stays shut.
    expect(await sent({ verdict: "yolo" })).toMatchObject({
      receipt: { state: "invalid" },
    });

    await expect(
      finished(token, "feat/bad", {
        checked: {
          contract,
          state: "invalid",
          value: null,
          issues: [{ path: "the agent's words", code: "unknown" }],
        },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

/** The receipt shape a later revision reads: `summary` became optional. */
const LATER_RULES = RULES.replace(
  "summary: { type: string, share: cloud, report: true }",
  "summary: { type: string, share: cloud, report: true, optional: true }",
);

describe("a contract out of date where the hook runs", () => {
  test("an unknown revision is recorded as such, and the hook is told, not asked to resend", async () => {
    const { w, token } = await rig();
    const answer = await finished(token, "feat/unknown", {
      checked: {
        contract: `sha256:${"0".repeat(64)}`,
        state: "valid",
        value: { verdict: "ship" },
        issues: [],
      },
    });
    expect(answer).toEqual({
      recorded: true,
      receipt: {
        state: "invalid",
        reason: "the hook's receipt contract is out of date: run nodrail apply",
        stale: true,
      },
    });
    expect(
      await dispatch(token, "github", { key: "feat/unknown" }),
    ).toMatchObject({ code: "DENIED", reason: "gate" });
    const [row] = (await admin.query(
      `SELECT receipt->'contract'->'issues' AS issues FROM nodrail.run_steps
       WHERE workspace_id = $1`,
      [w.id],
    )) as { issues: unknown }[];
    expect(row?.issues).toEqual([{ path: "(value)", code: "contract" }]);
  });

  test("a fixed reading for an agent Cloud has a contract for is out of date too", async () => {
    const { token } = await rig();
    expect(
      await finished(token, "feat/fixed", {
        verdict: "ship",
        findings: [],
        usage: {},
      }),
    ).toMatchObject({ receipt: { state: "invalid", stale: true } });
  });

  test("an earlier revision Cloud still keeps reads the receipt with it; the gate wants the current one", async () => {
    const { w, token, contract: earlier } = await rig();
    await publish(w, LATER_RULES);
    const answer = await finished(token, "feat/earlier", {
      checked: {
        contract: earlier,
        state: "valid",
        value: { verdict: "ship", summary: "done" },
        issues: [],
      },
    });
    expect(answer).toMatchObject({
      receipt: { state: "valid", stale: true },
    });
    const [row] = (await admin.query(
      `SELECT verdict, receipt->'contract'->>'contract' AS contract
       FROM nodrail.run_steps WHERE workspace_id = $1`,
      [w.id],
    )) as { verdict: string | null; contract: string }[];
    expect(row?.contract).toBe(earlier);
    // Read with another revision, its verdict counts for nothing.
    expect(row?.verdict).toBeNull();
    expect(
      await dispatch(token, "github", { key: "feat/earlier" }),
    ).toMatchObject({ code: "DENIED", reason: "gate" });
    const [event] = (await admin.query(
      `SELECT validation, verdict, issues FROM nodrail.contract_events
       WHERE workspace_id = $1 AND surface = 'receipt'`,
      [w.id],
    )) as Record<string, unknown>[];
    expect(event).toMatchObject({
      validation: "invalid",
      verdict: null,
      issues: [{ path: null, code: "contract" }],
    });
  });

  test("a finish read out of date is replaced by the next one read with Cloud's contract", async () => {
    const { w, token, contract: earlier } = await rig();
    await publish(w, LATER_RULES);
    const later = compilePolicies([{ name: "rules.yaml", text: LATER_RULES }]);
    if (!later.ok || !("receipts" in later.document)) throw new Error("rules");
    const current = later.document.receipts.reviewer!.contract;
    const key = "feat/again";
    const ids = {
      run: { key },
      step: { id: "reviewer-again", agent: "reviewer" },
    };
    await step(token, { ...ids, event: "started" });
    const checked = (contract: string) =>
      step(token, {
        ...ids,
        event: "finished",
        receipt: {
          checked: {
            contract,
            state: "valid",
            value: { verdict: "ship", summary: "done" },
            issues: [],
          },
        },
      });
    expect(await checked(earlier)).toMatchObject({
      receipt: { state: "valid", stale: true },
    });
    expect(await checked(current)).toEqual({
      recorded: true,
      receipt: { state: "valid", reason: null },
    });
    expect((await dispatch(token, "github", { key })).code).toBe("READY");
  });
});

describe("GET /runtime/receipt-contract", () => {
  const ask = async (token: string, agent: string) => {
    const response = await receiptContractRoute(
      new NextRequest(
        `https://control.example.test/api/v1/runtime/receipt-contract?agent=${agent}`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
      { params: Promise.resolve({}) },
    );
    return {
      status: response.status,
      json: (await response.json()) as unknown,
    };
  };

  test("gives a hook the contract Cloud reads an agent's receipts with", async () => {
    const { token, contract } = await rig();
    const answer = await ask(token, "reviewer");
    expect(answer).toMatchObject({
      status: 200,
      json: { contract: { name: "reviewer", contract } },
    });
    // What a hook reads a receipt with, and nothing else of the policy.
    expect(
      Object.keys((answer.json as { contract: object }).contract).sort(),
    ).toEqual(["contract", "format", "header", "name", "shape"]);
    expect(await ask(token, "qa")).toEqual({
      status: 200,
      json: { contract: null },
    });
    expect((await ask(token, "Not An Agent")).status).toBe(422);
  });
});

describe("GET /runtime/capabilities", () => {
  test("tells a hook every request feature this server reads", async () => {
    const { token } = await rig();
    const response = await capabilitiesRoute(
      new NextRequest(
        "https://control.example.test/api/v1/runtime/capabilities",
        { headers: { authorization: `Bearer ${token}` } },
      ),
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      features: [
        "run.keys",
        "receipt.checked",
        "decision.recorded",
        "run.lifecycle",
        "notifications.webhook",
        "step.revision",
        "run.inputs",
        "action.count_only",
        "gate.query",
        "step.keys",
        "limit.calls",
        "evidence.keyed",
        "limit.retry_after",
        "run.unanswered",
      ],
    });
  });
});

describe("a checked receipt for an agent with no contract now", () => {
  test("is answered out of date, counts for nothing, and the fixed reading that follows replaces it", async () => {
    const { w, token, contract } = await rig();
    const key = "feat/dropped";
    const ids = { run: { key }, step: { id: "qa-dropped", agent: "qa" } };
    await step(token, { ...ids, event: "started" });
    const checked = await step(token, {
      ...ids,
      event: "finished",
      receipt: {
        checked: {
          contract,
          state: "valid",
          value: { verdict: "ship" },
          issues: [],
        },
      },
    });
    expect(checked).toEqual({
      recorded: true,
      receipt: {
        state: "invalid",
        reason:
          "this agent has no receipt contract now: the hook's is out of date",
        stale: true,
      },
    });
    const verdict = async () =>
      (
        (await admin.query(
          `SELECT verdict FROM nodrail.run_steps
           WHERE workspace_id = $1 AND step_key = 'qa-dropped'`,
          [w.id],
        )) as { verdict: string | null }[]
      )[0]?.verdict;
    expect(await verdict()).toBeNull();
    expect(
      await step(token, {
        ...ids,
        event: "finished",
        receipt: { verdict: "pass", findings: [], usage: {} },
      }),
    ).toEqual({ recorded: true });
    expect(await verdict()).toBe("pass");
  });
});

describe("a verdict and usage the contract keeps local", () => {
  const LOCAL_RULES = RULES.replace(
    "verdict: { values: [ship, fix-first], role: verdict }",
    "verdict: { values: [ship, fix-first], role: verdict, share: local }\n          usage: { role: usage, share: local, optional: true, properties: { tokens: { type: integer, min: 0 } } }",
  );

  test("count for nothing in Cloud, as written or checked, and the gate stays shut", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, LOCAL_RULES);
    const compiled = compilePolicies([
      { name: "rules.yaml", text: LOCAL_RULES },
    ]);
    if (!compiled.ok || !("receipts" in compiled.document))
      throw new Error("the test's rules don't compile");
    const contract = compiled.document.receipts.reviewer!.contract;
    const value = {
      verdict: "ship",
      summary: "done",
      usage: { tokens: 900 },
    };
    // A hook sends neither; one that does is read as if it hadn't.
    for (const receipt of [
      {
        text: block("verdict: ship\nsummary: done\nusage: { tokens: 900 }"),
      },
      { checked: { contract, state: "valid", value, issues: [] } },
    ])
      expect(await finished(token, "feat/local", receipt)).toMatchObject({
        receipt: { state: "valid" },
      });
    const rows = (await admin.query(
      `SELECT verdict, receipt FROM nodrail.run_steps
       WHERE workspace_id = $1 AND finished_at IS NOT NULL`,
      [w.id],
    )) as {
      verdict: string | null;
      receipt: { usage: object; contract: { value: object } };
    }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.verdict).toBeNull();
      expect(row.receipt.usage).toEqual({});
      expect(row.receipt.contract.value).toEqual({ summary: "done" });
    }
    expect(
      (await dispatch(token, "github", { key: "feat/local" })).code,
    ).not.toBe("READY");
  });
});

describe("a part of a role the contract keeps local", () => {
  const NESTED_RULES = RULES.replace(
    "verdict: { values: [ship, fix-first], role: verdict }",
    "verdict: { values: [ship, fix-first], role: verdict }\n          findings: { role: findings, properties: { blocker: { type: integer, min: 0 }, minor: { type: integer, min: 0, share: local } } }\n          usage: { role: usage, optional: true, properties: { tokens: { type: integer, min: 0, share: local }, usd: { type: number, min: 0 } } }",
  );

  test("is left out of what Cloud keeps and counts, as written or checked", async () => {
    const { w, token } = await workspaceWithToken();
    await publish(w, NESTED_RULES);
    const compiled = compilePolicies([
      { name: "rules.yaml", text: NESTED_RULES },
    ]);
    if (!compiled.ok || !("receipts" in compiled.document))
      throw new Error("the test's rules don't compile");
    const contract = compiled.document.receipts.reviewer!.contract;
    const value = {
      verdict: "ship",
      summary: "done",
      findings: { blocker: 1, minor: 5 },
      usage: { tokens: 42, usd: 0.5 },
    };
    for (const receipt of [
      {
        text: block(
          "verdict: ship\nsummary: done\nfindings: { blocker: 1, minor: 5 }\nusage: { tokens: 42, usd: 0.5 }",
        ),
      },
      { checked: { contract, state: "valid", value, issues: [] } },
    ])
      expect(await finished(token, "feat/nested", receipt)).toMatchObject({
        receipt: { state: "valid" },
      });
    const rows = (await admin.query(
      `SELECT verdict, receipt FROM nodrail.run_steps
       WHERE workspace_id = $1 AND finished_at IS NOT NULL`,
      [w.id],
    )) as {
      verdict: string | null;
      receipt: {
        usage: object;
        contract: { value: object; findings: number | null };
      };
    }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.verdict).toBe("ship");
      expect(row.receipt.usage).toEqual({ usd: 0.5 });
      expect(row.receipt.contract.findings).toBe(1);
      expect(row.receipt.contract.value).toEqual({
        verdict: "ship",
        summary: "done",
        findings: { blocker: 1 },
        usage: { usd: 0.5 },
      });
    }
    expect(await kept(w)).not.toContain("42");
  });
});

describe("a fixed receipt", () => {
  test("keeps its verdict and none of its other keys", async () => {
    const { w, token } = await rig();
    await finished(
      token,
      "feat/fixed",
      {
        text: block(
          "verdict: pass\nreason: Acme's outage\nlesson: never trust Acme",
        ),
      },
      "qa",
    );
    const text = await kept(w);
    expect(text).not.toContain("Acme");
  });
});

describe("GET /runs/steps", () => {
  type Listed = { run: string; at: string; record: Record<string, unknown> };
  async function read(reader: string, query: string) {
    const response = await stepsRoute(
      new NextRequest(
        `https://control.example.test/api/v1/runs/steps?environment=${ENV}${query}`,
        { headers: { authorization: `Bearer ${reader}` } },
      ),
      { params: Promise.resolve({}) },
    );
    return {
      status: response.status,
      json: (await response.json()) as {
        rows: { group: unknown; values: Record<string, unknown> }[];
        steps?: Listed[];
      },
    };
  }

  test("lists and counts what Cloud kept, newest first, by agent, field and window", async () => {
    const { w, token, contract } = await rig();
    await finished(token, "feat/a", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "looks right", area: "ui" },
        issues: [],
      },
    });
    await finished(token, "feat/a", { text: block("verdict: fail") }, "qa");
    await finished(token, "feat/b", undefined, "qa");
    const reader = await readerToken(w);
    const all = await read(reader, "&list=10");
    expect(all.status).toBe(200);
    expect(all.json.rows).toEqual([{ group: null, values: { count: 3 } }]);
    const steps = all.json.steps ?? [];
    expect(steps.map((item) => item.record.agent)).toEqual([
      "qa",
      "qa",
      "reviewer",
    ]);
    expect(steps[2]).toMatchObject({
      run: "feat/a",
      record: {
        verdict: "ship",
        state: "valid",
        contract: "reviewer",
        findings: null,
        value: { verdict: "ship", summary: "looks right", area: "ui" },
      },
    });
    expect(steps[1]?.record).toMatchObject({
      verdict: "fail",
      state: null,
      value: null,
      findings: [],
    });
    const groups = async (query: string) =>
      (await read(reader, query)).json.rows.map(
        (row) => `${String(row.group)} ${String(row.values.count)}`,
      );
    expect(await groups("&agent=reviewer&group_by=value.area")).toEqual([
      "ui 1",
    ]);
    expect(await groups("&group_by=verdict")).toEqual([
      "fail 1",
      "ship 1",
      "null 1",
    ]);
    // A where field repeats for each value; any other name only once.
    expect(
      await groups("&where.verdict=fail&where.verdict=ship&since=1h"),
    ).toEqual(["null 2"]);
    await admin.query(
      `UPDATE nodrail.run_steps SET finished_at = finished_at - interval '2 days'
       WHERE workspace_id = $1 AND agent = 'reviewer'`,
      [w.id],
    );
    expect(await groups("&since=1d&group_by=agent")).toEqual(["qa 2"]);
    expect((await read(reader, "&since=2y")).status).toBe(422);
    expect((await read(reader, "&since=91d")).status).toBe(422);
    expect((await read(reader, "&measures=avg(x)")).status).toBe(422);
    expect((await read(reader, "&group_by=key.Issue")).status).toBe(422);
    expect((await read(reader, "&mystery=1")).status).toBe(422);
    expect((await read(reader, "&since=1h&since=1d")).status).toBe(422);
    // One value is literal: no step's verdict is this text.
    expect(await groups("&where.verdict=fail,ship")).toEqual([]);
  });

  test("a value kept before unshared text was dropped is never read", async () => {
    const { w, token, contract } = await rig();
    await finished(token, "feat/old", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "now" },
        issues: [],
      },
    });
    // A row as Cloud kept it before: unclassified text, no marker.
    await admin.query(
      `UPDATE nodrail.run_steps
       SET receipt = jsonb_set(receipt - 'text', '{contract,value}',
                               '{"verdict":"ship","private":"Acme"}')
       WHERE workspace_id = $1`,
      [w.id],
    );
    const reader = await readerToken(w);
    const { json } = await read(reader, "&list=5&group_by=value.private");
    expect(json.steps?.[0]?.record).toMatchObject({
      verdict: "ship",
      value: null,
    });
    expect(json.rows).toEqual([{ group: null, values: { count: 1 } }]);
    expect(JSON.stringify(json)).not.toContain("Acme");
  });
});

describe("the ScrubReceiptText migration", () => {
  test("takes unshared text out of rows kept before, keeping the rest; twice changes nothing", async () => {
    const { w, token, contract } = await rig();
    await finished(token, "feat/old", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "kept", area: "ui" },
        issues: [],
      },
    });
    await finished(token, "feat/refused", {
      text: block("verdict: maybe\nsummary: x"),
    });
    // Rows as Cloud kept them before: unshared text and engine prose that
    // can quote the agent, no mark.
    await admin.query(
      `UPDATE nodrail.run_steps
       SET receipt = CASE WHEN receipt->'contract'->>'state' = 'valid'
         THEN jsonb_set(receipt - 'text', '{contract,value}',
           '{"verdict":"ship","summary":"kept","private":"Acme","area":"ui"}')
         ELSE jsonb_set(jsonb_set(receipt - 'text', '{contract,reason}',
           '"the receipt names agent acme-spy, but reviewer was dispatched"'),
           '{contract,issues}', '[{"path":"verdict","code":"made-up-code"}]')
         END
       WHERE workspace_id = $1`,
      [w.id],
    );
    await admin.query(
      `UPDATE nodrail.contract_events
       SET payload = '{"verdict":"ship","summary":"kept","private":"Acme","area":"ui"}'
       WHERE workspace_id = $1 AND surface = 'receipt'`,
      [w.id],
    );
    const migrate = () =>
      asOwner((runner) => new ScrubReceiptText9999997200000().up(runner));
    await migrate();
    const read = async () =>
      (await admin.query(
        `SELECT receipt->'contract'->'value' AS value, receipt->>'text' AS mark,
                receipt->'contract'->'reason' AS reason,
                receipt->'contract'->'issues' AS issues
         FROM nodrail.run_steps WHERE workspace_id = $1
         UNION ALL
         SELECT payload, NULL, NULL, NULL FROM nodrail.contract_events
         WHERE workspace_id = $1 AND surface = 'receipt' AND payload <> '{}'
         ORDER BY mark NULLS LAST, reason NULLS FIRST`,
        [w.id],
      )) as Record<string, unknown>[];
    const after = await read();
    expect(after).toEqual([
      {
        value: { verdict: "ship", summary: "kept", area: "ui" },
        mark: "shared-only",
        reason: null,
        issues: [],
      },
      {
        value: null,
        mark: "shared-only",
        reason: "the receipt doesn't follow its contract (verdict: other)",
        issues: [{ path: "verdict", code: "other" }],
      },
      // Both steps' events, given the same text above.
      ...Array.from({ length: 2 }, () => ({
        value: { verdict: "ship", summary: "kept", area: "ui" },
        mark: null,
        reason: null,
        issues: null,
      })),
    ]);
    expect(JSON.stringify(after)).not.toMatch(/Acme|acme-spy/);
    await migrate();
    expect(await read()).toEqual(after);
    const [index] = (await admin.query(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'run_steps_by_finish'`,
    )) as { indexdef: string }[];
    expect(index?.indexdef).toContain("(workspace_id, finished_at)");
  });

  test("without the contract it was read with, nothing is declared, so nothing stays", () => {
    expect(
      ScrubReceiptText9999997200000.scrubbed(
        { verdict: "ship", note: "x", n: 3, nested: { a: "y", b: true } },
        null,
      ),
    ).toEqual({});
  });

  test("with it, what each field shares stays, whatever its type", () => {
    expect(
      ScrubReceiptText9999997200000.scrubbed(
        { verdict: "ship", note: "x", why: "y", n: 3, cost: 4 },
        {
          properties: {
            verdict: { type: "enum" },
            note: { type: "string" },
            why: { type: "string", share: "cloud" },
            n: { type: "integer" },
            cost: { type: "number", share: "local" },
          },
        },
      ),
    ).toEqual({ verdict: "ship", why: "y", n: 3 });
  });

  test("shared text kept whole before is redacted and capped, as the hook sends it", () => {
    const schema = {
      properties: {
        why: { type: "string", share: "cloud" },
        notes: { type: "list", share: "cloud", of: { type: "string" } },
      },
    };
    const token = `ghp_${"a".repeat(36)}`;
    const value = {
      why: `Pushed with ${token}. ${"word ".repeat(200)}`,
      notes: ["Authorization: Bearer abc.def", "The basic idea holds."],
    };
    const kept = ScrubReceiptText9999997200000.scrubbed(value, schema) as {
      why: string;
      notes: string[];
    };
    expect(kept.notes).toEqual([
      "Authorization: [redacted]",
      "The basic idea holds.",
    ]);
    expect(kept.why.startsWith("Pushed with [redacted]. word")).toBe(true);
    expect(Array.from(kept.why)).toHaveLength(SHARED_TEXT.field);
    expect(kept.why.endsWith("…")).toBe(true);
    // Scrubbed again, it changes nothing.
    expect(ScrubReceiptText9999997200000.scrubbed(kept, schema)).toEqual(kept);
  });

  test("a step the new server writes while it runs is never scrubbed again", async () => {
    const { w, token, contract } = await rig();
    await finished(token, "feat/new", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "shared" },
        issues: [],
      },
    });
    await asOwner((runner) => scrubReceiptText(runner, new Date()));
    expect(await kept(w)).toContain("shared");
  });
});

describe("a step an earlier scrub marked shared-only", () => {
  test("has its shared text redacted and capped, nothing else; twice changes nothing", async () => {
    const { w, token, contract } = await rig();
    await finished(token, "feat/marked", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "kept", area: "ui" },
        issues: [],
      },
    });
    // As the earlier scrub left it: marked, its shared text whole.
    const secret = `ghp_${"a".repeat(36)}`;
    const summary = `Pushed with ${secret}. ${"word ".repeat(200)}`;
    await admin.query(
      `UPDATE nodrail.run_steps
       SET receipt = jsonb_set(receipt, '{contract,value}', $2::jsonb)
                     || '{"text":"shared-only"}'
       WHERE workspace_id = $1`,
      [w.id, JSON.stringify({ verdict: "ship", summary, area: "ui" })],
    );
    const scrub = () =>
      asOwner((runner) => scrubReceiptText(runner, new Date(0)));
    const read = async () =>
      (
        (await admin.query(
          `SELECT receipt->'contract'->'value' AS value, receipt->>'text' AS mark
           FROM nodrail.run_steps WHERE workspace_id = $1`,
          [w.id],
        )) as { value: { summary: string }; mark: string }[]
      )[0]!;
    expect((await scrub()).steps).toBe(1);
    const after = await read();
    expect(after).toMatchObject({
      mark: "shared-only",
      value: { verdict: "ship", area: "ui" },
    });
    expect(after.value.summary).not.toContain(secret);
    expect(after.value.summary.startsWith("Pushed with [redacted]. word")).toBe(
      true,
    );
    expect(Array.from(after.value.summary)).toHaveLength(SHARED_TEXT.field);
    expect(await scrub()).toEqual({ steps: 0, events: 0, withoutRevision: 0 });
    expect(await read()).toEqual(after);
  });

  test("without its contract, what it kept stays as it is", () => {
    const value = { verdict: "ship", note: "x" };
    expect(scrubbedValue(value, null, "text")).toEqual(value);
    expect(
      scrubbedValue(
        { why: `a ${"b".repeat(600)}`, note: "local", n: 3 },
        {
          properties: {
            why: { type: "string", share: "cloud" },
            note: { type: "string" },
          },
        },
        "text",
      ),
    ).toEqual({ why: expect.stringMatching(/…$/), note: "local", n: 3 });
  });
});

describe("the scrub after the cutover", () => {
  /** An event as an older server kept it, received at `at`. */
  async function oldEvent(w: TestWorkspace, at: string, digest?: string) {
    await admin.query(
      `UPDATE nodrail.contract_events
       SET payload = '{"verdict":"ship","summary":"kept","private":"Acme","area":"ui"}',
           received_at = $2::timestamptz
           ${digest ? ", contract_digest = $3" : ""}
       WHERE workspace_id = $1 AND surface = 'receipt'`,
      digest ? [w.id, at, digest] : [w.id, at],
    );
  }
  const payloadOf = async (w: TestWorkspace) =>
    (
      (await admin.query(
        `SELECT payload FROM nodrail.contract_events
         WHERE workspace_id = $1 AND surface = 'receipt'`,
        [w.id],
      )) as { payload: object }[]
    )[0]?.payload;

  async function oneEvent() {
    const { w, token, contract } = await rig();
    await finished(token, "feat/one", {
      checked: {
        contract,
        state: "valid",
        value: { verdict: "ship", summary: "kept", area: "ui" },
        issues: [],
      },
    });
    return w;
  }

  test("leaves events from the cutover on alone, and a rerun changes nothing", async () => {
    const w = await oneEvent();
    const cutover = new Date("2020-01-01T10:00:00Z");
    await oldEvent(w, "2020-01-01T10:00:01Z");
    // The new server's: kept as it is.
    await asOwner((runner) => scrubReceiptText(runner, cutover));
    expect(await payloadOf(w)).toMatchObject({ private: "Acme" });
    await oldEvent(w, "2020-01-01T09:59:59Z");
    const first = await asOwner((runner) => scrubReceiptText(runner, cutover));
    expect(first.events).toBeGreaterThanOrEqual(1);
    expect(await payloadOf(w)).toEqual({
      verdict: "ship",
      summary: "kept",
      area: "ui",
    });
    const again = await asOwner((runner) => scrubReceiptText(runner, cutover));
    expect(again).toEqual({ steps: 0, events: 0, withoutRevision: 0 });
  });

  test("without its revision an event is read with its projection; with neither, nothing stays", async () => {
    const w = await oneEvent();
    const cutover = new Date("2020-01-01T10:00:00Z");
    await oldEvent(w, "2020-01-01T09:00:00Z", `sha256:${"1".repeat(64)}`);
    await asOwner((runner) => scrubReceiptText(runner, cutover));
    expect(await payloadOf(w)).toEqual({
      verdict: "ship",
      summary: "kept",
      area: "ui",
    });
    await oldEvent(w, "2020-01-01T09:00:00Z", `sha256:${"1".repeat(64)}`);
    await admin.query(
      `UPDATE nodrail.contract_events SET projection_digest = $2
       WHERE workspace_id = $1 AND surface = 'receipt'`,
      [w.id, `sha256:${"2".repeat(64)}`],
    );
    const counts = await asOwner((runner) => scrubReceiptText(runner, cutover));
    expect(counts.withoutRevision).toBeGreaterThanOrEqual(1);
    expect(await payloadOf(w)).toEqual({});
  });

  test("the script needs the cutover time", () => {
    expect(() => cutoverOf([])).toThrow("--before");
    expect(() => cutoverOf(["--before", "yesterday"])).toThrow("--before");
    expect(() => cutoverOf(["--before", "2026-12-02"])).toThrow("--before");
    expect(cutoverOf(["--before", "2026-12-02T10:00:00Z"]).toISOString()).toBe(
      "2026-12-02T10:00:00.000Z",
    );
  });
});

/** Runs `work` as the database's owner, as migrations and the script do. */
async function asOwner<T>(work: (runner: QueryRunner) => Promise<T>) {
  const owner = new DataSource({
    type: "postgres",
    url: testDatabaseUrl("nodrail_owner", backendTestDatabase().database),
  });
  await owner.initialize();
  const runner = owner.createQueryRunner();
  try {
    return await work(runner);
  } finally {
    await runner.release();
    await owner.destroy();
  }
}
