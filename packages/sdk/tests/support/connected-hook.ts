// A connected clone and its hook, run in-process, with a stand-in for the
// control plane that counts calls as the real one does.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";
import { hookCommand } from "../../src/hook-command.ts";
import { readRun, readWholeRun } from "../../src/ledger.ts";
import { compilePolicies } from "../../src/yaml.ts";
import { reachFile } from "../../src/hook-unreachable.ts";
import { hostRef, signAnswer, signedRunRef } from "../../src/signed-answer.ts";
import { homeAt } from "../run-cli.ts";
import { HOOK_DESTINATION, writeHookConnection } from "./hook-connection.ts";
import type { KeyPair } from "./signing-key.ts";

export const limit = (fields = "", id = "heavy") => `- run_limit: Limit ${id}
  id: ${id}
  max_active_runs: 1
  count: calls
  command: { prefix: ./heavy.sh }
${fields}`;
export const POLICY = (...limits: string[]) => `- required_engine_version: 13
- rule: Run commands
  tool: shell
  operation: command.run
  resource: { kind: command, match: any }
  effect: allow
- rule: Never the live database
  tool: shell
  operation: command.run
  resource: { kind: command, match: exact, value: ./heavy.sh --live }
  effect: deny
${limits.join("")}`;
export const MACHINE = limit("  across: machine\n", "here");

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const remove of cleanup.splice(0).reverse()) remove();
});

export type Server = {
  /** A control plane from before it counted calls: silent about them. */
  old?: boolean;
  /** Counts the call, then loses the answer; or doesn't answer at all. */
  lost?: boolean;
  down?: boolean;
  paused?: boolean;
  /** The run was stopped. */
  stopped?: boolean;
  /** How many of the next access checks find another admission in the way. */
  busy?: number;
  /** Signs its answers, if asked, as a control plane with this key does. */
  signs?: KeyPair;
  /** What the signed answer says otherwise than it should. */
  signsAs?: Partial<Parameters<typeof signAnswer>[0]>;
  /** Said as of any other change: a 503, to calls no limit counts too. */
  busyPlainly?: boolean;
  /** The machine asked too often in a minute. */
  tooMany?: boolean;
  /** The call has no value for the limit's `per`, which says missing: deny. */
  missing?: boolean;
  /** How long each answer takes, in milliseconds. */
  slow?: number;
  /** When a call's lease ends, as the server says it; null: it doesn't say. */
  retryAfter?: number | null;
  /** Runs before each access check is answered, told how many there were. */
  onAsk?: (asked: number) => void;
  /** The places held: each call's key. */
  held: Set<string>;
  /** Each access check's query. */
  asked: Record<string, string>[];
};

const refused = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    }),
  });

/** One slot, taken by each call's key, as the control plane keeps it. */
function count(state: Server, sent: Record<string, string>) {
  if (sent.ended === "call") state.held.delete(sent.call!);
  if (sent.ended === "turn" || sent.ended === "session") state.held.clear();
  const ids = sent.calls?.split(",").filter(Boolean) ?? [];
  if (!ids.length) return sent.calls === undefined ? {} : { calls_counted: [] };
  if (state.missing)
    return {
      run_limit: {
        id: ids[0],
        max: 1,
        active: 0,
        across: "project",
        count: "calls",
        per: "key.ticket",
        missing_value: true,
      },
    };
  if (state.held.size && !state.held.has(sent.call!))
    return {
      run_limit: {
        id: ids[0],
        max: 1,
        active: 1,
        across: "project",
        count: "calls",
        holder: { run: "feat/a", idle_seconds: 5, expires_in_seconds: 500 },
        ...(state.retryAfter === null
          ? {}
          : { retry_after: { seconds: state.retryAfter ?? 500, lease: true } }),
      },
    };
  state.held.add(sent.call!);
  return { run_limit: null, calls_counted: ids };
}

/** An answer that takes `ms`, unless the request is given up first. */
const answering = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

/** As the control plane says it of a call a limit counts, or of another. */
const busy = (plainly?: boolean) =>
  plainly
    ? Response.json({ error: { code: "BUSY" } }, { status: 503 })
    : Response.json(
        { error: { code: "LIMIT_BUSY", message: "Counted elsewhere. Retry." } },
        { status: 409 },
      );

/** What the access check answers, or how it fails. */
async function accessAnswer(
  state: Server,
  sent: Record<string, string>,
  signal?: AbortSignal | null,
) {
  state.asked.push(sent);
  state.onAsk?.(state.asked.length);
  if (state.down) throw refused();
  if (state.slow) await answering(state.slow, signal);
  if (state.tooMany)
    return Response.json({ error: { code: "RATE_LIMITED" } }, { status: 429 });
  if (state.busy && (sent.calls || state.busyPlainly)) {
    state.busy -= 1;
    return busy(state.busyPlainly);
  }
  const silent = state.old || state.paused || state.stopped;
  const counted = silent ? {} : count(state, sent);
  if (state.lost && sent.calls) throw refused();
  return Response.json({
    agent: "main",
    paused: !!state.paused,
    workspace: "example",
    environment: "dev",
    project_id: null,
    ...(state.stopped ? { run_stopped: STOP } : {}),
    run_limit: null,
    ...counted,
    ...signedFor(state, sent),
  });
}

/** The answer signed, for a check that asks it: about what was sent. */
function signedFor(state: Server, sent: Record<string, string>) {
  if (!state.signs || sent.signed !== "1") return {};
  const said = {
    workspace: "example",
    environment: "dev",
    project: sent.project ?? null,
    host: hostRef("test-token"),
    run: signedRunRef(sent.run!),
    session: sent.session!,
    agent: sent.agent!,
    policy: sent.policy_digest!,
    revision: sent.workspace_revision!,
    answer: "clear" as const,
    at: new Date(),
    ...(state.paused ? { answer: "paused" as const } : {}),
    ...(state.stopped ? { answer: "stopped" as const } : {}),
    ...state.signsAs,
  };
  return { signed: signAnswer(said, state.signs) };
}

const STOP = { at: "2026-12-12T00:00:00Z", reason: "enough", by: "person" };

const controlPlane = (state: Server, policy: string) =>
  vi.fn(async (url: string, init?: RequestInit) => {
    if (state.down) throw refused();
    const { pathname, searchParams } = new URL(url);
    if (state.slow && !pathname.endsWith("/runtime/access"))
      await answering(state.slow, init?.signal);
    if (pathname.endsWith("/runtime/policy"))
      return Response.json({
        source: {
          text: policy,
          digest: createHash("sha256").update(policy).digest("hex"),
        },
      });
    if (!pathname.endsWith("/runtime/access")) return Response.json({});
    return accessAnswer(state, Object.fromEntries(searchParams), init?.signal);
  });

export type Event = Record<string, unknown>;

/** A connected clone and its hook, run in-process on `host`'s events. */
export function connected(
  policy: string,
  {
    host,
    enforce = "on",
    pins,
  }: {
    host?: string;
    enforce?: "on" | "watch";
    pins?: readonly string[];
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-shared-calls-"));
  cleanup.push(() =>
    rmSync(root, { recursive: true, force: true, maxRetries: 20 }),
  );
  cleanup.push(homeAt(root));
  const repo = join(root, "app");
  mkdirSync(repo);
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["remote", "add", "origin", "git@github.com:acme/app.git"], {
    cwd: repo,
  });
  const file = writeHookConnection(repo, policy, enforce, pins);
  const rules = join(repo, "rules.yaml");
  writeFileSync(rules, policy);
  const sender = join(root, "detached-sender.test.mjs");
  writeFileSync(sender, "");
  const compiled = compilePolicies([{ name: "rules.yaml", text: policy }]);
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
  let { document } = compiled;
  const state: Server = { held: new Set(), asked: [] };
  vi.stubGlobal("fetch", controlPlane(state, policy));
  const ledger = join(root, "runs");
  const env = {
    HOME: root,
    NODRAIL_LEDGER: ledger,
    NODRAIL_RUN: "shared",
    HOST_TOKEN: "test-token",
    NODRAIL_URL: HOOK_DESTINATION.url,
  };
  const send = async (event: Event) => {
    let stdout = "";
    let stderr = "";
    const code = await hookCommand(
      { values: { connect: file, host }, now: new Date(), paths: [rules] },
      {
        env,
        self: [sender],
        readStdin: async () => JSON.stringify({ cwd: repo, ...event }),
        write: (text) => {
          stdout += text;
        },
        writeError: (text) => {
          stderr += text;
        },
      },
      async () => ({
        document,
        policyDigest: createHash("sha256").update(policy).digest("hex"),
      }),
    );
    return { code, stdout, stderr, denied: stdout.includes('"deny"') };
  };
  /** A shell call starting in a session, or ending in its outcome. */
  const shell = (id: string, command = "./heavy.sh", event: Event = {}) =>
    send({
      hook_event_name: "PreToolUse",
      session_id: "s1",
      tool_use_id: id,
      tool_name: "Bash",
      tool_input: { command },
      ...event,
    });
  const outcome = (id: string, command?: string, event: Event = {}) =>
    shell(id, command, { hook_event_name: "PostToolUse", ...event });
  const last = () => state.asked.at(-1)!;
  return {
    state,
    send,
    shell,
    outcome,
    last,
    /** Another policy is applied here. */
    apply: (next: string) => {
      const applied = compilePolicies([{ name: "rules.yaml", text: next }]);
      if (!applied.ok) throw new Error(JSON.stringify(applied.issues));
      document = applied.document;
    },
    /** What the hook keeps for when the control plane can't answer. */
    reach: reachFile(root, HOOK_DESTINATION.url),
    /** The folder of the run's ledger. */
    ledger,
    events: () => readRun(ledger, "shared"),
    waits: () =>
      readWholeRun(ledger, "shared").filter(
        ({ type }) => type === "run.waited",
      ),
  };
}
