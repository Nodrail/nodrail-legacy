// The key a workspace signs its access answers with: what the answers are
// about, how the key changes hands, and that its private half never leaves.
import { createHash, randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  hostRef,
  signedRunRef,
  provenAnswer,
  STOP_GRACE_MS,
  type AnswerAbout,
} from "@nodrail/sdk";
import { GET as accessRoute } from "@/app/api/v1/runtime/access/route";
import { GET as listRoute } from "@/app/api/v1/signing-keys/route";
import { withWorkspace } from "@/server/db/context";
import { servedFeatures } from "@/server/features";
import { pauseAgent } from "@/server/modules/agents";
import {
  activateSigningKey,
  dropSigningKey,
  listSigningKeys,
  prepareSigningKey,
} from "@/server/modules/signing-keys";
import { archiveWorkspace } from "@/server/modules/workspaces";
import {
  addMember,
  admin,
  createWorkspace,
  readerToken,
  useDatabase,
  workspaceWithToken,
  type Person,
  type TestAgent,
  type TestWorkspace,
} from "./world";

useDatabase();

const RING = "a-signing-secrets-key-for-these-tests-1";
const NEXT_RING = "a-signing-secrets-key-for-these-tests-2";
const origin = "https://control.example.test";
beforeEach(() => {
  vi.stubEnv("APP_ORIGIN", origin);
  vi.stubEnv("SIGNING_SECRETS_KEY", RING);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const POLICY = sha("policy");
const REVISION = sha("revision");
const RUN = "feat/signed";
const SESSION = sha("session").slice(0, 32);
const ASKED = {
  agent: "bot",
  run: RUN,
  session: SESSION,
  policy_digest: POLICY,
  workspace_revision: REVISION,
  signed: "1",
};

async function access(token: string, sent: Record<string, string> = ASKED) {
  const response = await accessRoute(
    new NextRequest(
      `${origin}/api/v1/runtime/access?${new URLSearchParams(sent)}`,
      { headers: { authorization: `Bearer ${token}` } },
    ),
    { params: Promise.resolve({}) },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as {
    signed?: string;
    workspace: string;
    environment: string;
  };
}

type Change = typeof listSigningKeys;
const as = (w: TestWorkspace, change: Change, by: Person = w.owner) =>
  withWorkspace(by, w.id, change);
const keysOf = (w: TestWorkspace) => as(w, listSigningKeys);
const activate = (w: TestWorkspace, id: string) =>
  as(w, (context) => activateSigningKey(context, id));
const drop = (w: TestWorkspace, id: string) =>
  as(w, (context) => dropSigningKey(context, id));
const rejects = (promise: Promise<unknown>, code: string) =>
  expect(promise).rejects.toMatchObject({ code });

const stored = (w: TestWorkspace) =>
  admin.query(
    `SELECT id, public_key, secret_sealed, activated_at, retired_at
     FROM nodrail.workspace_signing_keys WHERE workspace_id = $1
     ORDER BY created_at`,
    [w.id],
  );

/** The run, as the server keeps it once something of it was reported. */
const recordRun = (w: TestWorkspace, agent: TestAgent) =>
  admin.query(
    `INSERT INTO nodrail.runs (workspace_id, environment_id, installation_id, key)
     SELECT workspace_id, environment_id, id, $2
     FROM nodrail.installations WHERE id = $1 AND workspace_id = $3`,
    [agent.installationId, RUN, w.id],
  );

const aboutOf = (
  token: string,
  reply: { workspace: string; environment: string },
): AnswerAbout => ({
  workspace: reply.workspace,
  environment: reply.environment,
  project: null,
  host: hostRef(token),
  run: signedRunRef(RUN),
  session: SESSION,
  agent: "bot",
  policy: POLICY,
  revision: REVISION,
});

/** What the signed answer says, checked as the hook does. */
async function said(token: string, pins: string[]) {
  const reply = await access(token);
  return reply.signed === undefined
    ? undefined
    : provenAnswer(reply.signed, pins, aboutOf(token, reply));
}

describe("a signed access answer", () => {
  test("says the run is clear, for 30 seconds from when the server looked", async () => {
    const { w, token } = await workspaceWithToken();
    const { keys } = await keysOf(w);
    const before = Date.now();
    const answer = await said(token, [keys[0]!.publicKey]);
    expect(answer).toMatchObject({ answer: "clear" });
    const { iat, exp } = answer as { iat: number; exp: number };
    expect(exp - iat).toBeCloseTo(STOP_GRACE_MS / 1000, 3);
    // The database's clock, which here is this machine's, give or take.
    expect(Math.abs(iat * 1000 - before)).toBeLessThan(5_000);
  });

  test("says a run was stopped, and an agent paused", async () => {
    const { w, agent, token } = await workspaceWithToken();
    const pins = (await keysOf(w)).keys.map(({ publicKey }) => publicKey);
    await recordRun(w, agent);
    await admin.query(
      `UPDATE nodrail.runs
       SET stopped_at = now(), stop_reason = 'enough', stopped_by = $2
       WHERE workspace_id = $1 AND key = $3`,
      [w.id, w.owner.userId, RUN],
    );
    expect(await said(token, pins)).toMatchObject({ answer: "stopped" });
    await admin.query(
      `UPDATE nodrail.runs SET stopped_at = NULL, stop_reason = NULL, stopped_by = NULL
       WHERE workspace_id = $1 AND key = $2`,
      [w.id, RUN],
    );
    await withWorkspace(w.owner, w.id, (context) =>
      pauseAgent(context, agent.key),
    );
    expect(await said(token, pins)).toMatchObject({ answer: "paused" });
  });

  test("dates from before the server looked for a stop, however long it then took", async () => {
    const { w, token } = await workspaceWithToken();
    const pins = (await keysOf(w)).keys.map(({ publicKey }) => publicKey);
    const other = admin.createQueryRunner();
    await other.startTransaction();
    // The server notes the session right before it looks for a stop: held up
    // there, its look comes late.
    await other.query(`LOCK TABLE nodrail.run_sessions IN EXCLUSIVE MODE`);
    const asked = said(token, pins);
    await new Promise((done) => setTimeout(done, 400));
    const [{ now }] = await other.query(`SELECT clock_timestamp() AS now`);
    await other.commitTransaction();
    await other.release();
    const { iat } = (await asked) as { iat: number };
    expect(iat * 1000).toBeLessThan(now.getTime() - 100);
  });

  test("is about the host that asked, not another of the workspace", async () => {
    const { w, token } = await workspaceWithToken();
    const pins = (await keysOf(w)).keys.map(({ publicKey }) => publicKey);
    const reply = await access(token);
    expect(
      provenAnswer(reply.signed!, pins, aboutOf("another-token", reply)),
    ).toEqual({ unproven: "invalid" });
  });

  test.each(["signed", "run", "session", "agent", "workspace_revision"])(
    "isn't given to a request without %s",
    async (part) => {
      const { w, token } = await workspaceWithToken();
      await keysOf(w);
      const sent: Record<string, string> = { ...ASKED };
      delete sent[part];
      // A session belongs to a run: without one, the request has neither.
      if (part === "run") delete sent.session;
      expect(await access(token, sent)).not.toHaveProperty("signed");
    },
  );

  test("isn't given without SIGNING_SECRETS_KEY, or with one that doesn't open the key: the call is still answered", async () => {
    const { w, token } = await workspaceWithToken();
    await keysOf(w);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const [{ secret_sealed: sealed }] = await stored(w);
    for (const ring of ["", "too-short", NEXT_RING]) {
      vi.stubEnv("SIGNING_SECRETS_KEY", ring);
      expect(await access(token)).not.toHaveProperty("signed");
      expect(servedFeatures().includes("access.signed")).toBe(
        ring === NEXT_RING,
      );
    }
    expect(logged).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(sealed);
    // With the new key first and the old after it, what it sealed still opens.
    vi.stubEnv("SIGNING_SECRETS_KEY", `${NEXT_RING},${RING}`);
    expect(await access(token)).toHaveProperty("signed");
  });
});

describe("a workspace's signing key", () => {
  test("is made once, however many ask first", async () => {
    const w = await createWorkspace();
    const lists = await Promise.all(Array.from({ length: 6 }, () => keysOf(w)));
    expect(new Set(lists.map(({ keys }) => keys[0]!.publicKey)).size).toBe(1);
    expect(await stored(w)).toHaveLength(1);
  });

  test("is listed to a token that only reads, its private half to nobody", async () => {
    const w = await createWorkspace();
    const response = await listRoute(
      new NextRequest(`${origin}/api/v1/signing-keys`, {
        headers: { authorization: `Bearer ${await readerToken(w)}` },
      }),
      { params: Promise.resolve({}) },
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    const [row] = await stored(w);
    expect(text).toContain(row.public_key);
    expect(text).not.toContain(row.secret_sealed);
    expect(text).not.toMatch(/secret|sealed|private/i);
  });

  test("changes hands: the next key is listed first, signs once activated, and the old one never again", async () => {
    const { w, token } = await workspaceWithToken();
    const [old] = (await keysOf(w)).keys;
    const { keys } = await as(w, prepareSigningKey);
    expect(keys.map(({ state }) => state)).toEqual(["signing", "next"]);
    const next = keys[1]!;
    expect(await said(token, [old!.publicKey])).toMatchObject({
      answer: "clear",
    });
    expect((await activate(w, next.id)).keys).toMatchObject([
      { id: next.id, state: "signing" },
    ]);
    expect(await said(token, [next.publicKey])).toMatchObject({
      answer: "clear",
    });
    expect(await said(token, [old!.publicKey])).toEqual({
      unproven: "unpinned",
      key: next.fingerprint,
    });
    const [was] = await stored(w);
    expect(was).toMatchObject({ id: old!.id, secret_sealed: null });
    expect(was.retired_at).toBeInstanceOf(Date);
    // Neither comes back, and nothing is dated ahead.
    await rejects(activate(w, old!.id), "NOT_FOUND");
    await rejects(activate(w, next.id), "NOT_FOUND");
    await rejects(drop(w, next.id), "NOT_FOUND");
    for (const row of await stored(w))
      expect(row.activated_at.getTime()).toBeLessThanOrEqual(
        Date.now() + 1_000,
      );
  });

  test("a change that isn't one row of each is undone whole", async () => {
    const w = await createWorkspace();
    await keysOf(w);
    const next = (await as(w, prepareSigningKey)).keys[1]!;
    // The one that signs is gone: there is nothing to take over from.
    await admin.query(
      `UPDATE nodrail.workspace_signing_keys
       SET retired_at = now(), secret_sealed = NULL
       WHERE workspace_id = $1 AND activated_at IS NOT NULL`,
      [w.id],
    );
    const before = await stored(w);
    await rejects(activate(w, next.id), "BUSY");
    expect(await stored(w)).toEqual(before);
  });

  test("two people activating at once: one does, and one key signs", async () => {
    const w = await createWorkspace();
    await keysOf(w);
    const next = (await as(w, prepareSigningKey)).keys[1]!;
    const both = await Promise.allSettled([
      activate(w, next.id),
      activate(w, next.id),
    ]);
    expect(both.map(({ status }) => status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect((await keysOf(w)).keys).toMatchObject([{ id: next.id }]);
  });

  test("one next key at a time; dropped, it never signs", async () => {
    const w = await createWorkspace();
    const next = (await as(w, prepareSigningKey)).keys[1]!;
    await rejects(as(w, prepareSigningKey), "ALREADY_EXISTS");
    expect((await drop(w, next.id)).keys).toHaveLength(1);
    await rejects(activate(w, next.id), "NOT_FOUND");
    expect((await as(w, prepareSigningKey)).keys[1]!.id).not.toBe(next.id);
  });

  test("one the deployment can't open isn't activated", async () => {
    const w = await createWorkspace();
    const next = (await as(w, prepareSigningKey)).keys[1]!;
    vi.stubEnv("SIGNING_SECRETS_KEY", NEXT_RING);
    await rejects(activate(w, next.id), "INVALID_INPUT");
    expect((await keysOf(w)).keys.map(({ state }) => state)).toEqual([
      "signing",
      "next",
    ]);
  });

  test("another workspace's key is as if it weren't there", async () => {
    const w = await createWorkspace();
    const theirs = await createWorkspace();
    await keysOf(w);
    const next = (await as(theirs, prepareSigningKey)).keys[1]!;
    await rejects(activate(w, next.id), "NOT_FOUND");
    await rejects(drop(w, next.id), "NOT_FOUND");
    await rejects(activate(w, randomUUID()), "NOT_FOUND");
  });

  test("only an admin changes it", async () => {
    const w = await createWorkspace();
    const viewer = await addMember(w, "viewer");
    expect((await as(w, listSigningKeys, viewer)).keys).toHaveLength(1);
    await rejects(as(w, prepareSigningKey, viewer), "FORBIDDEN");
  });

  test("archiving the workspace retires every key and clears the private halves", async () => {
    const w = await createWorkspace();
    await as(w, prepareSigningKey);
    await withWorkspace(w.owner, w.id, (context) =>
      archiveWorkspace(context, "Test"),
    );
    const rows = await stored(w);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.secret_sealed).toBeNull();
      expect(row.retired_at).toBeInstanceOf(Date);
    }
  });

  test("a key asked for while the workspace is being archived isn't made", async () => {
    const w = await createWorkspace();
    let asked: Promise<unknown> | undefined;
    await withWorkspace(w.owner, w.id, async (context) => {
      await archiveWorkspace(context, "Test");
      asked = as(w, prepareSigningKey);
      // Time to make one, if it didn't wait for the archiving to commit.
      await Promise.race([
        asked.catch(() => undefined),
        new Promise((done) => setTimeout(done, 300)),
      ]);
    });
    await rejects(asked!, "NOT_FOUND");
    for (const row of await stored(w))
      expect(row.retired_at).toBeInstanceOf(Date);
  });

  test("each change is in Activity, without the key's private half", async () => {
    const w = await createWorkspace();
    const next = (await as(w, prepareSigningKey)).keys[1]!;
    await activate(w, next.id);
    await drop(w, (await as(w, prepareSigningKey)).keys[1]!.id);
    const events = await admin.query(
      `SELECT decision_code, payload_safe FROM nodrail.audit_events
       WHERE workspace_id = $1 AND decision_code LIKE 'signing_key_%'
       ORDER BY occurred_at`,
      [w.id],
    );
    expect(
      events.map((event: { decision_code: string }) => event.decision_code),
    ).toEqual([
      "signing_key_created",
      "signing_key_prepared",
      "signing_key_activated",
      "signing_key_prepared",
      "signing_key_dropped",
    ]);
    expect(JSON.stringify(events)).not.toMatch(/v2:/);
  });
});
