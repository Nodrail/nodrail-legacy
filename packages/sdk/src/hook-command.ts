import { homedir } from "node:os";
import nodePath from "node:path";
import { recordPolicyCheck } from "./hook-policy-status.ts";
import { spoolFolder } from "./telemetry.ts";
import { hookCredential } from "./hook-credential.ts";
import { allowQuietly, nonEmptyText } from "./actions.ts";
import { readHookConnection, type HookConnection } from "./hook-connection.ts";
import { loadHookPolicy, type HookPolicy } from "./hook-policy.ts";
import {
  answer,
  decideForHost,
  hostEvent,
  hookRefusal,
  isOutcome,
  type HostEvent,
} from "./hook-host-event.ts";
import { evaluateHook, hookOptions } from "./hook-evaluate.ts";
import { hookIsStep } from "./hook-guard.ts";
import { hostName, reporterOf, sessionOf, sinkOf } from "./hook-reporting.ts";
import { parseEvent, toolIntegrity } from "./local-hook.ts";
import { keysOf, type PolicyDocument } from "./policies.ts";
import { placeCall, realPath, type Environment } from "./run-key.ts";
import { hookGuards, type Guards } from "./hook-setup.ts";
import { runOutcome } from "./run-hook.ts";
import { settleTouches } from "./hook-touches.ts";
import { accessChecks } from "./hook-access.ts";
import { endDispatch } from "./end-counted.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import { controlPlaneOrigin } from "./hook-credential.ts";
import { recordWatchFailure } from "./watch-audit.ts";

/**
 * `nodrail-policy hook`: one host's tool call on stdin, judged by the rules,
 * answered in the host's own shape. Claude Code and Codex send the same
 * event; Copilot's is read as the Claude Code calls it is.
 */

export type HookRun = {
  values: {
    agent?: string;
    installation?: string;
    unmatched?: string;
    "protect-list"?: string;
    connections?: string;
    telemetry?: string;
    /** `{ url, credential }`: record each decision and outcome in Nodrail. */
    report?: string;
    connect?: string;
    "legacy-connect"?: boolean;
    host?: string;
    /** `{ url, workspace_revision }` for externally verified evidence; token from NODRAIL_TOKEN. */
    evidence?: string;
  };
  document: PolicyDocument;
  /** The declared id of each rule and gate compiled under another. */
  declared?: ReadonlyMap<string, string>;
  policyDigest?: string | null;
  now: Date;
  paths: string[];
};

export type HookIo = {
  /** COPILOT_HOOK_DEPTH says Copilot runs this hook. */
  env?: Record<string, string | undefined>;
  readStdin(): Promise<string>;
  write(text: string): void;
  writeError(text: string): void;
  self?: readonly string[];
  /** The folder the host runs its hooks in: the session's. */
  cwd?: string;
  home?: string;
  fetch?: typeof fetch;
};

type RepositoryPolicy = {
  document: PolicyDocument;
  declared?: ReadonlyMap<string, string>;
  policyDigest: string | null;
};
type LoadRepositoryPolicy = () => Promise<RepositoryPolicy | null>;

const emptyPolicy: PolicyDocument = { version: 1, rules: [] };

/**
 * The repository's policy for settling an outcome, so its events carry the
 * run's shared keys as its decisions did; none when it can't be read: an
 * outcome is still settled, from the ledger alone.
 */
async function outcomePolicy(local: LoadRepositoryPolicy) {
  try {
    return (await local())?.document ?? emptyPolicy;
  } catch {
    return emptyPolicy;
  }
}

async function watchFailure(
  run: Omit<HookRun, "document">,
  io: HookIo,
  failure: {
    event: HostEvent;
    guards: Guards;
    reason: string;
    block?: boolean;
  },
) {
  const { event, guards, reason } = failure;
  recordWatchFailure({
    file: run.values.connect!,
    home: io.home,
    host: event.copilot ? "copilot" : hostName(run.values.host),
    stdin: event.step ?? event.stdin,
    now: run.now,
    reason,
    warn: (text) => io.writeError(text),
  });
  if (failure.block) {
    const refusal = hookRefusal(event, reason);
    return answer(io, { ...refusal, stderr: refusal.stderr || reason });
  }
  const base = hookOptions({ ...run, document: emptyPolicy }, guards);
  const result = event.step
    ? allowQuietly
    : await decideForHost(
        event,
        guards.connections,
        async (stdin) => () => toolIntegrity(stdin, base) ?? allowQuietly,
      );
  return answer(io, { ...result, stderr: reason + result.stderr });
}

const invalidConnection =
  "Nodrail: the repository lock differs from the applied policy or the hook configuration is invalid. nodrail plan says why; then run nodrail apply again.\n";

/** Where the hook process itself is, which no agent picks. */
type HookSeat = { env: Environment; home: string; cwd: string };

/**
 * The project whose installed policy judges the call: the folder holding the
 * `.nodrail` its files are in. Rules kept anywhere else, or for the person
 * (in their home folder), judge whatever project the session is in: the one
 * Claude Code names, else the folder the host runs its hooks in.
 */
export function hookProject(
  { values, paths }: Pick<HookRun, "values" | "paths">,
  { env, home, cwd }: HookSeat,
  path: typeof nodePath.posix = nodePath,
) {
  for (const file of [values.connect, values["protect-list"], ...paths]) {
    if (!file) continue;
    const folder = path.dirname(path.resolve(file));
    if (path.basename(folder) !== ".nodrail") continue;
    const root = path.dirname(folder);
    // Compared as the platform compares paths: Windows ignores case.
    // By their real paths too: a home can be reached through a link.
    if (
      path.relative(home, root) &&
      path.relative(realPath(home), realPath(root))
    )
      return root;
  }
  return nonEmptyText(env.CLAUDE_PROJECT_DIR) ?? cwd;
}

/**
 * The event with where its call is counted, which the host's `cwd` doesn't
 * say: Codex sends there the folder the agent gave the call.
 */
function placedEvent(
  event: HostEvent,
  input: Omit<HookRun, "document">,
  place: HookSeat,
): HostEvent {
  const project = hookProject(input, place);
  const session = input.values.host === "codex" ? place.cwd : undefined;
  const placed = (stdin: string) => {
    const parsed = parseEvent(stdin);
    return parsed
      ? JSON.stringify(placeCall(parsed, { project, session }, place.env))
      : stdin;
  };
  const stdin = placed(event.stdin);
  return {
    ...event,
    stdin,
    step: event.step === event.stdin ? stdin : event.step && placed(event.step),
  };
}

export async function hookCommand(
  input: Omit<HookRun, "document">,
  io: HookIo,
  local: LoadRepositoryPolicy,
) {
  const env = io.env ?? process.env;
  const event = placedEvent(
    hostEvent(await io.readStdin(), input.values.host, env),
    input,
    { env, home: io.home ?? homedir(), cwd: io.cwd ?? process.cwd() },
  );
  if (event.step) hookIsStep();
  const { settings, error } = connectionFor(input.values);
  if (event.step && isOutcome(event.step)) {
    if (error) io.writeError(error);
    return finishOutcome(input, io, {
      event: event.step,
      copilot: !!event.copilot,
      settings,
      env,
      local,
    });
  }
  if (error) return answer(io, hookRefusal(event, error));
  return resolveAndEvaluate(input, io, local, { env, event, settings });
}

function connectionFor(values: HookRun["values"]) {
  try {
    const settings = values.connect
      ? readHookConnection(values.connect, values["legacy-connect"])
      : null;
    return { settings, error: null };
  } catch {
    return { settings: null, error: invalidConnection };
  }
}

function evaluationFailure(
  input: Omit<HookRun, "document">,
  io: HookIo,
  failure: {
    event: HostEvent;
    guards: Guards;
    settings: HookConnection | null;
    reason: string;
  },
) {
  const { event, settings, reason } = failure;
  const block = settings?.decide === "cloud";
  if (settings?.enforce === "watch")
    return watchFailure(input, io, { ...failure, block });
  if (block) return answer(io, hookRefusal(event, reason));
  io.writeError(reason);
  return event.step ? 0 : 2;
}

async function resolveAndEvaluate(
  input: Omit<HookRun, "document">,
  io: HookIo,
  local: LoadRepositoryPolicy,
  context: {
    env: Environment;
    event: HostEvent;
    settings: HookConnection | null;
  },
) {
  const { event, env, settings } = context;
  const { guards, error } = hookGuards(
    input.values,
    event.step ?? event.stdin,
    env,
    io.home,
  );
  const fail = (reason: string) =>
    evaluationFailure(input, io, {
      event,
      guards,
      settings,
      reason,
    });
  if (error) return fail(error);

  const { connected, policy } = await resolvePolicy(
    input.values.connect,
    { settings, env },
    io,
    local,
  );
  if (typeof connected === "string")
    return answer(io, hookRefusal(event, connected));
  if (!policy)
    return fail(
      connected?.digest
        ? `Nodrail: locked policy ${connected.digest} is unavailable. Restore connectivity or run nodrail apply to regenerate the matching policy.\n`
        : "Nodrail: the hook has no repository policy.\n",
    );
  if (connected?.warning) io.writeError(connected.warning);
  const run: HookRun = {
    ...input,
    ...policy,
    values: event.copilot ? { ...input.values, host: "copilot" } : input.values,
  };
  return evaluateHook(run, io, { env, event, guards, connected, settings });
}

async function resolvePolicy(
  file: string | undefined,
  { settings, env }: { settings: HookConnection | null; env: Environment },
  io: HookIo,
  local: LoadRepositoryPolicy,
) {
  const connected =
    file && settings ? await loadHookPolicy(file, settings, env, io) : null;
  let policy: RepositoryPolicy | null = null;
  try {
    if (typeof connected !== "string")
      policy = await effectivePolicy(
        connected,
        local,
        io,
        settings?.enforce === "watch",
      );
  } finally {
    if (file && settings?.decide === "cloud")
      await recordPolicyCheck(
        spoolFolder(io.home ?? homedir(), file, "policies"),
        settings,
        policy && typeof connected !== "string"
          ? (connected?.state ?? "cached")
          : "unavailable",
        typeof connected === "string"
          ? connected.trim()
          : policy
            ? undefined
            : "No usable policy matches the lock.",
      );
  }
  return { connected, policy };
}

async function effectivePolicy(
  connected: HookPolicy | null,
  local: LoadRepositoryPolicy,
  io: HookIo,
  watch: boolean,
): Promise<RepositoryPolicy | null> {
  if (connected?.document)
    return {
      document: connected.document,
      declared: connected.declared,
      policyDigest: connected.digest ?? null,
    };
  try {
    const policy = await local();
    return connected?.digest && policy?.policyDigest !== connected.digest
      ? null
      : policy;
  } catch (error) {
    if (!watch) throw error;
    io.writeError(`Nodrail: ${(error as Error).message}\n`);
    return null;
  }
}

/** What the control plane holds for a call that ended: its touches and places. */
async function settleConnected(
  event: string,
  run: HookRun,
  {
    settings,
    copilot,
    env,
    target,
  }: {
    settings: HookConnection;
    copilot: boolean;
    env: Environment;
    target: RemoteConfig;
  },
) {
  // A failed call takes back the touches it told before it ran; a call that
  // ran keeps them.
  if (!copilot) await settleTouches(event, { target, env });
  const { document, now } = run;
  const host = run.values.host ?? "claude-code";
  // A dispatch or call the control plane counted has ended: its place is free.
  await endDispatch(event, {
    document,
    host,
    now,
    access: accessChecks(target, settings, run.values.agent, {
      host,
      env,
      keys: keysOf(document),
      document,
      now,
    }),
  });
}

async function finishOutcome(
  input: Omit<HookRun, "document">,
  io: HookIo,
  context: {
    event: string;
    copilot: boolean;
    settings: HookConnection | null;
    env: Environment;
    local: LoadRepositoryPolicy;
  },
) {
  const { settings, copilot, event, env } = context;
  const run: HookRun = {
    ...input,
    document: await outcomePolicy(context.local),
    policyDigest:
      settings?.decide === "cloud" ? settings.policy_digest : undefined,
    values: copilot ? { ...input.values, host: "copilot" } : input.values,
  };
  const token =
    settings?.decide === "cloud"
      ? await hookCredential(settings, env, io.home).catch(() => undefined)
      : undefined;
  const sink = sinkOf(run, io, settings, token);
  sink?.outcome(event);
  if (settings?.decide === "cloud" && token)
    await settleConnected(event, run, {
      settings,
      copilot,
      env,
      target: {
        url: controlPlaneOrigin(settings.url),
        token,
        workspaceRevision: settings.workspace_revision,
        fetch: io.fetch ?? fetch,
      },
    });
  const { report } = reporterOf(run, io, sink, {
    settings,
    session: sessionOf(event),
  });
  return answer(
    io,
    runOutcome(
      event,
      {
        now: run.now,
        report,
        document: run.document,
        host: run.values.host === "codex" ? "codex" : "claude-code",
        keyHost: copilot ? "copilot" : undefined,
      },
      env,
    ),
  );
}
