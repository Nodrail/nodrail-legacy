// A gate on a saved query in a connected project: the control plane's count
// decides it. This machine's ledger never adds to it or stands in for it, so
// with no count the gate holds and says why; and the question names only the
// pinned requirement and the run's key, never the call.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { hookCommand } from "../src/hook-command.ts";
import { QUERY_TIMEOUT_MS } from "../src/hook-history-remote.ts";
import { record } from "../src/ledger.ts";
import { GATE_QUERY_FEATURE, STEP_KEYS_FEATURE } from "../src/protocol.ts";
import { compilePolicies } from "../src/yaml.ts";
import { homeAt } from "./run-cli.ts";
import { hookAnswer } from "./support/hook-answers.ts";
import {
  HOOK_DESTINATION,
  writeHookConnection,
} from "./support/hook-connection.ts";

const RULES = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: [env:ISSUE], share: cloud }
- queries:
    shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
- rule: Commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- gate: Shipped before a push
  id: shipped-push
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue }
`;
/** A run limit that goes ahead unanswered, beside the same gate. */
const UNREACHABLE = `${RULES.replace("version: 10", "version: 11")}- run_limit: Two runs
  id: two-runs
  max_active_runs: 2
  across: environment
  unreachable: allow
`;

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const remove of cleanup.splice(0).reverse()) remove();
});

/** The requirement a question names, as the control plane says it back. */
const askedOf = (url: URL) => ({
  policy_digest: url.searchParams.get("policy_digest"),
  gate: url.searchParams.get("gate"),
  requirement: Number(url.searchParams.get("requirement")),
  value: url.searchParams.get("value"),
});
const answered = (body: object) => (url: URL) =>
  Response.json({ asked: askedOf(url), ...body });
const counted = (count: number, uncounted = 0) =>
  answered({ values: { count }, uncounted });
const apiError = (status: number, code: string, message?: string) => () =>
  Response.json(
    { error: { code, request_id: "r", ...(message ? { message } : {}) } },
    { status },
  );
const refused = () => {
  throw new TypeError("fetch failed", {
    cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
  });
};

/** A connected project whose control plane answers counts with `count`. */
function setup(
  count: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  {
    policy = RULES,
    enforce = "on" as "on" | "watch",
    issue = "ENG-1" as string | null,
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-connected-query-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  cleanup.push(homeAt(root));
  const digest = createHash("sha256").update(policy).digest("hex");
  const asked: URL[] = [];
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    sent.push(`${url}${JSON.stringify(init?.body ?? "")}`);
    if (url.pathname.endsWith("/runtime/policy"))
      return Response.json({ source: { text: policy, digest } });
    if (url.pathname.endsWith("/runtime/access"))
      return Response.json({
        agent: "main",
        paused: false,
        workspace: "example",
        environment: "dev",
        project_id: null,
      });
    if (!url.pathname.endsWith("/runtime/queries/status"))
      throw new Error(`Unexpected request: ${url.pathname}`);
    asked.push(url);
    return count(url, init);
  });
  const file = writeHookConnection(root, policy, enforce);
  const rules = join(root, "rules.yaml");
  writeFileSync(rules, policy);
  writeFileSync(join(root, "detached-sender.test.mjs"), "");
  const compiled = compilePolicies([{ name: "rules.yaml", text: policy }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  const ledger = join(root, "runs");
  const env: Record<string, string> = {
    NODRAIL_LEDGER: ledger,
    NODRAIL_RUN: "this-run",
    HOST_TOKEN: "test-token",
    NODRAIL_URL: HOOK_DESTINATION.url,
    ...(issue ? { ISSUE: issue } : {}),
  };
  let calls = 0;
  const run = async (command: string) => {
    calls += 1;
    let stdout = "";
    await hookCommand(
      { values: { connect: file }, now: new Date(), paths: [rules] },
      {
        env,
        self: [join(root, "detached-sender.test.mjs")],
        readStdin: async () =>
          JSON.stringify({
            tool_name: "Bash",
            tool_input: { command },
            session_id: "s1",
            tool_use_id: `t${calls}`,
            cwd: root,
            hook_event_name: "PreToolUse",
          }),
        write: (text) => {
          stdout += text;
        },
        writeError: () => {},
      },
      async () => ({ document: compiled.document, policyDigest: digest }),
    );
    const answer = stdout ? hookAnswer(stdout) : null;
    return {
      denied: answer?.permissionDecision === "deny",
      reason: answer?.permissionDecisionReason ?? "",
    };
  };
  return { run, asked, sent, ledger, digest, env };
}

/** The reviewer's ship for ENG-1, in this machine's ledger only. */
function shippedHere(ledger: string) {
  const at = new Date(Date.now() - 60_000).toISOString();
  const step = { step: "r1", agent: "reviewer", at };
  record(ledger, "earlier", {
    type: "run.key",
    at,
    name: "issue",
    value: "ENG-1",
    source: "env:ISSUE",
  });
  record(ledger, "earlier", { type: "step.started", ...step });
  record(ledger, "earlier", {
    type: "step.finished",
    ...step,
    verdict: "ship",
    findings: [],
    usage: {},
  });
}

describe("the control plane's count decides", () => {
  test("met by steps of other machines, from the run's first call", async () => {
    const { run, asked, digest } = setup(counted(1));
    expect(await run("git push origin main")).toEqual({
      denied: false,
      reason: "",
    });
    expect(asked).toHaveLength(1);
    expect(Object.fromEntries(asked[0]!.searchParams)).toEqual({
      policy_digest: digest,
      workspace_revision: "a".repeat(64),
      gate: "shipped-push",
      requirement: "0",
      value: "ENG-1",
    });
  });

  test("unmet at zero, whatever this machine's ledger holds", async () => {
    const { run, ledger } = setup(counted(0));
    shippedHere(ledger);
    const { denied, reason } = await run("git push");
    expect(denied).toBe(true);
    expect(reason).toContain("shipped for issue ENG-1 has count 0");
    expect(reason).toContain("a few seconds to reach the control plane");
    expect(reason).toContain("--key issue=ENG-1 --source cloud");
  });

  test("asked again for each call: no answer is kept", async () => {
    let count = 1;
    const { run, asked } = setup((url) => counted(count)(url));
    expect((await run("git push")).denied).toBe(false);
    count = 0;
    expect((await run("git push")).denied).toBe(true);
    expect(asked).toHaveLength(2);
  });

  test("asked only for a call the gate covers, in a chain of commands too", async () => {
    const { run, asked } = setup(counted(0));
    expect((await run("git status")).denied).toBe(false);
    expect(asked).toHaveLength(0);
    expect((await run("git add . && git push")).denied).toBe(true);
    expect(asked).toHaveLength(1);
  });

  test("nothing of the command is sent with the question", async () => {
    const { run, asked } = setup(counted(1));
    await run("git push https://example.test/private-words main");
    expect(asked).toHaveLength(1);
    expect(String(asked[0])).not.toMatch(/git|private-words|example\.test/);
  });

  test("a run with no value of the key is unmet, and nothing is asked", async () => {
    const { run, asked } = setup(counted(9), { issue: null });
    const { denied, reason } = await run("git push");
    expect(denied).toBe(true);
    expect(reason).toContain("this run has no issue");
    expect(asked).toHaveLength(0);
  });
});

/** Two gates, each on its own query: one by the run's key, one by none. */
const TWO = `${RULES.replace(
  "since: 7d }\n",
  "since: 7d }\n    tested: { agent: qa, where: { verdict: ok }, since: 1d }\n",
)}- gate: Tested before a deploy
  id: tested-deploy
  command: { prefix: ./deploy }
  requires:
    - { query: shipped, per: key.issue, where: { count: { min: 2 } } }
    - { query: tested }
`;

describe("each gate reads the count of its own query", () => {
  /** The counts by query, whichever gate asks. */
  const plane = (shipped: number, tested: number) => (url: URL) =>
    counted(url.searchParams.has("value") ? shipped : tested)(url);
  const named = (asked: URL[]) =>
    asked.map(({ searchParams: of }) =>
      [of.get("gate"), of.get("requirement"), of.get("value")].join(" "),
    );

  test("asked by the gate and the requirement that declare it", async () => {
    const { run, asked } = setup(plane(1, 0), { policy: TWO });
    expect((await run("git push")).denied).toBe(false);
    expect(named(asked)).toEqual(["shipped-push 0 ENG-1"]);
    asked.length = 0;
    const { denied, reason } = await run("./deploy now");
    expect(denied).toBe(true);
    // The first gate that reads a query names it; the count is the same.
    expect(named(asked).sort()).toEqual([
      "shipped-push 0 ENG-1",
      "tested-deploy 1 ",
    ]);
    expect(reason).toContain("shipped for issue ENG-1 has count 1");
  });

  test("a high count of one never meets the other", async () => {
    const tested = setup(plane(0, 9), { policy: TWO });
    expect((await tested.run("git push")).denied).toBe(true);
    expect((await tested.run("./deploy")).denied).toBe(true);
    const shipped = setup(plane(9, 0), { policy: TWO });
    expect((await shipped.run("git push")).denied).toBe(false);
    const { denied, reason } = await shipped.run("./deploy");
    expect(denied).toBe(true);
    expect(reason).toContain("tested has count 0");
    expect((await shipped.run("git push && ./deploy")).denied).toBe(true);
    const both = setup(plane(2, 1), { policy: TWO });
    expect((await both.run("git push && ./deploy")).denied).toBe(false);
    expect(named(both.asked).sort()).toEqual([
      "shipped-push 0 ENG-1",
      "tested-deploy 1 ",
    ]);
  });

  test("a key that changed after it was asked has no count", async () => {
    const { run, asked, env } = setup((url) => {
      env.ISSUE = "ENG-2";
      return counted(9)(url);
    });
    const { denied, reason } = await run("git push");
    expect(named(asked)).toEqual(["shipped-push 0 ENG-1"]);
    expect(denied).toBe(true);
    expect(reason).toContain("wasn't asked about it; retry");
  });
});

describe("how the count is asked", () => {
  /** A real server, for what only a connection does. */
  async function server(answer: RequestListener) {
    const http = createServer(answer);
    await new Promise<void>((ready) => http.listen(0, "127.0.0.1", ready));
    cleanup.push(() => {
      http.closeAllConnections();
      http.close();
    });
    return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  }
  const real = fetch;
  const via = (base: string) => async (url: URL, init?: RequestInit) => {
    const response = await real(`${base}${url.pathname}${url.search}`, init);
    // A collection between the headers and the body takes fetch's own limit.
    for (let pass = 0; pass < 3; pass += 1) {
      await new Promise((next) => setImmediate(next));
      collect();
    }
    return response;
  };

  test("never from a cache", async () => {
    let cache: unknown;
    const { run } = setup((url, init) => {
      cache = init?.cache;
      return counted(1)(url);
    });
    await run("git push");
    expect(cache).toBe("no-store");
  });

  test("never from where the control plane sends it on to", async () => {
    const paths: string[] = [];
    const base = await server((request, response) => {
      const url = new URL(request.url!, "http://here");
      paths.push(url.pathname);
      if (url.pathname !== "/met")
        return void response
          .writeHead(307, { location: `/met${url.search}` })
          .end();
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ asked: askedOf(url), values: { count: 9 } }));
    });
    const { run } = setup(via(base));
    expect((await run("git push")).denied).toBe(true);
    expect(paths).toEqual(["/api/v1/runtime/queries/status"]);
  });

  test.each([
    ["no answer", () => {}],
    [
      "an answer that never ends",
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"values":');
      },
    ],
  ] as [string, RequestListener][])(
    "within its own time: %s",
    async (_name, answer) => {
      const { run } = setup(via(await server(answer)));
      const began = performance.now();
      expect((await run("git push")).reason).toContain("shipped can't be read");
      const took = performance.now() - began;
      expect(took).toBeGreaterThan(QUERY_TIMEOUT_MS - 100);
      expect(took).toBeLessThan(QUERY_TIMEOUT_MS + 3_000);
    },
    15_000,
  );
});

describe("with no count the gate holds, and says why", () => {
  test("a query on a fixed value of a key, where steps have none of their own", async () => {
    const policy = RULES.replace(
      "agent: reviewer, where",
      "agent: reviewer, keys: { issue: ENG-1 }, where",
    ).replace(", per: key.issue", "");
    const older = setup(answered({ values: { count: 5 } }), { policy });
    expect((await older.run("git push")).reason).toContain(
      `it doesn't list ${STEP_KEYS_FEATURE}`,
    );
    const { run } = setup(counted(1), { policy });
    expect((await run("git push")).denied).toBe(false);
  });

  test.each([
    ["no connection", refused, "didn't answer (no connection)"],
    [
      "a server error",
      () => new Response("down", { status: 503 }),
      "didn't answer (HTTP 503)",
    ],
    [
      "a server without the feature",
      () => new Response("<html>not found</html>", { status: 404 }),
      `it doesn't list ${GATE_QUERY_FEATURE}`,
    ],
    [
      "a server that counts a step for its run's key",
      answered({ values: { count: 5 } }),
      `it doesn't list ${STEP_KEYS_FEATURE}`,
    ],
    [
      "a requirement it doesn't have",
      apiError(404, "NOT_FOUND"),
      "no such requirement for this project's locked policy",
    ],
    [
      "a refused credential",
      apiError(401, "UNAUTHENTICATED"),
      "refused this machine's credential",
    ],
    [
      "its own words",
      apiError(409, "RULE_CHANGED", "Another project owns it."),
      "Another project owns it.",
    ],
    [
      "too many steps",
      answered({ values: null, problem: "too_many_steps" }),
      "matches more steps than the control plane counts",
    ],
    [
      "a count out of time",
      answered({ values: null, problem: "timeout" }),
      "couldn't count it in time",
    ],
    [
      "a problem it doesn't know",
      answered({ values: null, problem: "new" }),
      "the control plane couldn't count it",
    ],
    [
      "an answer of another shape",
      answered({ count: 5 }),
      "answer couldn't be read",
    ],
    [
      "a count beside a problem",
      answered({ values: { count: 5 }, problem: "timeout" }),
      "answer couldn't be read",
    ],
    [
      "a count that doesn't say what it is of",
      () => Response.json({ values: { count: 5 } }),
      "answer couldn't be read",
    ],
    ...(
      [
        ["policy", { policy_digest: "f".repeat(64) }],
        ["gate", { gate: "another" }],
        ["requirement", { requirement: 1 }],
        ["value of the key", { value: "ENG-2" }],
        ["requirement with no key", { value: null }],
      ] as const
    ).map(
      ([what, other]) =>
        [
          `a count of another ${what}`,
          (url: URL) =>
            Response.json({
              asked: { ...askedOf(url), ...other },
              values: { count: 5 },
            }),
          "answered another question",
        ] as [string, (url: URL) => Response, string],
    ),
  ])("%s", async (_name, answer, words) => {
    const { run, ledger } = setup(answer);
    // Met here, so a fallback to this machine's ledger would let it through.
    shippedHere(ledger);
    const { denied, reason } = await run("git push");
    expect(denied).toBe(true);
    expect(reason).toContain("shipped can't be read");
    expect(reason).toContain(words);
  });

  test("steps of the key's runs that count for none are said", async () => {
    const { run } = setup(counted(0, 2));
    expect((await run("git push")).reason).toContain(
      "2 steps of this issue's runs aren't counted",
    );
  });

  test("steps to do again after a refused report are said", async () => {
    const { run } = setup(
      answered({ values: { count: 0 }, uncounted: 0, unrecorded: 1 }),
    );
    const { denied, reason } = await run("git push");
    expect(denied).toBe(true);
    expect(reason).toContain(
      "1 step isn't counted because the control plane refused a report of this issue's runs",
    );
    expect(reason).toContain("have the work reviewed again");
  });

  test("an answer without the measure is no count", async () => {
    const { run } = setup(answered({ values: {} }));
    expect((await run("git push")).denied).toBe(true);
  });

  test("an entry marked unreachable: allow doesn't open it", async () => {
    const { run, ledger } = setup(refused, { policy: UNREACHABLE });
    shippedHere(ledger);
    expect((await run("git push")).reason).toContain("shipped can't be read");
  });

  test("in audit mode the call goes ahead", async () => {
    const { run, asked } = setup(refused, { enforce: "watch" });
    expect((await run("git push")).denied).toBe(false);
    expect(asked).toHaveLength(1);
  });
});
