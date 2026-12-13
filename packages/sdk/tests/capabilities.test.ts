// The capability handshake: the sender asks the control plane what it
// reads (`GET /runtime/capabilities`), keeps the answer for a while, and
// sends each item in that form. A control plane without the route reads
// what every server since 0.12.0 reads: no run keys, no checked receipts.
// A refusal for its input asks again once, so a server rolled back since
// its answer was kept loses nothing.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  CAPABILITIES_TTL_MS,
  featuresOf,
  forServer,
  serverFeatures,
} from "../src/capabilities";
import { deny } from "../src/actions";
import { decisionSink } from "../src/decision-report";
import {
  decisionDestination,
  decisionFolder,
} from "../src/decision-destination";
import { sendDecisionQueue } from "../src/decision-sender";
import { stepAge } from "../src/decision-steps";
import {
  CONTROL_PLANE_FEATURES,
  GATE_QUERY_FEATURE,
  STEP_KEYS_FEATURE,
  MAX_STEP_AGE,
} from "../src/protocol";
import { enqueue, readStatus } from "../src/telemetry";
import { lifecycleItem } from "../src/lifecycle-report";
import { compilePolicies } from "../src/yaml";

const env = {
  NODRAIL_CREDENTIAL: "ndr_000000000000_secret",
  NODRAIL_URL: "http://127.0.0.1:9",
};

const RULES = `- rule: Edit sources
  tool: files
  operation: file.write
  resource: { kind: file, match: any }
  effect: allow
`;

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "nodrail-capabilities-"));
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
  const result = compilePolicies([{ name: "rules.yaml", text: RULES }]);
  if (!result.ok) throw new Error("the test's rules don't compile");
  const folder = decisionFolder(
    dir,
    file,
    decisionDestination(file, env).binding,
  );
  // The sender is run here, not woken.
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "sending"), "1");
  const sink = decisionSink({
    file,
    env,
    host: "claude-code",
    document: result.document,
    self: ["/nonexistent"],
    warn: () => undefined,
    home: dir,
  })!;
  let next = 0;
  const work = () => {
    next += 1;
    sink.step(
      "acme/feat/ENG-7",
      {
        type: "step.started",
        step: `s${next}`,
        agent: "qa",
        at: new Date().toISOString(),
      },
      undefined,
      { issue: "ENG-7" },
    );
    decide();
  };
  /** A step that finished at a time, and has waited in the queue since. */
  const finish = (at: Date, counts: Record<string, string> = {}) => {
    next += 1;
    sink.step(
      "acme/feat/ENG-7",
      {
        type: "step.finished",
        step: `s${next}`,
        agent: "qa",
        at: at.toISOString(),
        verdict: "pass",
        findings: [],
        usage: {},
      },
      { message: null, via: "stop", counts },
    );
  };
  const decide = () => {
    next += 1;
    sink.observe({
      judged: {
        result: { stdout: "", stderr: "", exitCode: 0 },
        action: {
          tool: "files",
          operation: "file.write",
          resource: { kind: "file", id: "src/a.ts" },
          params: {},
        },
        decision: null,
      },
      event: { session_id: "s", tool_use_id: `t${next}` },
      agent: "dev",
      run: "acme/feat/ENG-7",
      keys: { issue: "ENG-7" },
    });
  };
  /** A call refused before it was recorded: no rules decision. */
  const refuse = () => {
    next += 1;
    sink.observe({
      judged: {
        result: deny("Nodrail: the control plane couldn't be reached"),
        action: {
          tool: "files",
          operation: "file.write",
          resource: { kind: "file", id: "src/a.ts" },
          params: {},
        },
        decision: null,
        refusal: "Nodrail: the control plane couldn't be reached",
      },
      event: { session_id: "s", tool_use_id: `t${next}` },
      agent: "dev",
      run: "acme/feat/ENG-7",
    });
  };
  return { file, folder, work, finish, decide, refuse };
}

type Seen = {
  path: string;
  issue: unknown;
  recorded?: unknown;
  age?: unknown;
  counts?: unknown;
};

type Run = { keys?: { issue?: string } };

/**
 * A control plane that reads `features` (null: one without the
 * capabilities route), refusing as invalid any field it doesn't read, as
 * an older server's strict input does. `asked` counts the handshakes.
 */
function controlPlane(features: string[] | null, status = 200) {
  const seen: Seen[] = [];
  let asked = 0;
  const keys = features?.includes("run.keys") ?? false;
  const marks = features?.includes("decision.recorded") ?? false;
  const send = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith("/capabilities")) {
      asked += 1;
      if (status !== 200) return new Response("{}", { status });
      return features === null
        ? new Response("not found", { status: 404 })
        : Response.json({ features });
    }
    const body = JSON.parse(init.body as string);
    if (path.endsWith("/decisions"))
      return Response.json({
        results: body.decisions.map(
          (item: { idempotency_key: string; run?: Run; recorded?: false }) => {
            seen.push({
              path,
              issue: item.run?.keys?.issue,
              ...("recorded" in item ? { recorded: item.recorded } : {}),
            });
            return (!keys && item.run?.keys) || (!marks && "recorded" in item)
              ? { key: item.idempotency_key, error: { code: "INVALID_INPUT" } }
              : { key: item.idempotency_key, action_id: `row-${seen.length}` };
          },
        ),
      });
    if (path.endsWith("/steps")) {
      seen.push({
        path,
        issue: (body.run as Run | undefined)?.keys?.issue,
        ...("age" in body ? { age: body.age } : {}),
        ...("step_keys" in body ? { counts: body.step_keys } : {}),
      });
      if ((!keys && body.run?.keys) || unread(body, features))
        return Response.json(
          { error: { code: "INVALID_INPUT", message: "Unrecognized key" } },
          { status: 422 },
        );
    }
    return Response.json({ recorded: true });
  }) as unknown as typeof fetch;
  return { seen, send, asked: () => asked };
}

/** A step's field for a feature the control plane doesn't list. */
const unread = (body: object, features: string[] | null) =>
  (
    [
      ["gate.query", "age"],
      ["step.keys", "step_keys"],
    ] as const
  ).some(([feature, field]) => !features?.includes(feature) && field in body);

describe("how long ago a step finished", () => {
  const HOUR = 60 * 60 * 1000;
  const ages = async (
    { file, folder }: ReturnType<typeof setup>,
    features: string[] = [...CONTROL_PLANE_FEATURES, GATE_QUERY_FEATURE],
  ) => {
    const plane = controlPlane(features);
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(readStatus(folder)).toMatchObject({ rejected: 0 });
    return plane.seen.map((s) => ("age" in s ? s.age : "none"));
  };

  test("is said when it is sent, not when it was queued", async () => {
    const project = setup();
    project.finish(new Date(Date.now() - 60 * HOUR));
    const [age] = await ages(project);
    expect(age).toBeGreaterThanOrEqual(60 * 60 * 60);
    expect(age).toBeLessThan(60 * 60 * 60 + 60);
  });

  test("is never said to a control plane without gate.query", async () => {
    const project = setup();
    project.finish(new Date(Date.now() - HOUR));
    expect(await ages(project, [...CONTROL_PLANE_FEATURES])).toEqual(["none"]);
  });

  test("is only a finish's, never a start's", async () => {
    const project = setup();
    project.work();
    expect(await ages(project)).toEqual(["none", "none"]);
  });

  test("is the most there is when it can't be told: a clock set back since", async () => {
    const project = setup();
    project.finish(new Date(Date.now() + HOUR));
    project.finish(new Date(Date.now() - 400 * 24 * HOUR));
    expect(await ages(project)).toEqual([MAX_STEP_AGE, MAX_STEP_AGE]);
  });

  test("is the most there is for a step an older hook queued without its time", async () => {
    const project = setup();
    project.finish(new Date());
    const queue = join(project.folder, "spool.jsonl");
    const { finished, ...older } = JSON.parse(readFileSync(queue, "utf8"));
    expect(finished).toBeTypeOf("string");
    writeFileSync(queue, `${JSON.stringify(older)}\n`);
    expect(await ages(project)).toEqual([MAX_STEP_AGE]);
  });
});

test("a step's age is rounded up to whole seconds, so it never reads newer", () => {
  const now = Date.parse("2026-12-12T10:00:00.000Z");
  const aged = (ms: number) =>
    stepAge(
      { type: "step", item: {}, finished: new Date(now - ms).toISOString() },
      now,
    );
  expect([0, 1, 1_000, 1_001].map(aged)).toEqual([0, 1, 1, 2]);
});

describe("the keys a finished step counts for", () => {
  const counts = async (features: string[]) => {
    const { file, folder, work, finish } = setup();
    const plane = controlPlane(features);
    work();
    finish(new Date(), { issue: "ENG-7" });
    finish(new Date());
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(readStatus(folder)).toMatchObject({ rejected: 0 });
    return plane.seen
      .filter(({ path }) => path.endsWith("/steps"))
      .map((s) => ("counts" in s ? s.counts : "none said"));
  };

  test("are said with its finish, none of them too", async () => {
    expect(
      await counts([...CONTROL_PLANE_FEATURES, STEP_KEYS_FEATURE]),
    ).toEqual(["none said", { issue: "ENG-7" }, {}]);
  });

  test("are never said to a control plane without step.keys", async () => {
    expect(await counts([...CONTROL_PLANE_FEATURES])).toEqual([
      "none said",
      "none said",
      "none said",
    ]);
  });
});

describe("the sender and what the control plane reads", () => {
  test.each([
    [
      "without decision.recorded gets the refusal without the mark",
      ["run.keys", "receipt.checked"],
      [],
    ],
    [
      "with decision.recorded gets the mark",
      [...CONTROL_PLANE_FEATURES],
      [false],
    ],
  ])("a control plane %s", async (_label, features, marks) => {
    const { file, folder, refuse } = setup();
    const plane = controlPlane(features);
    refuse();
    await sendDecisionQueue(folder, file, env, plane.send);
    // Accepted either way: an older server's strict input never sees it.
    expect(readStatus(folder)).toMatchObject({ sent: 1, rejected: 0 });
    expect(
      plane.seen.flatMap((s) => ("recorded" in s ? [s.recorded] : [])),
    ).toEqual(marks);
  });

  test("a control plane without the route gets no keys, and is asked once a TTL", async () => {
    const { file, folder, work } = setup();
    const plane = controlPlane(null);
    work();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen.map((s) => s.issue)).toEqual([undefined, undefined]);
    expect(readStatus(folder)).toMatchObject({ sent: 2, rejected: 0 });
    expect(plane.asked()).toBe(1);

    plane.seen.length = 0;
    work();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen.map((s) => s.issue)).toEqual([undefined, undefined]);
    expect(plane.asked()).toBe(1);
  });

  test("a control plane that reads keys gets them", async () => {
    const { file, folder, work } = setup();
    const plane = controlPlane([...CONTROL_PLANE_FEATURES]);
    work();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen.map((s) => s.issue)).toEqual(["ENG-7", "ENG-7"]);
    expect(readStatus(folder)).toMatchObject({ sent: 2, rejected: 0 });
  });

  test("an upgraded control plane is used once the kept answer runs out", async () => {
    const { file, folder, work } = setup();
    work();
    await sendDecisionQueue(folder, file, env, controlPlane(null).send);
    const kept = join(folder, "capabilities.json");
    writeFileSync(
      kept,
      JSON.stringify({ ...JSON.parse(readFileSync(kept, "utf8")), until: 0 }),
    );
    const upgraded = controlPlane(["run.keys"]);
    work();
    await sendDecisionQueue(folder, file, env, upgraded.send);
    expect(upgraded.asked()).toBe(1);
    expect(upgraded.seen.map((s) => s.issue)).toEqual(["ENG-7", "ENG-7"]);
  });

  test.each([503, 401, 403, 400])(
    "a control plane that answers %i keeps the queue for later",
    async (status) => {
      const { file, folder, work } = setup();
      const plane = controlPlane([...CONTROL_PLANE_FEATURES], status);
      work();
      await sendDecisionQueue(folder, file, env, plane.send);
      expect(plane.seen).toEqual([]);
      expect(readStatus(folder)).toMatchObject({ sent: 0, rejected: 0 });
      expect(readStatus(folder)?.error).toMatch(String(status));
      expect(existsSync(join(folder, "capabilities.json"))).toBe(false);
      expect(readdirSync(folder).some((name) => name.endsWith(".jsonl"))).toBe(
        true,
      );
    },
  );

  test("a control plane rolled back since its answer was kept: asked again, and the refused items resent", async () => {
    const { file, folder, work } = setup();
    writeFileSync(
      join(folder, "capabilities.json"),
      JSON.stringify({
        until: Date.now() + CAPABILITIES_TTL_MS / 2,
        features: [...CONTROL_PLANE_FEATURES],
      }),
    );
    const plane = controlPlane(null);
    work();
    work();
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.asked()).toBe(1);
    expect(plane.seen.map((s) => s.issue)).toEqual([
      "ENG-7",
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(readStatus(folder)).toMatchObject({ sent: 4, rejected: 0 });
    expect(
      JSON.parse(readFileSync(join(folder, "capabilities.json"), "utf8"))
        .features,
    ).toEqual([]);
  });

  test("decisions refused one by one after a rollback go again, and so does every later chunk, in the form the server now reads", async () => {
    const { file, folder, decide } = setup();
    writeFileSync(
      join(folder, "capabilities.json"),
      JSON.stringify({
        until: Date.now() + CAPABILITIES_TTL_MS / 2,
        features: [...CONTROL_PLANE_FEATURES],
      }),
    );
    // Over one request's 100 items: a later chunk was built with keys too.
    for (let index = 0; index < 150; index += 1) decide();
    const plane = controlPlane(null);
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.asked()).toBe(1);
    const issues = plane.seen.map((s) => s.issue);
    expect(issues.slice(0, 100).every((issue) => issue === "ENG-7")).toBe(true);
    expect(issues.slice(100)).toEqual(Array(150).fill(undefined));
    expect(readStatus(folder)).toMatchObject({ sent: 150, rejected: 0 });
  });

  test("a refusal for its input asks once more, and resends nothing when the answer is the same", async () => {
    const { file, folder, work } = setup();
    const seen: string[] = [];
    const send = (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      seen.push(path);
      if (path.endsWith("/capabilities"))
        return Response.json({ features: [] });
      if (path.endsWith("/steps"))
        return Response.json(
          { error: { code: "INVALID_INPUT" } },
          { status: 422 },
        );
      const body = JSON.parse(init.body as string);
      return Response.json({
        results: body.decisions.map((item: { idempotency_key: string }) => ({
          key: item.idempotency_key,
          error: { code: "INVALID_INPUT" },
        })),
      });
    }) as unknown as typeof fetch;
    work();
    await sendDecisionQueue(folder, file, env, send);
    expect(readStatus(folder)).toMatchObject({ sent: 0, rejected: 2 });
    expect(seen.filter((path) => !path.endsWith("/heartbeat"))).toEqual([
      "/api/v1/runtime/capabilities",
      "/api/v1/runtime/steps",
      "/api/v1/runtime/capabilities",
      "/api/v1/runtime/decisions",
    ]);
  });
});

describe("a job's lifecycle and what the control plane reads", () => {
  const attempt = (folder: string) =>
    enqueue(folder, {
      type: "lifecycle",
      item: lifecycleItem(
        "job:fix:ENG-7",
        {
          type: "run.started",
          at: new Date().toISOString(),
          job: "fix",
          trigger: "manual",
          invocation: "0a1b2c3d",
          attempt: 1,
          token: "f".repeat(64),
          deadline: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { runner: "local", trigger: "manual", keys: { issue: "ENG-7" } },
      )!,
    });

  test("a control plane without run.lifecycle is never sent one", async () => {
    const { file, folder } = setup();
    const plane = controlPlane(["run.keys", "receipt.checked"]);
    attempt(folder);
    await sendDecisionQueue(folder, file, env, plane.send);
    expect(plane.seen).toEqual([]);
    expect(readStatus(folder)).toMatchObject({ sent: 0, rejected: 0 });
  });

  test("one that reads it gets it, with the keys it reads, and no session token", async () => {
    const { file, folder } = setup();
    const posted: unknown[] = [];
    const plane = controlPlane([...CONTROL_PLANE_FEATURES]);
    const send = (async (url: string, init: RequestInit) => {
      if (new URL(url).pathname.endsWith("/runs/lifecycle"))
        posted.push(JSON.parse(init.body as string));
      return plane.send(url, init);
    }) as unknown as typeof fetch;
    attempt(folder);
    await sendDecisionQueue(folder, file, env, send);
    expect(posted).toEqual([
      {
        run: { key: "job:fix:ENG-7", keys: { issue: "ENG-7" } },
        lifecycle: expect.objectContaining({
          event: "started",
          job: "fix",
          runner: "local",
          invocation: "0a1b2c3d",
        }),
      },
    ]);
    expect(JSON.stringify(posted)).not.toContain("f".repeat(64));
    expect(readStatus(folder)).toMatchObject({ sent: 1, rejected: 0 });
  });

  test("an event without an invocation, from a preview build, isn't sent", () => {
    expect(
      lifecycleItem(
        "r",
        {
          type: "run.finished",
          at: "",
          job: "fix",
          attempt: 1,
          outcome: "failed",
          exit_code: 1,
        } as never,
        { runner: "local", trigger: "manual" },
      ),
    ).toBeNull();
  });
});

describe("capabilities", () => {
  test("a 404 is a server without the route; any other refusal says nothing", () => {
    expect(featuresOf(404, null)).toEqual([]);
    expect(featuresOf(200, { features: ["run.keys"] })).toEqual(["run.keys"]);
    expect(featuresOf(200, { features: [1] })).toBeNull();
    expect(featuresOf(200, {})).toBeNull();
    expect(featuresOf(401, { features: ["run.keys"] })).toBeNull();
  });

  test("kept for the TTL, never past it, and an answer that says nothing fails unkept", async () => {
    const folder = mkdtempSync(join(tmpdir(), "nodrail-capabilities-"));
    let asked = 0;
    const ask = async () => {
      asked += 1;
      return { status: 200, json: { features: ["receipt.checked"] } };
    };
    expect([...(await serverFeatures(folder, ask, 1_000))]).toEqual([
      "receipt.checked",
    ]);
    await serverFeatures(folder, ask, 1_000 + CAPABILITIES_TTL_MS - 1);
    expect(asked).toBe(1);
    await serverFeatures(folder, ask, 1_000 + CAPABILITIES_TTL_MS);
    expect(asked).toBe(2);

    // A kept answer that runs past one TTL from now isn't trusted.
    writeFileSync(
      join(folder, "capabilities.json"),
      JSON.stringify({ until: 10 * CAPABILITIES_TTL_MS, features: [] }),
    );
    expect([...(await serverFeatures(folder, ask, 0))]).toEqual([
      "receipt.checked",
    ]);
    expect(asked).toBe(3);

    const other = mkdtempSync(join(tmpdir(), "nodrail-capabilities-"));
    for (const answer of [
      { status: 403, json: null },
      { status: 401, json: { features: [] } },
      { status: 200, json: { features: "run.keys" } },
    ])
      await expect(serverFeatures(other, async () => answer)).rejects.toThrow(
        String(answer.status),
      );
    expect(existsSync(join(other, "capabilities.json"))).toBe(false);
  });

  test("an item in the form the server reads", () => {
    const item = {
      run: { key: "r", keys: { issue: "ENG-7" } },
      receipt: { checked: { contract: "sha256:x", state: "valid" } },
    };
    const reading = { verdict: "pass", findings: [], usage: {} };
    const all = new Set<string>(CONTROL_PLANE_FEATURES);
    expect(forServer(item, all, reading)).toBe(item);
    expect(forServer(item, new Set(), reading)).toEqual({
      run: { key: "r" },
      receipt: reading,
    });
    expect(forServer(item, new Set(["run.keys"]))).toEqual({
      run: item.run,
    });
    const attempt = { run: { key: "r" }, lifecycle: { event: "started" } };
    expect(forServer(attempt, all)).toBe(attempt);
    expect(forServer(attempt, new Set(["run.keys"]))).toEqual({
      run: { key: "r" },
    });
    const plain = { run: { key: "r" }, receipt: reading };
    expect(forServer(plain, new Set())).toEqual(plain);
    const revision = { revision: "sha", notifications: [{ name: "n" }] };
    expect(forServer(revision, all)).toBe(revision);
    expect(forServer(revision, new Set(["run.keys"]))).toEqual({
      revision: "sha",
    });
  });
});
