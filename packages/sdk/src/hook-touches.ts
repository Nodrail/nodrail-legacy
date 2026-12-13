// Which repository paths a call changes, reported to the control plane as
// digests so it can see two active runs heading for the same files, and the
// path locks (`exclusive_paths`) those paths fall under, matched here: only
// lock ids and sha256 digests of repository-relative paths, and of the
// repository they are in, are ever sent.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { patchHeaders, type HookResult } from "./actions.ts";
import type { HookConnection } from "./hook-connection.ts";
import type { HostEvent } from "./hook-host-event.ts";
import {
  COORDINATION_NEEDS_CONNECTION,
  locksFor,
  pathLockReason,
} from "./coordination-rules.ts";
import type { RemoteConfig } from "./evidence-remote.ts";
import { parseEvent } from "./local-hook.ts";
import { fullPath, relativePath } from "./paths.ts";
import { pathLocksOf, type PolicyDocument } from "./policies.ts";
import {
  callFolder,
  callRun,
  git,
  nodrailDirectory,
  repositoryName,
  type Environment,
} from "./run-key.ts";
import { sessionRef } from "./session-ref.ts";
import { readRegular, writeRegular } from "./regular-file.ts";

/** Most path digests one report carries, and most lock ids. */
export const MAX_TOUCHED_PATHS = 50;
export const MAX_TOUCH_LOCKS = 20;
/** How long the hook waits for the control plane before it gives up. */
const TIMEOUT_MS = 3_000;

const text = (value: unknown) =>
  typeof value === "string" && value.trim() ? value : null;

/** The raw paths a file-changing call names, or null for any other call. */
function namedPaths(event: Record<string, unknown>): string[] | null {
  const input = event.tool_input as Record<string, unknown> | undefined;
  if (typeof input !== "object" || input === null) return null;
  switch (event.tool_name) {
    case "Edit":
    case "Write":
    case "MultiEdit": {
      const path = text(input.file_path);
      return path ? [path] : [];
    }
    case "NotebookEdit": {
      const path = text(input.notebook_path);
      return path ? [path] : [];
    }
    case "apply_patch": {
      const patch = text(input.command) ?? text(input.patch);
      if (!patch) return [];
      const { changes, moves } = patchHeaders(patch);
      return [...changes.map((change) => change.path), ...moves];
    }
    default:
      return null;
  }
}

/** The files a change touches, and the repository they are in. */
type Changed = { paths: string[]; cwd: string; root: string };

/**
 * The repository-relative POSIX paths a file-changing call touches in the
 * repository `folder` is in, with that repository's top folder, or null for
 * any other call. A path outside the repository, or with no repository, is
 * left out: it can't overlap another run's work there.
 */
function changedFiles(
  event: Record<string, unknown>,
  folder = text(event.cwd) ?? "",
): Changed | null {
  const raw = namedPaths(event);
  if (raw === null) return null;
  const cwd = text(event.cwd);
  const none = { paths: [], cwd: cwd ?? "", root: "" };
  if (!cwd || !raw.length) return none;
  const top = git(folder, ["rev-parse", "--show-toplevel"]);
  const root = top ? fullPath(top, null) : null;
  if (!root) return none;
  const paths = new Set<string>();
  for (const name of raw) {
    const absolute = fullPath(name.trim(), cwd);
    const relative = absolute ? relativePath(root, absolute) : null;
    if (relative) paths.add(relative.split(/[\\/]+/).join("/"));
  }
  return { paths: [...paths], cwd: folder, root };
}

/**
 * The repository-relative POSIX paths a file-changing call (Edit, Write,
 * MultiEdit, NotebookEdit, apply_patch) touches, or null for any other call.
 */
export const touchedPaths = (event: Record<string, unknown>) =>
  changedFiles(event)?.paths ?? null;

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/**
 * Which repository a change is in, as a digest: its origin's host/owner/name,
 * so every clone and worktree of it agree, else (with no remote) its shared
 * git folder on this machine. Two runs only overlap, and a path lock only
 * counts, within one repository: a README.md in another is another file.
 */
export function repositoryDigest(cwd: string, root: string) {
  const remote = repositoryName(git(cwd, ["remote", "get-url", "origin"]));
  if (remote) return sha256(`remote:${remote}`);
  const common = git(cwd, ["rev-parse", "--git-common-dir"]);
  return sha256(`local:${(common && fullPath(common, cwd)) || root}`);
}

/** A path's digest as the control plane stores it: 64 hex characters. */
export const pathDigest = (path: string) => sha256(path);

const touchReply = z.object({
  locks: z.array(
    z.object({
      id: z.string(),
      state: z.enum(["granted", "held"]),
      holder_run: z.string().nullable(),
      /** This call took the lock (it wasn't the run's already). */
      fresh: z.boolean().optional(),
    }),
  ),
});

const unavailable =
  "Nodrail: the control plane could not confirm this run's path locks, so this change is blocked. Restore connectivity, then retry.";

/** Where the touches go, when the hook is connected. */
export type TouchTarget = RemoteConfig | null | undefined;

/** Where a change's touches go: a project connected to decide in the control plane. */
export const touchTarget = (
  settings: HookConnection | null,
  evidence: TouchTarget,
): TouchTarget => (settings?.decide === "cloud" ? evidence : null);

/** What coordination says about a call the rules allow. */
export type Coordination = {
  /** The call is denied: no connection to enforce with, or no answer. */
  refusal?: string;
  /** Another active run holds a lock on a path this call changes. */
  held?: string;
  /** The lock that is held, or the first that couldn't be asked for. */
  lock?: string;
};

/**
 * What a file change would tell the control plane of one repository, worked
 * out here with nothing sent: its paths, the path locks they fall under, and
 * the repository; or why a change a lock covers can't be checked.
 */
export type TouchPlan =
  | { refusal: string; lock?: string }
  | {
      event: Record<string, unknown>;
      paths: string[];
      locks: string[];
      repository: string;
    };

/**
 * A change's plans: in the repository the call runs in and, when that is
 * another, in the one it is counted in, whose files it can reach from there.
 * None for a call that changes no file, or when nothing would be told or asked.
 */
export function touchPlans(
  stdin: string,
  input: { document: PolicyDocument; connected: boolean },
): TouchPlan[] {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (event?.hook_event_name !== "PreToolUse") return [];
  const runs = text(event.cwd) ?? process.cwd();
  let counted = runs;
  try {
    counted = callFolder(event);
  } catch {
    // The project can't be found: the call is refused where its run is named.
  }
  const here = touchPlan(stdin, input, runs);
  if (counted === runs || (here && "refusal" in here))
    return here ? [here] : [];
  const there = touchPlan(stdin, input, counted);
  const plans = [here, there].filter((plan) => plan !== null);
  // Two clones of one repository, or two of its folders: told once.
  return JSON.stringify(here) === JSON.stringify(there)
    ? plans.slice(0, 1)
    : plans;
}

/** A change's plan in the repository `folder` is in: where it runs, unless said. */
export function touchPlan(
  stdin: string,
  input: { document: PolicyDocument; connected: boolean },
  folder?: string,
): TouchPlan | null {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (event?.hook_event_name !== "PreToolUse") return null;
  const locks = pathLocksOf(input.document);
  if (!input.connected && !locks.length) return null;
  let changed: Changed | null;
  let repository = "";
  try {
    changed = changedFiles(event, folder);
    if (changed?.paths.length)
      repository = repositoryDigest(changed.cwd, changed.root);
  } catch (error) {
    // Without the repository, a locked path can't be told from another.
    return locks.length
      ? {
          refusal: `Nodrail: ${(error as Error).message} So this change is blocked.`,
        }
      : null;
  }
  if (!changed?.paths.length) return null;
  const matched = locksFor(locks, changed.paths);
  if (!input.connected)
    return matched.length
      ? {
          refusal: `Nodrail: ${COORDINATION_NEEDS_CONNECTION}.`,
          lock: matched[0]!.id,
        }
      : null;
  return {
    event,
    paths: changed.paths.slice(0, MAX_TOUCHED_PATHS).map(pathDigest),
    locks: matched.slice(0, MAX_TOUCH_LOCKS).map((lock) => lock.id),
    repository,
  };
}

/** Each plan told in turn, until one is refused or held. */
export async function sendAllTouches(
  plans: readonly TouchPlan[],
  input: { target: TouchTarget; env: Environment },
): Promise<Coordination> {
  for (const [index, plan] of plans.entries()) {
    const answer = await sendTouches(plan, input, index);
    if (answer.refusal || answer.held) return answer;
  }
  return {};
}

/**
 * Tells the control plane what a change the rules allow touches, and asks
 * for the path locks it falls under: a lock another run holds denies the
 * call, and so does no answer when there are locks to ask for. Without
 * locks an unanswered report changes nothing: overlaps are only reported.
 * A call the rules deny is never sent here, so it takes no lock and
 * counts as no touch.
 */
export async function sendTouches(
  plan: TouchPlan,
  input: { target: TouchTarget; env: Environment },
  index = 0,
): Promise<Coordination> {
  if ("refusal" in plan) return plan;
  const { event, ...body } = plan;
  const fail = () =>
    body.locks.length ? { refusal: unavailable, lock: body.locks[0] } : {};
  if (!input.target) return fail();
  const session = text(event.session_id);
  let run: string | null = null;
  try {
    run = session ? callRun(event, input.env, { pin: false }) : null;
  } catch {
    return fail();
  }
  if (!run || !session) return fail();
  const target = input.target;
  try {
    const response = await (target.fetch ?? fetch)(
      `${target.url}/api/v1/runtime/touches`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ run, session: sessionRef(session), ...body }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    if (!response.ok) return fail();
    const reply = touchReply.parse(await response.json());
    const fresh: string[] = [];
    for (const id of body.locks) {
      const lock = reply.locks.find((item) => item.id === id);
      if (!lock) return fail();
      if (lock.state === "held")
        return {
          held: pathLockReason({ id, holder: lock.holder_run }),
          lock: id,
        };
      if (lock.fresh) fresh.push(id);
    }
    // Counted before the host runs the call: until it says the call ran,
    // the touch, and a lock it took, are only intended.
    rememberTouches(
      event,
      { run, session: sessionRef(session), ...body, locks: fresh },
      { env: input.env, index },
    );
    return {};
  } catch {
    return fail();
  }
}

/**
 * What a call told the control plane it touches, kept until the host says
 * the call ran: the paths, and the locks it took for them (not those the
 * run held already).
 */
type Pending = z.infer<typeof pendingShape>;
const pendingShape = z
  .object({
    run: z.string(),
    session: z.string(),
    paths: z.array(z.string()).max(MAX_TOUCHED_PATHS),
    locks: z.array(z.string()).max(MAX_TOUCH_LOCKS),
    repository: z.string(),
  })
  .strict();

/** Where a session's intended touches wait: in the shared git folder, never committed. */
function pendingFolder(cwd: string, session: string, env: Environment) {
  return join(nodrailDirectory(cwd, env), "touches", sessionRef(session));
}

const callFile = (id: string, index: number) =>
  `${sha256(id).slice(0, 32)}${index ? `-${index}` : ""}.json`;

function rememberTouches(
  event: Record<string, unknown>,
  pending: Pending,
  { env, index }: { env: Environment; index: number },
) {
  const session = text(event.session_id);
  const id = text(event.tool_use_id);
  if (!session || !id) return;
  try {
    const folder = pendingFolder(callFolder(event), session, env);
    mkdirSync(folder, { recursive: true });
    writeRegular(join(folder, callFile(id, index)), JSON.stringify(pending));
  } catch {
    // Not kept, the touch stays counted as before: it never blocks the call.
  }
}

/** Reads and removes the pending touches a call (or, without one, its whole session) left. */
function takePending(
  event: Record<string, unknown>,
  env: Environment,
  call: string | null,
): Pending[] {
  const session = text(event.session_id);
  if (!session) return [];
  let folder: string;
  let names: string[];
  try {
    folder = pendingFolder(callFolder(event), session, env);
    names = call ? [callFile(call, 0), callFile(call, 1)] : readdirSync(folder);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const file = join(folder, name);
    try {
      const parsed = pendingShape.safeParse(JSON.parse(readRegular(file)));
      rmSync(file, { force: true });
      return parsed.success ? [parsed.data] : [];
    } catch {
      return [];
    }
  });
}

/** Takes back what calls that never changed their paths told the control plane. */
async function release(pending: Pending[], target: TouchTarget): Promise<void> {
  if (!target) return;
  await Promise.all(
    pending.map(async (body) => {
      try {
        await (target.fetch ?? fetch)(
          `${target.url}/api/v1/runtime/touches/release`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${target.token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(body),
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.timeout(TIMEOUT_MS),
          },
        );
      } catch {
        // Unreleased, the lock still ends with the run, or its lease.
      }
    }),
  );
}

/**
 * Settles the touches a call told before it ran, as the host's next event
 * says how it went (the rule: a run holds a path's lock, and counts its
 * touch, only for a change it made or is still about to make):
 * - PostToolUse: it ran, so they stand.
 * - PostToolUseFailure: it failed, so they are taken back.
 * - Stop or SessionEnd: the turn is over, so a call with no outcome never
 *   ran (the host refused it, or nobody allowed it): taken back.
 * - A PreToolUse the hook itself denied after telling them: taken back.
 */
export async function settleTouches(
  stdin: string,
  input: { target: TouchTarget; env: Environment; denied?: boolean },
) {
  const event = parseEvent(stdin) as Record<string, unknown> | null;
  if (!event) return;
  const name = event.hook_event_name;
  const call = text(event.tool_use_id);
  if (name === "PostToolUse") {
    if (call) takePending(event, input.env, call);
    return;
  }
  if (
    name === "PostToolUseFailure" ||
    (name === "PreToolUse" && input.denied)
  ) {
    if (call) await release(takePending(event, input.env, call), input.target);
    return;
  }
  if (name === "Stop" || name === "SessionEnd")
    await release(takePending(event, input.env, null), input.target);
}

/**
 * Settles what a Claude Code call told of its touches, as this event says
 * how it went; and, given the hook's answer, takes them back when the hook
 * denied the call itself. Copilot's calls aren't told one by one.
 */
export function touchSettling(
  event: HostEvent,
  input: { target: TouchTarget; env: Environment },
) {
  return {
    settle: async (decided: HookResult | null) => {
      if (event.copilot) return;
      if (decided && !deniesCall(decided)) return;
      await settleTouches(event.stdin, { ...input, denied: !!decided });
    },
  };
}

/** Whether Claude Code is told to deny the call. */
export function deniesCall(result: HookResult) {
  if (!result.stdout) return false;
  try {
    const answer = JSON.parse(result.stdout) as {
      hookSpecificOutput?: { permissionDecision?: unknown };
    };
    return answer.hookSpecificOutput?.permissionDecision === "deny";
  } catch {
    return false;
  }
}
