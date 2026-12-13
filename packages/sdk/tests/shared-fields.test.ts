// Every declared field says whether it leaves the machine: `share: local`
// or `cloud`, on the field, its object or its shape. Free text is local and
// any other value shared when nothing says otherwise. Shared text leaves
// redacted and capped; nothing classified or undeclared ever does. A
// fixed receipt reads its verdict, findings and usage, and nothing else.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { decisionSink, type Queued } from "../src/decision-report";
import {
  decisionDestination,
  decisionFolder,
} from "../src/decision-destination";
import { parseReceipt } from "../src/receipts";
import { finishedEvent } from "../src/run-steps";
import { characters } from "../src/shapes/limits";
import { runEventSpan } from "../src/reporting-spans";
import {
  SHARED_TEXT,
  checkedReceipt,
  cloudValue,
  compileContracts,
  projectShape,
  projectValue,
  readCheckedReceipt,
  readContractReceipt,
  sharedReading,
  type ReceiptContract,
} from "../src/shapes/index";
import { hasContracts } from "../src/policies";
import { compilePolicies } from "../src/yaml";
import { queued } from "./support/queue.ts";
import { sendDecisionQueue } from "../src/decision-sender";
import { CONTROL_PLANE_FEATURES } from "../src/protocol";
import { readStatus } from "../src/telemetry";

const SHAPE = {
  properties: {
    verdict: { values: ["ship", "fix-first"], role: "verdict" },
    findings: {
      role: "findings",
      properties: { blocker: { type: "integer", min: 0 } },
    },
    summary: { type: "string", max: 1000, share: "cloud" },
    notes: { type: "list", of: { type: "string" }, optional: true },
    lessons: {
      type: "list",
      of: { type: "string" },
      share: "cloud",
      optional: true,
    },
    private: { type: "string", optional: true },
    area: { values: ["api", "ui"], optional: true },
    checks: {
      optional: true,
      properties: {
        ran: { type: "integer", min: 0 },
        why: { type: "string", share: "cloud" },
        how: { type: "string", optional: true },
      },
    },
    token: {
      type: "string",
      optional: true,
      classification: "secret",
    },
  },
};

function reviewerContract(shape: object = SHAPE): ReceiptContract {
  const result = compilePolicies([
    {
      name: "rules.yaml",
      text: `- required_engine_version: 4
- contracts:
    shapes:
      reviewer-result: ${JSON.stringify(shape)}
    receipts:
      reviewer: { shape: reviewer-result }
- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`,
    },
  ]);
  if (!result.ok || !hasContracts(result.document))
    throw new Error(JSON.stringify(result));
  return result.document.receipts.reviewer!;
}

const issuesOf = (shape: object) =>
  compileContracts({ manifest: { shapes: { x: shape } } }).issues.map(
    ({ code, path }) => `${code} ${path.join(".")}`,
  );

describe("share in the grammar", () => {
  const compiled = (properties: object, share?: string) =>
    compileContracts({
      manifest: {
        shapes: { x: { ...(share ? { share } : {}), properties } },
      },
    }).contracts!.shapes.x!;

  test("a field's default is kept as silence, digest included: text local, the rest cloud", () => {
    const silent = compiled({
      summary: { type: "string" },
      n: { type: "integer" },
    });
    expect(
      compiled({
        summary: { type: "string", share: "local" },
        n: { type: "integer", share: "cloud" },
      }),
    ).toEqual(silent);
    expect(silent.shape.properties.summary).not.toHaveProperty("share");
    expect(silent.shape.properties.n).not.toHaveProperty("share");
    const shared = compiled({ summary: { type: "string", share: "cloud" } });
    expect(shared.shape.properties.summary).toMatchObject({ share: "cloud" });
    expect(shared.contract).not.toBe(silent.contract);
    const local = compiled({ area: { values: ["api"], share: "local" } });
    expect(local.shape.properties.area).toMatchObject({ share: "local" });
  });

  test("a shape's share is what each field that says none takes, inside objects too", () => {
    const fields = {
      summary: { type: "string" },
      area: { values: ["api"] },
      own: { type: "string", share: "local" },
      checks: { properties: { why: { type: "string" } } },
      secret: { type: "string", classification: "secret" },
    };
    expect(compiled(fields, "cloud").shape.properties).toMatchObject({
      summary: { share: "cloud" },
      checks: { properties: { why: { share: "cloud" } } },
    });
    expect(compiled(fields, "cloud").shape.properties.own).not.toHaveProperty(
      "share",
    );
    // A classified value takes no default: it never leaves anyway.
    expect(
      compiled(fields, "cloud").shape.properties.secret,
    ).not.toHaveProperty("share");
    expect(compiled(fields, "local").shape.properties).toMatchObject({
      area: { share: "local" },
      checks: { share: "local" },
    });
    // Said explicitly on each field, it compiles to the same digest.
    expect(
      compiled({
        summary: { type: "string", share: "cloud" },
        area: { values: ["api"] },
        own: { type: "string" },
        checks: { properties: { why: { type: "string", share: "cloud" } } },
        secret: { type: "string", classification: "secret" },
      }).contract,
    ).toBe(compiled(fields, "cloud").contract);
  });

  test("share: cloud never goes on a classified value or a list's item", () => {
    expect(
      issuesOf({
        properties: {
          a: { type: "string", classification: "pii", share: "cloud" },
        },
      }),
    ).toEqual(["share-classified nodrail.yaml.shapes.x.properties.a.share"]);
    expect(
      issuesOf({
        properties: {
          a: { type: "integer", classification: "pii", share: "cloud" },
        },
      }),
    ).toEqual(["share-classified nodrail.yaml.shapes.x.properties.a.share"]);
    expect(
      issuesOf({
        properties: {
          a: {
            classification: "secret",
            properties: { b: { type: "string", share: "cloud" } },
          },
        },
      }),
    ).toEqual(["share-classified nodrail.yaml.shapes.x.properties.a.b.share"]);
    expect(
      issuesOf({
        properties: {
          a: { type: "list", of: { type: "string", share: "cloud" } },
        },
      }),
    ).toEqual(["grammar nodrail.yaml.shapes.x.properties.a.of.share"]);
  });
});

const VALUE = {
  verdict: "ship",
  findings: { blocker: 0 },
  summary: "Fixed the retry loop. Bearer abcdefghijklmnop1234 was in the log",
  notes: ["only for me"],
  lessons: ["check the empty queue first"],
  private: "the customer is Acme",
  area: "api",
  checks: { ran: 3, why: "flaky", how: "by hand" },
  token: "hunter2",
};

describe("what may leave the machine", () => {
  test("team-defined dimensions keep their types and follow the receipt projection", () => {
    const { shape } = reviewerContract({
      properties: {
        outcome: { values: ["ready", "waiting"], role: "verdict" },
        issue: { type: "string", report: true, share: "cloud" },
        case: { type: "integer", report: true },
        queue_count: { type: "integer", report: false },
        customer_ref: { type: "string", classification: "pii" },
      },
    });
    const value = {
      outcome: "ready",
      issue: "B",
      case: 1234,
      queue_count: 9,
      customer_ref: "customer",
    };
    const projection = projectShape(shape);
    expect(projectValue(projection, cloudValue(shape, value))).toEqual({
      outcome: "ready",
      issue: "B",
      case: 1234,
    });
  });

  test("a value the contract keeps local stays, whatever its type", () => {
    const { shape } = reviewerContract({
      properties: {
        verdict: { values: ["ship"], role: "verdict" },
        area: { values: ["api", "ui"], share: "local" },
        cost: { type: "number", share: "local" },
        team: { properties: { size: { type: "integer" } }, share: "local" },
      },
    });
    expect(
      cloudValue(shape, {
        verdict: "ship",
        area: "api",
        cost: 4,
        team: { size: 3 },
      }),
    ).toEqual({ verdict: "ship" });
  });

  test("only what the contract shares leaves, text redacted, and nothing classified", () => {
    const { shape } = reviewerContract();
    const sent = cloudValue(shape, VALUE);
    expect(sent).toEqual({
      verdict: "ship",
      findings: { blocker: 0 },
      summary: "Fixed the retry loop. Bearer [redacted] was in the log",
      lessons: ["check the empty queue first"],
      area: "api",
      checks: { ran: 3, why: "flaky" },
    });
    expect(JSON.stringify(sent)).not.toMatch(
      /Acme|only for me|hunter2|by hand/,
    );
    // Undeclared keys are the agent's words too.
    expect(cloudValue(shape, { ...VALUE, extra: "x" })).not.toHaveProperty(
      "extra",
    );
  });

  test("a field is capped at 500 characters and a value at 2 KB of text, and doing it twice changes nothing", () => {
    const { shape } = reviewerContract();
    const long = {
      ...VALUE,
      summary: "é".repeat(900),
      lessons: Array.from({ length: 10 }, (_, i) => `${i}`.repeat(400)),
    };
    const sent = cloudValue(shape, long);
    const summary = sent.summary as string;
    expect(characters(summary)).toBe(SHARED_TEXT.field);
    expect(summary.endsWith("…")).toBe(true);
    // The budget ran out in the lessons: the later text didn't fit.
    expect(sent.checks).toEqual({ ran: 3 });
    const text = [summary, ...(sent.lessons as string[])];
    const bytes = new TextEncoder().encode(text.join("")).length;
    expect(bytes).toBeLessThanOrEqual(SHARED_TEXT.value);
    expect((sent.lessons as string[]).length).toBeLessThan(10);
    expect(cloudValue(shape, sent)).toEqual(sent);
  });
});

describe("a checked receipt, sent and read again", () => {
  test("a valid receipt keeps its verdict in Cloud though its required text stayed home", () => {
    const contract = reviewerContract({
      ...SHAPE,
      properties: { ...SHAPE.properties, summary: { type: "string" } },
    });
    const sent = checkedReceipt(
      { contract: contract.contract, state: "valid", value: VALUE, issues: [] },
      contract.shape,
    );
    expect(sent.value).not.toHaveProperty("summary");
    expect(readCheckedReceipt(sent, contract)).toMatchObject({
      state: "valid",
      verdict: "ship",
      findings: 0,
    });
  });

  test("Cloud checks again what it can: a verdict outside the contract, another revision or an extra key is invalid", () => {
    const contract = reviewerContract();
    const valid = checkedReceipt(
      { contract: contract.contract, state: "valid", value: VALUE, issues: [] },
      contract.shape,
    );
    expect(
      readCheckedReceipt(
        { ...valid, value: { ...valid.value, verdict: "yolo" } },
        contract,
      ),
    ).toMatchObject({ state: "invalid", issues: [{ path: "verdict" }] });
    expect(
      readCheckedReceipt(
        { ...valid, contract: `sha256:${"0".repeat(64)}` },
        contract,
      ),
    ).toMatchObject({ state: "invalid", issues: [{ code: "contract" }] });
    expect(
      readCheckedReceipt(
        { ...valid, value: { ...valid.value, chat: "hi" } },
        contract,
      ),
    ).toMatchObject({ state: "invalid", issues: [{ path: "chat" }] });
  });

  test("an invalid one keeps its issues by declared path only: an undeclared key is the agent's words", () => {
    const contract = reviewerContract();
    const sent = checkedReceipt(
      {
        contract: contract.contract,
        state: "invalid",
        value: null,
        issues: [
          { path: "summary", code: "too-long" },
          { path: "secret_plan_to_ship", code: "unknown" },
        ],
      },
      contract.shape,
    );
    expect(sent.issues).toEqual([
      { path: "summary", code: "too-long" },
      { path: "(value)", code: "unknown" },
    ]);
    expect(readCheckedReceipt(sent, contract)).toMatchObject({
      state: "invalid",
      issues: sent.issues,
    });
    expect(
      readCheckedReceipt({ ...sent, state: "missing", issues: [] }, contract),
    ).toMatchObject({ state: "missing", issues: [{ code: "not-final" }] });
  });
});

describe("a fixed receipt", () => {
  const MESSAGE =
    "Done.\n\n```nodrail-receipt\nverdict: pass\nfindings: [correctness]\nreason: the retry loop never ended\nlesson: check the empty case first\n```";

  test("reads its verdict, findings and usage, and any other key stays a local note", () => {
    expect(parseReceipt(MESSAGE)).toEqual({
      verdict: "pass",
      findings: ["correctness"],
      usage: {},
    });
    const result = compilePolicies([
      {
        name: "rules.yaml",
        text: "- rule: Edit\n  tool: files\n  operation: write\n  resource: { kind: path, match: any }\n  effect: allow\n",
      },
    ]);
    if (!result.ok) throw new Error("rules");
    const event = finishedEvent({
      document: result.document,
      step: { id: "s1", agent: "qa" },
      message: MESSAGE,
      via: "stop",
      at: "2026-12-01T10:00:00.000Z",
      cwd: tmpdir(),
    });
    expect(event).not.toHaveProperty("reason");
    expect(event).not.toHaveProperty("lesson");
    const span = JSON.stringify(
      runEventSpan({ run: "r", event, host: "claude-code", machine: "m" }),
    );
    expect(span).not.toContain("retry loop");
    expect(span).not.toContain("empty case");
  });
});

const CONTRACT_RULES = `- required_engine_version: 4
- contracts:
    shapes:
      reviewer-result:
        properties:
          verdict: { values: [ship, fix-first], role: verdict }
          summary: { type: string, share: cloud }
          private: { type: string, optional: true }
    receipts:
      reviewer: { shape: reviewer-result }
- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: agent, match: any }
  effect: allow
`;

function sinkFor(rules = CONTRACT_RULES) {
  const dir = mkdtempSync(join(tmpdir(), "nodrail-receipt-text-"));
  const file = join(dir, "connect.json");
  writeFileSync(
    file,
    JSON.stringify({
      url: "http://127.0.0.1:9",
      workspace: "acme",
      environment: "development",
      decide: "local",
      credential: { fromEnv: "NODRAIL_CREDENTIAL" },
    }),
  );
  const env = {
    NODRAIL_CREDENTIAL: "ndr_000000000000_secret",
    NODRAIL_URL: "http://127.0.0.1:9",
  };
  const folder = decisionFolder(
    dir,
    file,
    decisionDestination(file, env).binding,
  );
  mkdirSync(folder, { recursive: true });
  // Holding the sender's lock keeps the queue on disk for the test to read.
  writeFileSync(join(folder, "sending"), "1");
  const result = compilePolicies([{ name: "rules.yaml", text: rules }]);
  if (!result.ok) throw new Error(JSON.stringify(result));
  const sink = decisionSink({
    file,
    env,
    host: "claude-code",
    document: result.document,
    self: ["/nonexistent"],
    warn: () => undefined,
    home: dir,
  })!;
  const finish = (body: string, issue?: string) => {
    const event = finishedEvent({
      document: result.document,
      step: { id: "s1", agent: "reviewer" },
      message: `Done.\n\n\`\`\`nodrail-receipt\n${body}\n\`\`\``,
      via: "stop",
      at: new Date().toISOString(),
      cwd: dir,
    });
    sink.step(
      "run-1",
      event,
      { message: body, via: "stop", counts: {} },
      issue ? { issue } : null,
    );
    return event;
  };
  const entries = () => Promise.resolve(queued(folder) as Queued[]);
  return { finish, queued: entries, folder, file, env };
}

const RECEIPT =
  "verdict: ship\nsummary: fixed it with token=abc123secret\nprivate: Acme's outage";

describe("the connected hook's step report", () => {
  test("only what the contract shares goes, text redacted", async () => {
    const { finish, queued } = sinkFor();
    const event = finish(RECEIPT);
    expect(event.receipt?.value).toMatchObject({ private: "Acme's outage" });
    const [entry] = await queued();
    expect(entry).toMatchObject({
      type: "step",
      item: {
        receipt: {
          checked: {
            state: "valid",
            value: {
              verdict: "ship",
              summary: "fixed it with token=[redacted]",
            },
            issues: [],
          },
        },
      },
    });
    const text = JSON.stringify(await queued());
    expect(text).not.toMatch(/Acme|abc123secret|nodrail-receipt/);
  });

  test("text no database holds is sent as text one does", async () => {
    const { finish, queued } = sinkFor();
    finish("verdict: ship\nsummary: broken \ud83d here");
    const [entry] = await queued();
    expect(entry).toMatchObject({
      item: {
        receipt: {
          checked: {
            state: "valid",
            value: { verdict: "ship", summary: "broken \ufffd here" },
          },
        },
      },
    });
  });

  test("an invalid receipt sends its issues, never its words", async () => {
    const { finish, queued } = sinkFor();
    finish("verdict: ship\nprivate: Acme\nbudget_for_acme: 5");
    const [entry] = await queued();
    expect(entry).toMatchObject({
      item: { receipt: { checked: { state: "invalid", value: null } } },
    });
    expect(JSON.stringify(entry)).not.toMatch(/Acme|acme/);
  });
});

describe("what Cloud checks again, and what it lets go", () => {
  test("text of the wrong kind is never shared, and is invalid when checked", () => {
    const contract = reviewerContract();
    expect(
      cloudValue(contract.shape, {
        ...VALUE,
        summary: ["looks", "like", "a", "list"],
        lessons: ["ok", 5],
      }),
    ).not.toMatchObject({ summary: expect.anything() });
    expect(
      cloudValue(contract.shape, { ...VALUE, lessons: ["ok", 5] }),
    ).not.toHaveProperty("lessons");
    const valid = (value: Record<string, unknown>) =>
      readCheckedReceipt(
        { contract: contract.contract, state: "valid", value, issues: [] },
        contract,
      );
    expect(valid({ ...VALUE, summary: ["a"] })).toMatchObject({
      state: "invalid",
      issues: [{ path: "summary", code: "type" }],
    });
    expect(valid({ ...VALUE, lessons: "a" })).toMatchObject({
      state: "invalid",
      issues: [{ path: "lessons", code: "type" }],
    });
    expect(valid({ ...VALUE, checks: { ran: 1, why: 7 } })).toMatchObject({
      state: "invalid",
      issues: [{ path: "checks.why", code: "type" }],
    });
  });

  test("too long counts unless redaction could have made it so, within the cap", () => {
    const contract = reviewerContract({
      properties: {
        verdict: { values: ["ship"], role: "verdict" },
        note: { type: "string", max: 20, share: "cloud" },
        long: { type: "string", max: 600, share: "cloud", optional: true },
      },
    });
    const valid = (value: Record<string, unknown>) =>
      readCheckedReceipt(
        { contract: contract.contract, state: "valid", value, issues: [] },
        contract,
      ).state;
    // "Bearer xyz" became "Bearer [redacted]" and grew past max: fine.
    expect(valid({ verdict: "ship", note: "x".repeat(25) })).toBe("valid");
    // Nothing the hook does makes a string longer than the cap.
    expect(valid({ verdict: "ship", note: "x", long: "y".repeat(700) })).toBe(
      "invalid",
    );
  });

  test("an empty shared string costs nothing of the value's budget", () => {
    const { shape } = reviewerContract();
    const sent = cloudValue(shape, {
      ...VALUE,
      summary: "",
      lessons: ["", "still here"],
    });
    expect(sent).toMatchObject({
      summary: "",
      lessons: ["", "still here"],
      checks: { why: "flaky" },
    });
  });
});

describe("a control plane from before checked receipts", () => {
  /**
   * A server with no capabilities route, refusing checked receipts and
   * keys as origin/main's strict stepInput did; `current` reads both.
   */
  function server(current: boolean) {
    const seen: Record<string, unknown>[] = [];
    const send = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith("/capabilities"))
        return current
          ? Response.json({ features: CONTROL_PLANE_FEATURES })
          : new Response("not found", { status: 404 });
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      if (path.endsWith("/steps")) seen.push(body);
      const receipt = body.receipt as Record<string, unknown> | undefined;
      const run = body.run as Record<string, unknown> | undefined;
      if (!current && ((receipt && "checked" in receipt) || run?.keys))
        return Response.json(
          { error: { code: "INVALID_INPUT" } },
          { status: 422 },
        );
      return Response.json({ recorded: true });
    }) as unknown as typeof fetch;
    return { seen, send };
  }

  test("gets the step's reading and no keys, in one request, with no text", async () => {
    const at = sinkFor();
    at.finish(RECEIPT, "ENG-42");
    const older = server(false);
    await sendDecisionQueue(at.folder, at.file, at.env, older.send);
    expect(older.seen).toEqual([
      expect.objectContaining({
        run: { key: "run-1" },
        receipt: { verdict: "ship", findings: [], usage: {} },
      }),
    ]);
    expect(JSON.stringify(older.seen)).not.toMatch(/fixed it|Acme/);
    expect(readStatus(at.folder)).toMatchObject({ rejected: 0 });
  });

  test("a current one gets the checked form and the keys", async () => {
    const at = sinkFor();
    at.finish(RECEIPT, "ENG-42");
    const current = server(true);
    await sendDecisionQueue(at.folder, at.file, at.env, current.send);
    expect(current.seen).toEqual([
      expect.objectContaining({
        run: { key: "run-1", keys: { issue: "ENG-42" } },
        receipt: { checked: expect.objectContaining({ state: "valid" }) },
      }),
    ]);
  });
});

describe("roles a contract keeps local", () => {
  const LOCAL_ROLES = {
    properties: {
      verdict: {
        values: ["ship", "fix-first"],
        role: "verdict",
        share: "local",
      },
      findings: {
        role: "findings",
        share: "local",
        properties: { blocker: { type: "integer", min: 0 } },
      },
      usage: {
        role: "usage",
        share: "local",
        optional: true,
        properties: { tokens: { type: "integer", min: 0 } },
      },
      area: { values: ["api", "ui"] },
    },
  };
  const BLOCK =
    "```nodrail-receipt\nverdict: ship\nfindings: { blocker: 2 }\nusage: { tokens: 900 }\narea: api\n```";

  test("read on the machine, they count; read again by Cloud, they are absent", () => {
    const contract = reviewerContract(LOCAL_ROLES);
    const local = readContractReceipt(BLOCK, contract, "reviewer");
    expect(local).toMatchObject({
      state: "valid",
      verdict: "ship",
      findings: 2,
      usage: { tokens: 900 },
    });
    if (local.state !== "valid") throw new Error("valid");
    const sent = checkedReceipt(
      {
        contract: contract.contract,
        state: "valid",
        value: local.value,
        issues: [],
      },
      contract.shape,
    );
    expect(sent.value).toEqual({ area: "api" });
    const cloud = readCheckedReceipt(sent, contract);
    expect(cloud).toEqual({
      state: "valid",
      format: "fenced",
      value: { area: "api" },
      verdict: null,
      findings: null,
      usage: {},
    });
    // A block sent as written is read the same once Cloud keeps what it may.
    expect(sharedReading(local, contract.shape)).toEqual(cloud);
  });

  test("a control plane from before checked receipts gets no verdict, findings or usage", async () => {
    const at = sinkFor(
      CONTRACT_RULES.replace(
        /reviewer-result:\n(.|\n)*?    receipts:/,
        `reviewer-result: ${JSON.stringify(LOCAL_ROLES)}\n    receipts:`,
      ),
    );
    at.finish(
      "verdict: ship\nfindings: { blocker: 2 }\nusage: { tokens: 900 }\narea: api",
    );
    const [step] = (await at.queued()).filter((entry) => entry.type === "step");
    expect(step).toMatchObject({
      reading: { verdict: null, findings: [], usage: {} },
      item: { receipt: { checked: { value: { area: "api" } } } },
    });
  });

  test("a part of a role kept local stays too: on the step, its span and in Cloud", async () => {
    const NESTED = {
      properties: {
        verdict: { values: ["ship", "fix-first"], role: "verdict" },
        findings: {
          role: "findings",
          properties: {
            blocker: { type: "integer", min: 0 },
            minor: { type: "integer", min: 0, share: "local" },
          },
        },
        usage: {
          role: "usage",
          optional: true,
          properties: {
            tokens: { type: "integer", min: 0, share: "local" },
            usd: { type: "number", min: 0 },
          },
        },
      },
    };
    const body =
      "verdict: ship\nfindings: { blocker: 1, minor: 5 }\nusage: { tokens: 4242424242, usd: 0.5 }";
    const contract = reviewerContract(NESTED);
    const local = readContractReceipt(
      `\`\`\`nodrail-receipt\n${body}\n\`\`\``,
      contract,
      "reviewer",
    );
    expect(local).toMatchObject({ findings: 6, usage: { tokens: 4242424242 } });
    if (local.state !== "valid") throw new Error("valid");

    // Cloud: read again from what was sent, or from a block as written.
    const cloud = readCheckedReceipt(
      checkedReceipt(
        {
          contract: contract.contract,
          state: "valid",
          value: local.value,
          issues: [],
        },
        contract.shape,
      ),
      contract,
    );
    expect(cloud).toMatchObject({
      state: "valid",
      verdict: "ship",
      findings: 1,
      usage: { usd: 0.5 },
    });
    expect(cloud).not.toHaveProperty("usage.tokens");
    expect(sharedReading(local, contract.shape)).toEqual(cloud);

    // The step for a server from before checked receipts.
    const at = sinkFor(
      CONTRACT_RULES.replace(
        /reviewer-result:\n(.|\n)*?    receipts:/,
        `reviewer-result: ${JSON.stringify(NESTED)}\n    receipts:`,
      ),
    );
    const event = at.finish(body);
    const [step] = (await at.queued()).filter((entry) => entry.type === "step");
    expect(step).toMatchObject({
      reading: { verdict: "ship", findings: [], usage: { usd: 0.5 } },
    });
    // Long enough that no time in the step can hold it.
    expect(JSON.stringify(step)).not.toContain("4242424242");

    // The step's span.
    const span = runEventSpan({
      run: "r",
      event,
      host: "claude-code",
      machine: "m",
      shape: contract.shape,
    }).attributes;
    expect(span).toMatchObject({
      "nodrail.verdict": "ship",
      "nodrail.findings": "1",
      "nodrail.usage.usd": "0.5",
    });
    expect(span["nodrail.usage.tokens"]).toBeUndefined();
  });

  test("telemetry carries no text, even text the contract shares", () => {
    const contract = reviewerContract();
    expect(
      cloudValue(contract.shape, VALUE, { text: false }),
    ).not.toHaveProperty("summary");
    expect(cloudValue(contract.shape, VALUE)).toHaveProperty("summary");
  });
});
