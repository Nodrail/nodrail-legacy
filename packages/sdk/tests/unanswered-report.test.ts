// The calls that went ahead while the control plane couldn't answer, told
// to it once it can: names, entry ids and a time alone, whatever host the
// call came from; kept in the queue until the control plane has them; and
// sent to none that doesn't take them.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { copilotEvents } from "../src/copilot-hook";
import {
  decisionDestination,
  decisionFolder,
} from "../src/decision-destination";
import { decisionSink } from "../src/decision-report";
import { sendDecisionQueue } from "../src/decision-sender";
import { reporterOf } from "../src/hook-reporting";
import { describedCall } from "../src/local-hook";
import {
  CONTROL_PLANE_FEATURES,
  RUN_UNANSWERED_FEATURE,
} from "../src/protocol";
import type { RunEvent } from "../src/runs";
import { batches, readStatus } from "../src/telemetry";
import {
  unansweredItem,
  unansweredRequests,
  type UnansweredRequest,
} from "../src/unanswered-report";
import { compilePolicies } from "../src/yaml";

type Unreachable = Extract<RunEvent, { type: "run.unreachable" }>;
const went = (more: Partial<Unreachable> = {}): Unreachable => ({
  type: "run.unreachable",
  step: "dev-1",
  agent: "private-agent",
  at: "2026-12-12T10:00:00.000Z",
  key: "claude-code:toolu_1",
  tool: "outbox",
  operation: "publish",
  entries: ["two-runs"],
  ...more,
});

describe("what is told of a call", () => {
  const SECRET = "marker5ecret";
  const text = `${SECRET} /private/${SECRET}/file --token ${SECRET}`;
  /** Every argument a tool reads, each holding the marker. */
  const input = {
    command: `./${SECRET}.sh --key ${text}`,
    file_path: `/work/${SECRET}.ts`,
    notebook_path: `/work/${SECRET}.ipynb`,
    path: `/work/${SECRET}`,
    paths: `/work/${SECRET}`,
    pattern: `${SECRET}*`,
    glob: `${SECRET}*`,
    url: `https://${SECRET}.example/${SECRET}?q=${SECRET}`,
    query: SECRET,
    content: text,
    old_string: text,
    new_string: text,
    old_str: text,
    new_str: text,
    file_text: text,
    prompt: text,
    description: text,
    message: text,
    subagent_type: SECRET,
    agent_type: SECRET,
    skill: SECRET,
    [SECRET]: SECRET,
  };
  const patch = `*** Begin Patch\n*** Add File: ${SECRET}.ts\n+${SECRET}\n*** End Patch\n`;

  const claude = [
    ..."Bash Write Edit MultiEdit Read NotebookEdit Grep Glob".split(" "),
    ..."WebFetch WebSearch Agent Task Skill TodoWrite".split(" "),
    ..."ExitPlanMode BashOutput KillShell SubagentHandback".split(" "),
    "mcp__GitHub.com__create pull.request",
    `mcp__${"s".repeat(90)}__${"t".repeat(200)}`,
    "Some Tool/v2",
  ];
  const codex = [
    ..."Bash apply_patch shell exec_command write_stdin".split(" "),
    ..."update_plan view_image spawn_agent wait_agent send_input".split(" "),
    "collaborationsend_message",
    "multi_agent_v1send_input",
    "mcp__outbox__publish",
  ];
  const copilot = [
    ..."bash powershell view create edit str_replace_editor rg".split(" "),
    ..."glob web_fetch task apply_patch report_intent".split(" "),
    "outbox-publish",
  ];

  const actionsOf = (host: string, name: string) => {
    const args =
      name === "apply_patch"
        ? { ...input, input: patch, command: patch }
        : input;
    const called =
      host === "copilot"
        ? copilotEvents(
            JSON.stringify({
              cwd: "/work",
              toolName: name,
              toolArgs: args,
              sessionId: SECRET,
              toolCallId: "call_1",
            }),
            ["outbox"],
          )
        : [JSON.stringify({ tool_name: name, tool_input: args })];
    // A call it can't read is refused: it never goes ahead.
    if (typeof called === "string") return [];
    return called
      .map((event) => JSON.parse(event) as Record<string, never>)
      .map((event) =>
        describedCall(
          event.tool_name!,
          event.tool_input!,
          { cwd: "/work" },
          {
            connections: null,
            host: host === "codex" ? "codex" : "claude-code",
          },
        ),
      )
      .filter((action) => typeof action !== "string");
  };

  test.each([
    ["claude-code", claude],
    ["codex", codex],
    ["copilot", copilot],
  ])("on %s, only names the server takes", (host, names) => {
    const seen = new Set<string>();
    for (const name of names)
      for (const { tool, operation } of actionsOf(host, name)) {
        seen.add(`${tool}.${operation}`);
        const item = unansweredItem(
          `feat/${SECRET}`,
          went({ agent: SECRET, step: SECRET, tool, operation }),
        );
        expect(JSON.stringify(item), name).not.toContain(SECRET);
        expect(item.call.tool, name).toMatch(/^[a-z0-9_-]{1,64}$/);
        expect(item.call.operation, name).toMatch(/^[a-z0-9_.-]{1,128}$/);
      }
    // Enough of them were read for this to say something.
    expect(seen.size).toBeGreaterThan(7);
  });

  test("a call has one digest however often it is told, and two calls have two", () => {
    const digest = (more?: Partial<Unreachable>, run = "r") =>
      unansweredItem(run, went(more)).call.digest;
    expect(digest()).toBe(digest());
    expect(digest({ key: "claude-code:toolu_2" })).not.toBe(digest());
    expect(digest({}, "other")).not.toBe(digest());
    // Without the host's id, calls alike in everything are still two.
    expect(digest({ key: undefined })).not.toBe(digest({ key: undefined }));
  });

  test("requests hold one run each, within the limits, losing none", () => {
    const items = Array.from({ length: 25 }, (_, index) =>
      unansweredItem(index % 2 ? "a" : "b", went({ key: `c:${index}` })),
    );
    const requests = unansweredRequests(items, { items: 5, bytes: 1_000 });
    for (const { calls } of requests) {
      expect(calls.length).toBeLessThanOrEqual(5);
      expect(JSON.stringify(calls).length).toBeLessThanOrEqual(1_002);
    }
    for (const run_ref of new Set(items.map((item) => item.run_ref)))
      expect(
        requests.flatMap((each) =>
          each.run_ref === run_ref ? each.calls : [],
        ),
      ).toEqual(
        items.flatMap((item) => (item.run_ref === run_ref ? [item.call] : [])),
      );
    // One that is past the limit alone still goes, alone.
    expect(unansweredRequests(items, { items: 5, bytes: 1 })).toHaveLength(25);
  });

  test("telemetry's own receiver is told nothing of it", () => {
    const told: string[] = [];
    const sink = {
      step: (_run: string, event: RunEvent) => void told.push(event.type),
    };
    const home = mkdtempSync(join(tmpdir(), "nodrail-unanswered-telemetry-"));
    remove.push(home);
    const telemetry = join(home, "telemetry.json");
    writeFileSync(
      telemetry,
      JSON.stringify({
        project: "p",
        traces: { endpoint: "http://127.0.0.1:9/v1/traces" },
      }),
    );
    const { report } = reporterOf(
      { values: { telemetry }, document: document(), paths: [] } as never,
      { home, env: {}, self: ["/nonexistent"], writeError: () => {} } as never,
      sink as never,
      { settings: null },
    );
    const spooled = () =>
      readdirSync(home, { recursive: true }).filter((name) =>
        String(name).endsWith("spool.jsonl"),
      );
    report!("r", went());
    expect(spooled()).toEqual([]);
    expect(told).toEqual(["run.unreachable"]);
    report!("r", {
      type: "step.started",
      step: "s",
      agent: "qa",
      at: went().at,
    });
    expect(spooled()).toHaveLength(1);
  });
});

/** Sets the clock on by `seconds`. */
function later(seconds: number) {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + seconds * 1000);
}

const remove: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of remove.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function document() {
  const result = compilePolicies([
    {
      name: "rules.yaml",
      text: "- rule: Edit\n  tool: files\n  operation: file.write\n  resource: { kind: file, match: any }\n  effect: allow\n",
    },
  ]);
  if (!result.ok) throw new Error("the test's rules don't compile");
  return result.document;
}

const env = {
  NODRAIL_CREDENTIAL: "ndr_000000000000_secret",
  NODRAIL_URL: "http://127.0.0.1:9",
};

function queue() {
  const home = mkdtempSync(join(tmpdir(), "nodrail-unanswered-"));
  remove.push(home);
  const file = join(home, "connect.json");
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
  const { binding } = decisionDestination(file, env);
  const folder = decisionFolder(home, file, binding);
  // The sender is run here, not woken.
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "sending"), "1");
  const sink = decisionSink({
    file,
    env,
    host: "claude-code",
    document: document(),
    self: ["/nonexistent"],
    warn: () => undefined,
    home,
  })!;
  return {
    folder,
    tell: (count: number, from = 0, run = "feat/a") => {
      for (let index = 0; index < count; index += 1)
        sink.step(
          run,
          went({
            key: `claude-code:t${from + index}`,
            at: new Date().toISOString(),
          }),
        );
    },
    write: (...lines: string[]) =>
      appendFileSync(join(folder, "spool.jsonl"), `${lines.join("\n")}\n`),
    step: () =>
      sink.step("feat/a", {
        type: "step.started",
        step: "s",
        agent: "qa",
        at: went().at,
      }),
    send: (plane: { send: typeof fetch }) =>
      sendDecisionQueue(folder, file, env, plane.send),
  };
}

const TAKES = [...CONTROL_PLANE_FEATURES, RUN_UNANSWERED_FEATURE];

/** A control plane that keeps each call once, as the server does. */
function controlPlane(
  features: string[] | null,
  answer?: (body: UnansweredRequest) => Response | null,
) {
  const kept = new Set<string>();
  const paths: string[] = [];
  const plane = {
    features,
    answer,
    kept,
    paths,
    send: (async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname.replace("/api/v1/runtime", "");
      paths.push(path);
      if (path === "/capabilities")
        return plane.features
          ? Response.json({ features: plane.features })
          : new Response("not found", { status: 404 });
      if (path !== "/runs/unanswered") return Response.json({ recorded: true });
      const body = JSON.parse(init.body as string) as UnansweredRequest;
      const other = plane.answer?.(body);
      if (other) return other;
      for (const { digest } of body.calls) kept.add(digest);
      return Response.json({ recorded: body.calls.length });
    }) as unknown as typeof fetch,
  };
  return plane;
}

describe("sending them", () => {
  test("each is sent once the control plane answers, and the queue is then empty", async () => {
    const { folder, tell, send } = queue();
    tell(3);
    await send({
      send: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    expect(readStatus(folder)).toMatchObject({ sent: 0, state: "degraded" });
    tell(1, 3);
    const plane = controlPlane(TAKES);
    await send(plane);
    expect(plane.kept.size).toBe(4);
    expect(readStatus(folder)).toMatchObject({ sent: 4, rejected: 0 });
    expect(batches(folder)).toEqual([]);
  });

  test("a lost answer sends them again, and they are kept once", async () => {
    const { tell, send, folder } = queue();
    tell(3);
    const plane = controlPlane(TAKES, (body) => {
      for (const { digest } of body.calls) plane.kept.add(digest);
      return new Response("gone", { status: 502 });
    });
    await send(plane);
    expect(batches(folder)).toHaveLength(1);
    plane.answer = undefined;
    later(31);
    await send(plane);
    expect(plane.kept.size).toBe(3);
    expect(readStatus(folder)).toMatchObject({ sent: 3 });
  });

  test.each([
    ["reads none of the newer features", [...CONTROL_PLANE_FEATURES]],
    ["has no capabilities route", null],
  ])("a control plane that %s is sent none", async (_label, features) => {
    const { tell, step, send, folder } = queue();
    tell(2);
    step();
    const plane = controlPlane(features as string[] | null);
    await send(plane);
    expect(plane.paths).not.toContain("/runs/unanswered");
    expect(plane.paths).toContain("/steps");
    expect(readStatus(folder)).toMatchObject({
      sent: 1,
      rejected: 0,
      unsupported: 2,
    });
    expect(batches(folder)).toEqual([]);
  });

  test("a line that can't be read is dropped and counted, and the rest go", async () => {
    const { tell, step, write, send, folder } = queue();
    tell(1);
    write("{not json", "null", '"text"', '{"type":"step"}', '{"type":"new"}');
    write('{"type":"outcome","key":"c:1","settlements":5}');
    tell(1, 1);
    step();
    const plane = controlPlane(TAKES);
    await send(plane);
    expect(plane.kept.size).toBe(2);
    expect(plane.paths).toContain("/steps");
    expect(readStatus(folder)).toMatchObject({
      sent: 3,
      rejected: 6,
      lastRejection: "UNREADABLE",
    });
    expect(readStatus(folder)?.error).toBeUndefined();
    expect(batches(folder)).toEqual([]);
  });

  test.each([
    ["a time with an offset", { at: "2026-12-12T10:00:00+20:00" }],
    ["a time that isn't one", { at: "2026-02-31T10:00:00.000Z" }],
    ["a command for a tool", { tool: "git push" }],
    ["an operation that isn't a name", { operation: "a\nb" }],
    ["entries that aren't ids", { entries: ["src/secret.ts"] }],
    ["no entries", { entries: undefined }],
    ["a digest that isn't one", { digest: "toolu_1" }],
  ])(
    "one with %s, which the server never takes, is dropped alone",
    async (_label, wrong) => {
      const { tell, write, send, folder } = queue();
      tell(2);
      const { run_ref, call } = unansweredItem("feat/a", went({ key: "c:x" }));
      write(
        JSON.stringify({
          type: "unanswered",
          item: { run_ref, call: { ...call, ...wrong } },
        }),
      );
      const plane = controlPlane(TAKES);
      await send(plane);
      expect(plane.kept.size).toBe(2);
      expect(readStatus(folder)).toMatchObject({
        sent: 2,
        rejected: 1,
        lastRejection: "INVALID_INPUT",
      });
      expect(batches(folder)).toEqual([]);
    },
  );

  test("ones the server keeps failing on hold up nothing behind them, rest between tries, and are dropped after a day", async () => {
    const { tell, step, send, folder } = queue();
    const failing = unansweredItem("feat/a", went()).run_ref;
    const plane = controlPlane(TAKES, ({ run_ref }) =>
      run_ref === failing ? new Response("broken", { status: 503 }) : null,
    );
    tell(2);
    tell(1, 2, "feat/b");
    await send(plane);
    // The other run's went; the failing ones wait on their own.
    expect(plane.kept.size).toBe(1);
    const failed = readStatus(folder);
    expect(failed).toMatchObject({
      sent: 1,
      rejected: 0,
      retrying: { error: "HTTP_503" },
    });
    expect(failed?.retryAfter).toBeUndefined();
    expect(failed?.rejectedAt).toBeUndefined();

    const tries = () =>
      plane.paths.filter((path) => path === "/runs/unanswered").length;
    const before = tries();
    step();
    await send(plane);
    expect(plane.paths.at(-1)).toBe("/steps");
    expect(tries()).toBe(before);
    later(31);
    await send(plane);
    expect(tries()).toBe(before + 1);
    expect(batches(folder)).toHaveLength(1);

    later(25 * 3_600);
    await send(plane);
    expect(batches(folder)).toEqual([]);
    const dropped = readStatus(folder);
    expect(dropped).toMatchObject({
      sent: 2,
      rejected: 2,
      lastRejection: "HTTP_503",
      rejectedAt: dropped?.at,
    });
    expect(dropped?.retrying).toBeUndefined();
  });

  test("one upgraded during the outage is asked again, and gets them", async () => {
    const { tell, step, send } = queue();
    const plane = controlPlane([...CONTROL_PLANE_FEATURES]);
    step();
    await send(plane);
    plane.features = TAKES;
    tell(2);
    await send(plane);
    expect(plane.kept.size).toBe(2);
  });

  test.each([
    [
      "refused outright",
      () =>
        Response.json({ error: { code: "INVALID_INPUT" } }, { status: 422 }),
      { sent: 1, rejected: 3, lastRejection: "INVALID_INPUT" },
    ],
    [
      "past the day's room",
      () => Response.json({ recorded: 1 }),
      { sent: 2, rejected: 2, lastRejection: "LIMIT_REACHED" },
    ],
    [
      "answered with nonsense",
      () => Response.json([]),
      { sent: 1, rejected: 0, unknown: 3 },
    ],
  ])(
    "ones %s are counted, never sent again, and hold up nothing",
    async (_label, answer, counts) => {
      const { folder, tell, step, send } = queue();
      tell(3);
      step();
      const plane = controlPlane(TAKES, answer);
      await send(plane);
      expect(plane.paths).toContain("/steps");
      expect(readStatus(folder)).toMatchObject(counts);
      expect(readStatus(folder)?.error).toBeUndefined();
      expect(batches(folder)).toEqual([]);
      expect(existsSync(join(folder, "spool.jsonl"))).toBe(false);
    },
  );
});
