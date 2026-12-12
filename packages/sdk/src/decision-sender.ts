// The detached sender for decision reporting (`decisions-send`): sends what
// waits in the queue to the control plane, batch by batch, with the host's
// credential. A batch file stays until every decision and outcome in it is
// in or refused, so a failure retries it whole, with the same keys: the
// control plane answers a retried key with the same row. Each item goes in
// the form the control plane reads, as it says itself (capabilities.ts).
import { REDACTED_RESOURCE, RUN_UNANSWERED_FEATURE } from "./protocol.ts";
import { readHookConnection } from "./hook-connection.ts";
import { hookCredential } from "./hook-credential.ts";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { releaseHeldLock } from "./local-lock.ts";
import {
  type Queued,
  type QueuedDecision,
  type QueuedLifecycle,
  type QueuedOutcome,
  type QueuedStep,
} from "./decision-report.ts";
import {
  forServer,
  forgetFeatures,
  serverFeatures,
  type Features,
} from "./capabilities.ts";
import { decisionDestination } from "./decision-destination.ts";
import { putAside, readBatch, readyBatches } from "./decision-queue.ts";
import { countsOf, readStatus, writeStatus, type Counts } from "./telemetry.ts";
import { sendUnanswered } from "./unanswered-report.ts";

/** What one request carries at most: the control plane's limits, with room. */
const MAX_ITEMS = 100;
const MAX_BODY = 60 * 1024;
const SEND_FOR = 20_000;
const SEND_TIMEOUT = 5_000;
/** Keys recorded and their rows, kept for outcomes that come later. */
const KEPT_IDS = 2_000;
const IDS = "ids.json";
const LOCK = "sending";

/** A failure worth trying again later: the network, 5xx, 429, 408. */
class Retry extends Error {}

type Sender = {
  base: string;
  credential: string;
  send: typeof fetch;
  counts: Counts;
  ids: Record<string, string>;
  includeArguments?: boolean;
  /** What the control plane reads: see forServer. Shared by every batch. */
  server: Server;
};

/**
 * What the control plane reads, and how to ask again: once a send, after a
 * refusal for its input, since a server rolled back reads less than it said.
 */
type Server = {
  features: Features;
  renew: (() => Promise<Features>) | null;
};

/**
 * Whether a request refused for its input (`INVALID_INPUT`) goes again:
 * when the server, asked afresh, now says it reads something else. Asked
 * at most once a send.
 */
async function renewed(server: Server, code: string) {
  return code === "INVALID_INPUT" && askedAgain(server);
}

/** Asks the server afresh, at most once a send: whether its answer changed. */
async function askedAgain(server: Server) {
  if (!server.renew) return false;
  const { renew } = server;
  server.renew = null;
  const before = [...server.features].sort().join();
  server.features = await renew();
  return [...server.features].sort().join() !== before;
}

/**
 * A request to the runtime API: a POST of `body`, or a GET without one.
 * A 5xx is a Retry, unless `retried` leaves it to the caller.
 */
async function post(
  sender: Pick<Sender, "base" | "credential" | "send">,
  path: string,
  body?: unknown,
  retried = (status: number) => status >= 500,
) {
  let response: Response;
  try {
    response = await sender.send(`${sender.base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${sender.credential}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(SEND_TIMEOUT),
      redirect: "error",
    });
  } catch (error) {
    throw new Retry((error as Error).message);
  }
  const json: unknown = await response.json().catch(() => null);
  if (
    retried(response.status) ||
    response.status === 429 ||
    response.status === 408
  )
    throw new Retry(`The control plane answered ${response.status}`);
  const code = (json as { error?: { code?: unknown } } | null)?.error?.code;
  return {
    ok: response.ok,
    status: response.status,
    json,
    code: typeof code === "string" ? code : `HTTP_${response.status}`,
  };
}

/** Decisions in requests under the control plane's limits, in order. */
function chunks(decisions: QueuedDecision[], features: Features) {
  const out: Record<string, unknown>[][] = [];
  let current: Record<string, unknown>[] = [];
  let size = 0;
  for (const decision of decisions) {
    const item = forServer(decision.item, features);
    const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (
      current.length &&
      (current.length >= MAX_ITEMS || size + bytes > MAX_BODY)
    ) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += bytes;
  }
  if (current.length) out.push(current);
  return out;
}

type Result = {
  key?: unknown;
  action_id?: unknown;
  error?: { code?: unknown };
};

/** Whether the control plane recorded the item: its row is kept, and counted. */
function recorded(
  sender: Sender,
  item: Record<string, unknown>,
  result: Result | undefined,
) {
  if (typeof result?.action_id !== "string") return false;
  sender.ids[item.idempotency_key as string] = result.action_id;
  sender.counts.sent += 1;
  return true;
}

async function sendDecisions(
  sender: Sender,
  decisions: QueuedDecision[],
): Promise<void> {
  const { counts } = sender;
  let done = 0;
  for (const chunk of chunks(decisions, sender.server.features)) {
    const queued = decisions.slice(done, done + chunk.length);
    const answer = await post(sender, "/decisions", { decisions: chunk });
    // Chunks keep the queue's order: this one and the rest go again.
    if (!answer.ok && (await renewed(sender.server, answer.code)))
      return sendDecisions(sender, decisions.slice(done));
    done += chunk.length;
    if (!answer.ok) {
      // Refused whole (a credential without the scope, say): never resent.
      counts.rejected += chunk.length;
      counts.lastRejection = answer.code;
      continue;
    }
    const results = (answer.json as { results?: Result[] } | null)?.results;
    const refused = chunk.flatMap((item, index) => {
      const result = results?.[index];
      if (recorded(sender, item, result)) return [];
      if (result?.error)
        return [{ decision: queued[index]!, code: String(result.error.code) }];
      counts.unknown += 1;
      return [];
    });
    const input = refused.find((each) => each.code === "INVALID_INPUT");
    if (input && (await renewed(sender.server, input.code))) {
      // The refused go again, then the rest, each in the form it now reads.
      await sendDecisions(
        sender,
        refused.map((each) => each.decision),
      );
      return sendDecisions(sender, decisions.slice(done));
    }
    for (const { code } of refused) {
      counts.rejected += 1;
      counts.lastRejection = code;
    }
  }
}

/** A decision as it is sent without call arguments: no resource, parameters or reason. */
export function redactDecision(item: QueuedDecision["item"]) {
  const { params: _params, resource, reason: _reason, ...safe } = item;
  const kind = (resource as { kind?: unknown } | null)?.kind;
  return { ...safe, params: {}, resource: { kind, id: REDACTED_RESOURCE } };
}

/**
 * A step, or a job attempt's start or end, in the form the server reads.
 * A lifecycle item it doesn't read (`run.lifecycle`) is left unsent.
 */
async function sendRunEvent(
  sender: Sender,
  entry: QueuedStep | QueuedLifecycle,
) {
  const lifecycle = entry.type === "lifecycle";
  const send = async () => {
    const item = forServer(
      entry.item,
      sender.server.features,
      lifecycle ? undefined : entry.reading,
    );
    if (lifecycle && !("lifecycle" in item)) return null;
    return post(sender, lifecycle ? "/runs/lifecycle" : "/steps", item);
  };
  let answer = await send();
  if (answer && !answer.ok && (await renewed(sender.server, answer.code)))
    answer = await send();
  if (!answer) {
    sender.counts.unsupported = (sender.counts.unsupported ?? 0) + 1;
    return;
  }
  if (answer.ok) sender.counts.sent += 1;
  else {
    sender.counts.rejected += 1;
    sender.counts.lastRejection = answer.code;
  }
}

/** Keep each recorded step and lifecycle event in order with the decisions around it. */
async function sendHistory(sender: Sender, entries: Queued[]) {
  let decisions: QueuedDecision[] = [];
  let digest: unknown;
  for (const entry of entries) {
    if (entry.type === "decision") {
      const item = sender.includeArguments
        ? entry.item
        : redactDecision(entry.item);
      decisions.push({ ...entry, item });
      digest = entry.item.policy_digest;
    }
    if (entry.type !== "step" && entry.type !== "lifecycle") continue;
    await sendDecisions(sender, decisions);
    decisions = [];
    await sendRunEvent(sender, entry);
  }
  await sendDecisions(sender, decisions);
  return digest;
}

function actionsForOutcome(ids: Sender["ids"], key: string) {
  if (ids[key]) return [[key, ids[key]]] as const;
  if (!key.startsWith("copilot:")) return [];
  return Object.entries(ids).filter(([part]) => part.startsWith(`${key}#`));
}

async function sendOutcomes(sender: Sender, outcomes: QueuedOutcome[]) {
  for (const {
    key,
    agent,
    outcome,
    measured,
    tokens,
    settlements,
    cancellation,
  } of outcomes) {
    const body = { outcome, measured, tokens, agent };
    for (const target of settlements ?? [])
      await sendOutcome(sender, "/budgets/settle", {
        call_fingerprint: target.key,
        policy_digest: target.policyDigest,
        ...body,
      });
    if (cancellation) continue;

    const actions = actionsForOutcome(sender.ids, key);
    for (const [part, id] of actions)
      await sendOutcome(sender, `/actions/${id}/reports`, {
        report_key: `${part}:outcome`,
        ...body,
      });
    if (!actions.length && !settlements?.length) sender.counts.rejected += 1;
  }
}

async function sendOutcome(sender: Sender, path: string, body: object) {
  const answer = await post(sender, path, body);
  if (answer.ok) sender.counts.sent += 1;
  else {
    sender.counts.rejected += 1;
    sender.counts.lastRejection = answer.code;
  }
}

/**
 * Whether the control plane takes calls that went ahead unanswered. One
 * that doesn't is asked afresh first: an outage is also when a server is
 * upgraded, and the kept answer may be from before.
 */
async function takesUnanswered(server: Server) {
  const listed = () => server.features.has(RUN_UNANSWERED_FEATURE);
  return listed() || ((await askedAgain(server)) && listed());
}

function readIds(folder: string): Record<string, string> {
  try {
    const kept = JSON.parse(readFileSync(join(folder, IDS), "utf8")) as unknown;
    return typeof kept === "object" && kept !== null
      ? (kept as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function writeIds(folder: string, ids: Record<string, string>) {
  const entries = Object.entries(ids).slice(-KEPT_IDS);
  writeFileSync(join(folder, IDS), JSON.stringify(Object.fromEntries(entries)));
}

/**
 * One batch file: its decisions first, then the outcomes they answer.
 * Counted only once the whole file is through, so a retry counts nothing
 * twice; the rows it got stay known meanwhile. A line no one can read is
 * counted as refused. Answers with what of it to try again later.
 */
async function sendBatch(sender: Sender, path: string) {
  const { entries, unreadable } = readBatch(path);
  const tally: Sender = {
    ...sender,
    counts: { sent: 0, rejected: unreadable, unknown: 0 },
  };
  if (unreadable) tally.counts.lastRejection = "UNREADABLE";
  const digest = await sendHistory(tally, entries);
  await sendOutcomes(
    tally,
    entries.filter((entry): entry is QueuedOutcome => entry.type === "outcome"),
  );
  const again = await sendUnanswered(
    entries.flatMap((entry) =>
      entry.type === "unanswered" ? [entry.item] : [],
    ),
    {
      takes: () => takesUnanswered(tally.server),
      send: (body) => post(tally, "/runs/unanswered", body, () => false),
      counts: tally.counts,
      limits: { items: MAX_ITEMS, bytes: MAX_BODY },
    },
  );
  const observation = entries
    .filter((entry) => entry.type === "inventory")
    .at(-1);
  if (observation)
    await post(tally, "/inventory", observation.item).catch(() => undefined);
  if (digest !== undefined)
    await post(tally, "/heartbeat", { policy_digest: digest }).catch(
      () => undefined,
    );
  const { counts } = sender;
  counts.sent += tally.counts.sent;
  counts.rejected += tally.counts.rejected;
  counts.unknown += tally.counts.unknown;
  if (tally.counts.unsupported)
    counts.unsupported = (counts.unsupported ?? 0) + tally.counts.unsupported;
  if (tally.counts.lastRejection)
    counts.lastRejection = tally.counts.lastRejection;
  return again;
}

/** How the queue is sent: the fetch, and the home its credential is read from. */
export type SendThrough = { fetch?: typeof fetch; home?: string };

const sendingThrough = (through: typeof fetch | SendThrough) =>
  typeof through === "function"
    ? { send: through, home: undefined }
    : { send: through.fetch ?? fetch, home: through.home };

/**
 * Sends what waits until the queue is empty, the control plane fails, or
 * time is up; then records how it went and frees the lock. Counts as
 * telemetry's: sent, rejected (never resent), dropped (the queue was full).
 */
export async function sendDecisionQueue(
  folder: string,
  file: string,
  env: Record<string, string | undefined>,
  through: typeof fetch | SendThrough = fetch,
) {
  const { send, home } = sendingThrough(through);
  const until = Date.now() + SEND_FOR;
  const counts = countsOf(readStatus(folder));
  let error: string | undefined;
  const ids = readIds(folder);
  try {
    const config = JSON.parse(readFileSync(file, "utf8")) as {
      decide?: string;
    };
    const connected =
      config.decide === "cloud" ||
      (config.decide === undefined && basename(file) === "connect.json");
    const settings = connected ? readHookConnection(file, true) : null;
    const verified =
      settings?.decide === "cloud"
        ? {
            config: settings,
            token: await hookCredential(settings, env, home),
          }
        : undefined;
    const { url, credential, binding } = decisionDestination(
      file,
      env,
      verified,
    );
    // Unbound queues from older releases and queues for previous connections
    // stay on disk without being sent with the current credential.
    if (basename(folder) !== binding)
      throw new Error(
        "the queued decisions belong to another or unbound destination",
      );
    const api = { base: `${url}/api/v1/runtime`, credential, send };
    const ask = () => post(api, "/capabilities");
    const sender: Sender = {
      ...api,
      counts,
      ids,
      includeArguments:
        settings?.decide === "cloud" && settings.report_arguments,
      server: {
        features: await serverFeatures(folder, ask),
        renew: () => {
          forgetFeatures(folder);
          return serverFeatures(folder, ask);
        },
      },
    };
    let waiting = readyBatches(folder);
    while (waiting.length > 0 && Date.now() < until) {
      for (const name of waiting) {
        const path = join(folder, name);
        const again = await sendBatch(sender, path);
        if (again.length)
          putAside(
            path,
            again.map((item) => ({ type: "unanswered", item })),
          );
        else rmSync(path, { force: true });
        writeIds(folder, ids);
      }
      waiting = readyBatches(folder);
    }
  } catch (failure) {
    error = (failure as Error).message;
  } finally {
    writeIds(folder, ids);
    writeStatus(folder, counts, error);
    releaseHeldLock(join(folder, LOCK));
  }
}
