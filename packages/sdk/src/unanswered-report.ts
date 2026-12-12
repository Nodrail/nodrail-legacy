// The calls that went ahead while the control plane couldn't answer
// (`run.unreachable`, run-watched.ts), as they are told to it once it
// answers again (feature `run.unanswered`): `POST /runtime/runs/unanswered`.
// They wait in the decision queue with everything else a hook reports, so
// telling them never holds a call up and changes no answer. They are a
// record for people: the control plane decides and counts nothing from them.
import { createHash, randomUUID } from "node:crypto";
import { runRef } from "./reporting-spans.ts";
import type { RunEvent } from "./runs.ts";
import type { Counts } from "./telemetry.ts";

type Unreachable = Extract<RunEvent, { type: "run.unreachable" }>;

/**
 * One such call, as it is sent: the tool and the operation by their names,
 * the ids of the run limits and budgets it went past, and when. The run is
 * named by its hash, and nothing else of the record leaves: no command,
 * argument, path, agent or key.
 */
export type UnansweredItem = {
  run_ref: string;
  call: {
    /** The same for a call told again, so it is kept once. */
    digest: string;
    tool: string;
    operation: string;
    entries: string[];
    at: string;
  };
};

/** The ledger's record of such a call as it waits to be sent. */
export function unansweredItem(
  run: string,
  event: Unreachable,
): UnansweredItem {
  // The host's id for the call tells two calls alike apart; without one,
  // a random value does: what is queued keeps it, however often it is sent.
  const once = event.key ?? randomUUID();
  return {
    run_ref: runRef(run),
    call: {
      digest: createHash("sha256")
        .update(JSON.stringify([run, once, event.at]))
        .digest("hex"),
      tool: event.tool,
      operation: event.operation,
      entries: event.entries,
      at: event.at,
    },
  };
}

const ID = /^[a-z0-9][a-z0-9_.-]{0,127}$/;

/** A time as a hook writes it, in UTC. */
const isTime = (at: unknown) => {
  const time = new Date(typeof at === "string" ? at : NaN);
  return time.getTime() >= 0 && time.toISOString() === at;
};

/**
 * Whether the control plane takes the item, by its own rules (its
 * `unansweredInput`): one it would refuse is never sent, as it would take
 * the others of its request with it.
 */
export function sendable(item: unknown): item is UnansweredItem {
  const { run_ref, call } = item as Record<string, unknown>;
  const { digest, tool, operation, entries, at } = (call ?? {}) as Record<
    string,
    unknown
  >;
  const named = (
    [
      [run_ref, /^[0-9a-f]{32}$/],
      [digest, /^[0-9a-f]{64}$/],
      [tool, /^[a-z0-9_-]{1,64}$/],
      [operation, /^[a-z0-9_.-]{1,128}$/],
    ] as const
  ).every(([value, form]) => typeof value === "string" && form.test(value));
  return (
    named &&
    isTime(at) &&
    Array.isArray(entries) &&
    entries.length <= 200 &&
    entries.every((id) => typeof id === "string" && ID.test(id))
  );
}

/** One request's body: calls of one run. */
export type UnansweredRequest = {
  run_ref: string;
  calls: UnansweredItem["call"][];
};

/** The items as requests, each of one run and within `limits`, in order. */
export function unansweredRequests(
  items: readonly UnansweredItem[],
  limits: { items: number; bytes: number },
): UnansweredRequest[] {
  const out: UnansweredRequest[] = [];
  const open = new Map<string, { request: UnansweredRequest; size: number }>();
  for (const { run_ref, call } of items) {
    const bytes = Buffer.byteLength(JSON.stringify(call)) + 1;
    let current = open.get(run_ref);
    if (
      !current ||
      current.request.calls.length >= limits.items ||
      current.size + bytes > limits.bytes
    ) {
      current = { request: { run_ref, calls: [] }, size: 0 };
      open.set(run_ref, current);
      out.push(current.request);
    }
    current.request.calls.push(call);
    current.size += bytes;
  }
  return out;
}

/** How long a report the control plane keeps failing on is tried: a day. */
export const TRIED_MS = 24 * 60 * 60 * 1000;

/**
 * Sends the items, counting what became of each, and answers with those to
 * try again later: the control plane failed on their request, though it
 * answers. They hold up nothing else, and after a day they are dropped. A
 * control plane that doesn't take such calls is sent none, and the run's
 * ledger keeps them all the same. One that can't be reached at all is
 * thrown by `send`: the queue then keeps everything. Each other answer is
 * final.
 */
export async function sendUnanswered(
  items: readonly unknown[],
  to: {
    takes: () => Promise<boolean>;
    send: (
      body: UnansweredRequest,
    ) => Promise<{ ok: boolean; status: number; code: string; json: unknown }>;
    counts: Counts;
    limits: { items: number; bytes: number };
  },
): Promise<UnansweredItem[]> {
  const { counts } = to;
  const refuse = (count: number, code: string) => {
    if (!count) return;
    counts.rejected += count;
    counts.lastRejection = code;
  };
  const good = items.filter(sendable);
  refuse(items.length - good.length, "INVALID_INPUT");
  if (!good.length) return [];
  if (!(await to.takes())) {
    counts.unsupported = (counts.unsupported ?? 0) + good.length;
    return [];
  }
  const again: UnansweredItem[] = [];
  for (const body of unansweredRequests(good, to.limits)) {
    const told = body.calls.length;
    const answer = await to.send(body);
    if (answer.status >= 500) {
      const recent = body.calls.filter(
        ({ at }) => Date.now() - Date.parse(at) < TRIED_MS,
      );
      if (recent.length)
        counts.retrying = { at: new Date().toISOString(), error: answer.code };
      again.push(...recent.map((call) => ({ run_ref: body.run_ref, call })));
      refuse(told - recent.length, answer.code);
      continue;
    }
    if (!answer.ok) {
      refuse(told, answer.code);
      continue;
    }
    const said = answer.json as { recorded?: unknown } | null;
    if (typeof said?.recorded !== "number") {
      counts.unknown += told;
      continue;
    }
    // Fewer than sent: the machine's room for the day is full.
    const kept = Math.min(said.recorded, told);
    counts.sent += kept;
    refuse(told - kept, "LIMIT_REACHED");
  }
  return again;
}
