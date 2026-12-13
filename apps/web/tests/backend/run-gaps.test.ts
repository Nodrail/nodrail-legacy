// A report the server refuses: its run is marked once, with when and why, and
// reviews begun before the mark have to be done again. What no row can hold is
// refused with 422, and logged with its route and request id.
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { POST as decisionsRoute } from "@/app/api/v1/runtime/decisions/route";
import { POST as stepsRoute } from "@/app/api/v1/runtime/steps/route";
import { gapText } from "@/contracts/v1/runs";
import { readWorkspace, withRuntime } from "@/server/db/context";
import { admissionId } from "@/server/modules/runtime/admission";
import { runtimeCaller } from "@/server/modules/runtime/caller";
import { getRun, listRuns } from "@/server/modules/runs";
import { runtimeRoute } from "@/server/runtime-api";
import { postJson } from "./reporting-world";
import { dispatch, ENV, expectCode, rig, step, work } from "./runs-world";
import { useDatabase, type TestWorkspace } from "./world";

useDatabase();

/** The lines logged as errors while the test runs. */
function logged() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  onTestFinished(() => spy.mockRestore());
  return spy.mock.calls;
}

/** A call by `dev` in the run, as its host reports it, with its admission. */
const reported = (token: string, key: string, overrides: object = {}) =>
  withRuntime(token, "decisions:write", async (context) => {
    const item = {
      idempotency_key: `claude-code:${randomUUID()}`,
      tool: "files",
      operation: "file.write",
      resource: { kind: "file", id: "src/app.ts" },
      params: {},
      verdict: "allow",
      decided_at: new Date().toISOString(),
      policy_digest: null,
      run: { key, step: { id: "dev-1", agent: "dev" } },
      ...overrides,
    };
    return {
      ...item,
      admission_id: admissionId(
        await runtimeCaller(context),
        item.idempotency_key,
        null,
      ),
    };
  });

/** Each call's error code, or "ok". */
async function send(token: string, ...decisions: object[]) {
  const sent = await postJson(decisionsRoute, "runtime/decisions", token, {
    decisions,
  });
  expect(sent.status).toBe(200);
  return sent.json.results.map(
    (each: { error?: { code: string } }) => each.error?.code ?? "ok",
  );
}

const call = async (token: string, key: string, overrides: object = {}) =>
  send(token, await reported(token, key, overrides));

/** Sends a step the server refuses, and answers with the request's id. */
async function refusedStep(
  token: string,
  body: object,
  [status, code]: [number, string] = [422, "INVALID_INPUT"],
) {
  const sent = await postJson(stepsRoute, "runtime/steps", token, body);
  expect([sent.status, sent.json.error.code]).toEqual([status, code]);
  return sent.json.error.request_id as string;
}

const finished = (key: string, id: string, receipt: object = {}) => ({
  run: { key },
  step: { id, agent: "qa" },
  event: "finished",
  receipt: { verdict: "fail", findings: [], usage: {}, ...receipt },
});

/** The run as its page shows it. */
const page = (w: TestWorkspace, key: string) =>
  readWorkspace(w.owner, w.id, async (context) => {
    const { runs } = await listRuns(context, ENV);
    return getRun(context, ENV, runs.find((run) => run.key === key)!.id);
  });

const NUL = { params: { "a\0": 1 } };

async function reviewed(token: string, key: string) {
  await work(token, key, "qa", "pass");
  await work(token, key, "reviewer", "ship");
}

const opened = (token: string, key: string, target = "github") =>
  dispatch(token, target, { key });

test("a gate reads a run's steps in the order they came", async () => {
  const { token } = await rig();
  const orders = {
    "feat/changed-last": ["qa", "reviewer", "dev"],
    "feat/reviewed-last": ["dev", "qa", "reviewer"],
  };
  const answers: string[] = [];
  for (const [key, agents] of Object.entries(orders)) {
    for (const agent of agents)
      await work(token, key, agent, agent === "reviewer" ? "ship" : "pass");
    answers.push((await opened(token, key)).code);
  }
  expect(answers).toEqual(["DENIED", "READY"]);
});

test.each<[string, object]>([
  ["a NUL", NUL],
  ["half a character", { params: { "\ud83d": 1 } }],
  ["a time no row has", { decided_at: "0000-01-01T00:00:00Z" }],
  ["a path too long", { resource: { kind: "file", id: "a".repeat(600) } }],
  ["a field it doesn't know", { extra: 1 }],
  ["arguments too large", { params: { a: "x".repeat(40_000) } }],
  ["a NUL, in a read", { ...NUL, operation: "file.read" }],
  ["a NUL, in a denied call", { ...NUL, verdict: "deny" }],
])("a call refused for %s asks for the reviews again", async (_label, odd) => {
  logged();
  const { token } = await rig();
  const key = "feat/call";
  await reviewed(token, key);
  await reviewed(token, "feat/other");
  expect(await call(token, key, odd)).toEqual(["INVALID_INPUT"]);
  await expectCode(opened(token, key), "DENIED");
  await reviewed(token, key);
  await expectCode(opened(token, key), "READY");
  // Nothing of this run was refused.
  await expectCode(opened(token, "feat/other"), "READY");
});

test.each<[string, object]>([
  ["a NUL in its id", finished("feat/step", "qa\0")],
  ["an id too long", finished("feat/step", "q".repeat(300))],
  ["a verdict it can't read", finished("feat/step", "qa-2", { verdict: "?" })],
  ["its usage", finished("feat/step", "qa-2", { usage: { tokens: -1 } })],
  ["a field it doesn't know", { ...finished("feat/step", "qa-2"), extra: 1 }],
])("a step refused for %s asks for the review again", async (_label, body) => {
  logged();
  const { token } = await rig();
  const key = "feat/step";
  await work(token, key, "qa", "pass");
  await expectCode(opened(token, key, "deploy"), "READY");
  await refusedStep(token, body);
  await expectCode(opened(token, key, "deploy"), "DENIED");
  await work(token, key, "qa", "pass");
  await expectCode(opened(token, key, "deploy"), "READY");
});

test("a review already running then is asked for again", async () => {
  logged();
  const { token } = await rig();
  const key = "feat/running";
  const qa = { run: { key }, step: { id: "qa-1", agent: "qa" } };
  await step(token, { ...qa, event: "started" });
  await refusedStep(token, {
    run: { key },
    step: { id: "dev\ud83d", agent: "dev" },
    event: "started",
  });
  const receipt = { verdict: "pass", findings: [], usage: {} };
  await step(token, { ...qa, event: "finished", receipt });
  await expectCode(opened(token, key, "deploy"), "DENIED");
});

test("over the allowance, only runs with a refused report wait, and are told why", async () => {
  const { token, w } = await rig();
  for (const key of ["feat/call", "feat/step", "feat/other"])
    await reviewed(token, key);
  vi.stubEnv("NODRAIL_MONTHLY_ACTIONS", "1");
  vi.stubEnv("NODRAIL_MONTHLY_STEPS", "1");
  onTestFinished(() => void vi.unstubAllEnvs());
  // The month's one call, which changes nothing, then one over it.
  const read = { run: { key: "feat/other" }, operation: "file.read" };
  expect(await call(token, "feat/other", read)).toEqual(["ok"]);
  expect(await call(token, "feat/call", { run: { key: "feat/call" } })).toEqual(
    ["QUOTA_EXCEEDED"],
  );
  await refusedStep(token, finished("feat/step", "qa-2"), [
    402,
    "QUOTA_EXCEEDED",
  ]);
  vi.unstubAllEnvs();
  await expectCode(opened(token, "feat/other"), "READY");
  for (const key of ["feat/call", "feat/step"]) {
    await expectCode(opened(token, key), "DENIED");
    const run = await page(w, key);
    const { refused, timeline } = run;
    expect(refused).toEqual({
      at: expect.any(String),
      code: "QUOTA_EXCEEDED",
    });
    const last = timeline.at(-1);
    const hold = last?.kind === "action" ? last.action.hold : null;
    expect(hold?.explanation).toContain("needs qa");
    expect(hold?.explanation).toContain(gapText(refused!));
    expect(hold?.explanation).toContain("the month's allowance is used up");
  }
  expect((await page(w, "feat/other")).refused).toBeNull();
});

test("the gate stops naming the refused report once its reviewers began again", async () => {
  logged();
  const { token, w } = await rig();
  const key = "feat/again";
  await reviewed(token, key);
  await call(token, key, NUL);
  await work(token, key, "qa", "fail");
  await work(token, key, "reviewer", "ship");
  await expectCode(opened(token, key), "DENIED");
  const last = (await page(w, key)).timeline.at(-1);
  expect(last).toMatchObject({ kind: "action", action: { hold: {} } });
  expect(JSON.stringify(last)).not.toContain("was refused");
});

test("a report sent again marks its run once; another one marks it again", async () => {
  logged();
  const { token } = await rig();
  const key = "feat/once";
  await reviewed(token, key);
  const bad = await reported(token, key, NUL);
  const badStep = finished(key, "qa\0");
  await send(token, bad, await reported(token, key, NUL));
  await refusedStep(token, badStep);
  await reviewed(token, key);
  await send(token, bad);
  await refusedStep(token, badStep);
  await expectCode(opened(token, key), "READY");
  await call(token, key, NUL);
  await expectCode(opened(token, key), "DENIED");
});

test("a conflict marks nothing: the first report of the step or the call stands", async () => {
  const { token } = await rig();
  const key = "feat/conflict";
  const recorded = await reported(token, key);
  expect(await send(token, recorded)).toEqual(["ok"]);
  await reviewed(token, key);
  const qa = { run: { key }, step: { id: "qa-9", agent: "qa" } };
  await step(token, { ...qa, event: "started" });
  await step(token, finished(key, "qa-9", { verdict: "pass" }));
  await refusedStep(token, finished(key, "qa-9"), [
    409,
    "IDEMPOTENCY_CONFLICT",
  ]);
  expect(await send(token, { ...recorded, reason: "other" })).toEqual([
    "IDEMPOTENCY_CONFLICT",
  ]);
  await expectCode(opened(token, key), "READY");
});

test("a request refused whole marks the run of each of its calls", async () => {
  const { token } = await rig();
  const keys = ["feat/a", "feat/b"];
  for (const key of keys) await reviewed(token, key);
  const item = await reported(token, "feat/a");
  const sent = await postJson(decisionsRoute, "runtime/decisions", token, {
    decisions: [item, await reported(token, "feat/b")],
    extra: 1,
  });
  expect(sent.status).toBe(422);
  for (const key of keys) await expectCode(opened(token, key), "DENIED");
});

test("a report whose run has no row, or can have none, marks nothing", async () => {
  logged();
  const { token } = await rig();
  for (const key of ["feat/new", "feat/\0", "feat/\ud83d"]) {
    expect(await call(token, key, NUL)).toEqual(["INVALID_INPUT"]);
    await refusedStep(token, finished(key, "qa\0"));
  }
  expect(await call(token, "feat/new", { run: null })).toEqual([
    "INVALID_INPUT",
  ]);
  await work(token, "feat/new", "qa", "pass");
  await expectCode(opened(token, "feat/new", "deploy"), "READY");
});

test.each([
  ["22007", "SELECT $1::timestamptz", "nothing like it"],
  ["22P02", "SELECT $1::uuid", "nothing like it"],
  ["22021", "SELECT $1::text", "a\0"],
  ["22P05", "SELECT $1::jsonb", JSON.stringify("a\0")],
])(
  "a value the database can't read (%s) is refused with 422, and logged with its route and request id",
  async (code, sql, value) => {
    const lines = logged();
    const { token } = await rig();
    const route = runtimeRoute("decisions:write", (context) =>
      context.manager.query(sql, [value]),
    );
    const response = await route(
      new NextRequest("http://localhost/api/v1/runtime/odd?value=secret", {
        headers: { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(422);
    const { error } = await response.json();
    expect(error.code).toBe("INVALID_INPUT");
    expect(lines).toEqual([
      [
        "GET /api/v1/runtime/odd refused input the database can't hold",
        error.request_id,
        { name: "QueryFailedError", code },
      ],
    ]);
  },
);

test("what is refused in a request that goes in is logged with its route too", async () => {
  const lines = logged();
  const { token } = await rig();
  await call(token, "feat/a", { decided_at: "0000-01-01T00:00:00Z" });
  const id = await refusedStep(token, {
    run: { key: "feat/a" },
    step: { id: "dev\0", agent: "dev" },
    event: "started",
  });
  expect(lines).toEqual([
    [
      "POST /api/v1/runtime/decisions refused input the database can't hold",
      expect.any(String),
      { name: "QueryFailedError", code: "22008" },
    ],
    [
      "POST /api/v1/runtime/steps refused input the database can't hold",
      id,
      { name: "Error", code: "INVALID_INPUT" },
    ],
  ]);
});
