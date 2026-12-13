// What no row can hold: refused once and for all with 422 and logged with its
// route and request id, and, when it was a step or a change in a run, marked
// there, so that no gate opens on a review that came before it.
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { expect, onTestFinished, test, vi } from "vitest";
import { POST as decisionsRoute } from "@/app/api/v1/runtime/decisions/route";
import { POST as stepsRoute } from "@/app/api/v1/runtime/steps/route";
import { withRuntime } from "@/server/db/context";
import { admissionId } from "@/server/modules/runtime/admission";
import { runtimeCaller } from "@/server/modules/runtime/caller";
import { runtimeRoute } from "@/server/runtime-api";
import { postJson } from "./reporting-world";
import { dispatch, expectCode, rig, step, work } from "./runs-world";
import { useDatabase } from "./world";

useDatabase();

/** The lines logged as errors while the test runs. */
function logged() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  onTestFinished(() => spy.mockRestore());
  return spy.mock.calls;
}

/** A call by `dev` in the run, reported by its host with its admission. */
async function change(token: string, key: string, overrides: object = {}) {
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
  const decision = await withRuntime(
    token,
    "decisions:write",
    async (context) => ({
      ...item,
      admission_id: admissionId(
        await runtimeCaller(context),
        item.idempotency_key,
        null,
      ),
    }),
  );
  const sent = await postJson(decisionsRoute, "runtime/decisions", token, {
    decisions: [decision],
  });
  expect(sent.status).toBe(200);
  return sent.json.results[0];
}

const refusedStep = async (token: string, body: object) => {
  const sent = await postJson(stepsRoute, "runtime/steps", token, body);
  expect(sent.status).toBe(422);
  expect(sent.json.error.code).toBe("INVALID_INPUT");
  return sent.json.error.request_id as string;
};

async function reviewed(token: string, key: string) {
  await work(token, key, "qa", "pass");
  await work(token, key, "reviewer", "ship");
}

const opened = (token: string, key: string, target = "github") =>
  dispatch(token, target, { key });

test("a gate reads a run in the order its steps came: a review sent late reviews what came before it", async () => {
  const { token } = await rig();
  const orders = {
    "reviewed, then changed": ["qa", "reviewer", "dev"],
    "changed, then reviewed": ["dev", "qa", "reviewer"],
  };
  const answers: string[] = [];
  for (const [key, agents] of Object.entries(orders)) {
    for (const agent of agents)
      await work(token, key, agent, agent === "reviewer" ? "ship" : "pass");
    answers.push((await opened(token, key)).code);
  }
  expect(answers).toEqual(["DENIED", "READY"]);
});

test.each([
  ["a NUL", { params: { command: "a\0" } }],
  ["half a character", { params: { "\ud83d": 1 } }],
  ["a time no row has", { decided_at: "0000-01-01T00:00:00Z" }],
])(
  "a change refused for %s closes the gate until the work is reviewed again",
  async (_label, odd) => {
    logged();
    const { token } = await rig();
    const key = "feat/change";
    await reviewed(token, key);
    await expectCode(opened(token, key), "READY");
    expect(await change(token, key, odd)).toMatchObject({
      error: { code: "INVALID_INPUT" },
    });
    await expectCode(opened(token, key), "DENIED");
    await reviewed(token, key);
    await expectCode(opened(token, key), "READY");
  },
);

test("a call refused that changed nothing leaves the gate as it was", async () => {
  logged();
  const { token } = await rig();
  const key = "feat/looked";
  await reviewed(token, key);
  const odd = { params: { "a\0": 1 } };
  await change(token, key, { ...odd, operation: "file.read" });
  await change(token, key, { ...odd, verdict: "deny" });
  // Another run's change, too.
  await change(token, "feat/other", odd);
  await expectCode(opened(token, key), "READY");
});

test("a finish refused, which may have been a fail, closes a gate its agent's earlier pass opened", async () => {
  logged();
  const { token } = await rig();
  const key = "feat/finish";
  await work(token, key, "qa", "pass");
  await expectCode(opened(token, key, "deploy"), "READY");
  await refusedStep(token, {
    run: { key },
    step: { id: "qa\0", agent: "qa" },
    event: "finished",
    receipt: { verdict: "fail", findings: [], usage: {} },
  });
  await expectCode(opened(token, key, "deploy"), "DENIED");
  await work(token, key, "qa", "pass");
  await expectCode(opened(token, key, "deploy"), "READY");
});

test("a review running when a step was refused saw only part of the work", async () => {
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

test("a refused step whose run has no row, or can have none, marks nothing", async () => {
  logged();
  const { token } = await rig();
  for (const key of ["feat/new", "feat/\0"])
    await refusedStep(token, {
      run: { key },
      step: { id: "dev\0", agent: "dev" },
      event: "started",
    });
  await work(token, "feat/new", "qa", "pass");
  await expectCode(opened(token, "feat/new", "deploy"), "READY");
});

test.each([
  ["22007", "SELECT $1::timestamptz"],
  ["22P02", "SELECT $1::uuid"],
])(
  "a value the database can't read (%s) is refused with 422, and logged with its route and request id",
  async (code, sql) => {
    const lines = logged();
    const { token } = await rig();
    const route = runtimeRoute("decisions:write", (context) =>
      context.manager.query(sql, ["nothing like it"]),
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
  await change(token, "feat/a", { decided_at: "0000-01-01T00:00:00Z" });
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
