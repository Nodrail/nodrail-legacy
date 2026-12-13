// A call that runs in another run than its session's project is only counted
// in the project's (`count_only`): its stops, loop guards and budgets hold
// there, its gates are about other work, and it is no change to that work.
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import type { ActionStatus } from "@nodrail/sdk/protocol";
import {
  reportOutcome,
  requestPermit,
  submitAction,
} from "@/server/modules/runtime";
import { call, publish, work, type Run } from "./runs-world";
import { admin, useDatabase, workspaceWithToken } from "./world";

useDatabase();

const ALLOW = `- required_engine_version: 5
- rule: Publish
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  effect: allow
`;
const GATE = `- gate: QA before publishing
  id: qa
  tool: outbox
  operation: publish
  resource: { kind: mcp_tool, match: any }
  requires:
    - { agent: qa, verdict: pass }
  otherwise: deny
`;
const budget = (id: string, limit: number, reach: string) => `- budget: ${id}
  id: ${id}
  count: { tool: outbox, operation: publish }
  limit: ${limit}
  ${reach}
  otherwise: deny
`;
const DAILY = "per: day\n  timezone: UTC\n  across: environment";

const descriptor = {
  tool: "outbox",
  operation: "publish",
  resource: { kind: "mcp_tool", id: "outbox/publish" },
  params: {},
};

async function rig(rules: string) {
  const { w, token } = await workspaceWithToken();
  await publish(w, rules);
  const submit = (run: Run | undefined, count_only?: true) =>
    call(token, "actions:submit", (context) =>
      submitAction(context, randomUUID(), {
        ...descriptor,
        ...(run ? { run } : {}),
        ...(count_only ? { count_only } : {}),
      }),
    );
  const permit = (action: ActionStatus, count_only?: true) =>
    call(token, "permits:request", (context) =>
      requestPermit(context, action.action_id, {
        action_digest: action.action_digest,
        nonce: randomUUID(),
        ...(count_only ? { count_only } : {}),
      }),
    );
  /** A call counted in `run`, as far as it gets. */
  const counted = async (run: Run) => {
    const action = await submit(run, true);
    if (action.code !== "READY") return { code: action.code, action };
    return { code: (await permit(action, true)).code, action };
  };
  return { w, token, submit, permit, counted };
}

const project = { key: "acme/app/work" };

test("a gate of the run it is counted in isn't asked, and still holds for its own calls", async () => {
  const { submit, permit, counted } = await rig(ALLOW + GATE);
  expect((await counted(project)).code).toBe("ALLOW");
  expect((await submit(project)).code).toBe("DENIED");
  // Counted isn't cleared: without the mark, its permit asks the gate.
  const action = await submit(project, true);
  expect((await permit(action)).code).not.toBe("ALLOW");
});

test("a budget for each run counts it there, and a daily one doesn't count it twice", async () => {
  const { w, submit, permit, counted } = await rig(
    ALLOW + budget("each-run", 2, "per: run") + budget("daily", 2, DAILY),
  );
  const there = await submit({ key: "acme/lib/work" });
  expect((await permit(there)).code).toBe("ALLOW");
  expect((await counted(project)).code).toBe("ALLOW");
  const [{ days }] = await admin.query(
    `SELECT count(*)::int AS days FROM nodrail.budget_reservations r
     JOIN nodrail.budget_windows b
       ON b.workspace_id = r.workspace_id AND b.id = r.window_id
     WHERE r.workspace_id = $1 AND b.per = 'day'`,
    [w.id],
  );
  expect(days).toBe(1);
  expect((await counted(project)).code).toBe("ALLOW");
  expect((await counted(project)).code).toBe("DENIED");
});

test("a call that failed gives its place back, as any other", async () => {
  const { token, counted } = await rig(
    ALLOW + budget("each-run", 1, "per: run"),
  );
  const { code, action } = await counted(project);
  expect(code).toBe("ALLOW");
  expect((await counted(project)).code).toBe("DENIED");
  await call(token, "reports:write-own", (context) =>
    reportOutcome(context, action.action_id, {
      report_key: "k",
      outcome: "failure",
    }),
  );
  expect((await counted(project)).code).toBe("ALLOW");
});

test("it is no change to that run's work, so a check that passed still holds", async () => {
  const { token, submit, counted } = await rig(ALLOW + GATE);
  await work(token, project.key, "qa", "pass");
  await counted(project);
  expect((await submit(project)).code).toBe("READY");
});

test("needs a run to be counted in", async () => {
  const { submit } = await rig(ALLOW);
  await expect(submit(undefined, true)).rejects.toMatchObject({
    code: "INVALID_INPUT",
  });
});
