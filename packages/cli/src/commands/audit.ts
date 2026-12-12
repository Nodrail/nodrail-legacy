// `nodrail runs audit`: what enforcement would have denied while the hook
// only watched (`connect.enforce: watch`), read from this machine's run
// ledger, grouped by the rule, gate, budget, guard, run limit or path lock
// that would have denied, with which calls they were;
// and what went ahead while the control plane couldn't answer, grouped by
// the entries marked `unreachable: allow` it went past; and how long calls
// waited for run limits' slots (limit-waits.ts).
import { ledgerDirectory, readRuns } from "@nodrail/sdk/ledger";
import type { Command } from "../context.ts";
import { table } from "../format.ts";
import { UsageError } from "../io.ts";
import {
  durationsIn,
  fullRunNotes,
  waitsOf,
  waitsText,
  type Waits,
} from "../limit-waits.ts";

export const AUDIT_USAGE =
  "Usage: nodrail runs audit [--since <24h|7d|30d>] [--json]";

const WINDOWS = { "24h": 1, "7d": 7, "30d": 30 } as const;
type Window = keyof typeof WINDOWS;

export function auditWindow(since: string | undefined): Window {
  const window = since ?? "7d";
  if (!Object.hasOwn(WINDOWS, window))
    throw new UsageError(`--since takes 24h, 7d or 30d. ${AUDIT_USAGE}`);
  return window as Window;
}

export type AuditGroup = {
  /** The rule, gate, budget, guard, run limit or path lock id; null when no rule matched. */
  rule: string | null;
  reason: string;
  calls: number;
  agents: string[];
  /** `tool operation`, as the ledger names each call. */
  operations: string[];
  /**
   * Which calls, as far as a rule would match them (a program and its
   * subcommand, a path in the project…), the most repeated first. A call
   * recorded before they were named is its `tool operation`.
   */
  what: { call: string; calls: number }[];
  first: string;
  last: string;
};

/** Calls that went ahead while the control plane couldn't answer. */
export type UnreachableGroup = {
  /** The entries marked `unreachable: allow` they went past; none: only stop and pause went unconfirmed. */
  entries: string[];
  calls: number;
  agents: string[];
  operations: string[];
  first: string;
  last: string;
};

export type Audit = {
  source: "local";
  since: Window;
  /** Calls that would have been denied in the window. */
  total: number;
  /** Runs in the window that recorded any call at all. */
  runs: number;
  groups: AuditGroup[];
  /** Calls that went ahead while the control plane couldn't answer. */
  unreachable: { total: number; groups: UnreachableGroup[] };
  /** Calls that waited for a run limit's slot, by limit. */
  waits: Waits;
  notes: string[];
};

type Runs = ReturnType<typeof readRuns>;

/** When a window that ends now began (epoch ms). */
export const windowStart = (since: Window, now: Date) =>
  now.getTime() - WINDOWS[since] * 24 * 60 * 60 * 1000;

/** The watched calls of `runs` at or after `now - window`, grouped. */
export function auditOf(
  runs: Runs,
  since: Window,
  now: Date,
  durations: Parameters<typeof waitsOf>[2] = [],
): Audit {
  const after = windowStart(since, now);
  const groups = new Map<string, AuditGroup>();
  const unanswered = new Map<string, UnreachableGroup>();
  let total = 0;
  let unreachable = 0;
  let active = 0;
  for (const { events } of runs) {
    let counted = false;
    for (const event of events) {
      if (Date.parse(event.at) < after) continue;
      if (event.type === "action" && !counted) {
        counted = true;
        active += 1;
      }
      if (event.type === "run.unreachable") {
        unreachable += 1;
        const entries = [...event.entries].sort();
        const id = entries.join("\u0000");
        const group = unanswered.get(id) ?? {
          entries,
          calls: 0,
          agents: [],
          operations: [],
          first: event.at,
          last: event.at,
        };
        tally(group, event);
        unanswered.set(id, group);
        continue;
      }
      if (event.type !== "run.watched") continue;
      total += 1;
      const id = `${event.rule ?? ""}\u0000${event.reason}`;
      const group = groups.get(id) ?? {
        rule: event.rule,
        reason: event.reason,
        calls: 0,
        agents: [],
        operations: [],
        what: [],
        first: event.at,
        last: event.at,
      };
      tally(group, event);
      const call = event.call ?? `${event.tool} ${event.operation}`;
      const same = group.what.find((each) => each.call === call);
      if (same) same.calls += 1;
      else group.what.push({ call, calls: 1 });
      groups.set(id, group);
    }
  }
  return {
    source: "local",
    since,
    total,
    runs: active,
    groups: ranked([...groups.values()]),
    unreachable: {
      total: unreachable,
      groups: [...unanswered.values()].sort(
        (a, b) =>
          b.calls - a.calls || a.entries.join().localeCompare(b.entries.join()),
      ),
    },
    waits: waitsOf(runs, after, durations),
    notes: [],
  };
}

/** Groups with the most calls first, and each one's calls the same way. */
const ranked = (groups: AuditGroup[]) =>
  groups
    .map((group) => ({
      ...group,
      what: group.what.sort(
        (a, b) => b.calls - a.calls || a.call.localeCompare(b.call),
      ),
    }))
    .sort(
      (a, b) => b.calls - a.calls || (a.rule ?? "").localeCompare(b.rule ?? ""),
    );

/** One more call in a group: its agent, operation and time. */
function tally(
  group: Omit<AuditGroup, "rule" | "reason" | "what"> | UnreachableGroup,
  event: { agent: string; tool: string; operation: string; at: string },
) {
  group.calls += 1;
  const operation = `${event.tool} ${event.operation}`;
  if (!group.agents.includes(event.agent)) group.agents.push(event.agent);
  if (!group.operations.includes(operation)) group.operations.push(operation);
  if (event.at < group.first) group.first = event.at;
  if (event.at > group.last) group.last = event.at;
}

/** The audit of the run ledger in `cwd`, files it can't read said and left out. */
export function localAudit(
  cwd: string,
  env: Record<string, string | undefined>,
  since: Window,
  now = new Date(),
): Audit {
  const notes: string[] = [];
  const runs = readRuns(ledgerDirectory(cwd, env), (file, why) =>
    notes.push(`Skipped ${file}: ${why}`),
  );
  const audit = auditOf(runs, since, now, durationsIn(cwd, env, now));
  return { ...audit, notes: [...notes, ...fullRunNotes(runs)] };
}

const list = (items: string[], max = 3) =>
  items.length > max
    ? `${items.slice(0, max).join(", ")} +${items.length - max}`
    : items.join(", ");

/** Most calls a group shows in text; `--json` lists every one. */
const MAX_SHOWN = 10;

/** A group's rows: its first call beside its rule, each other below it. */
function groupRows(group: AuditGroup) {
  const more = group.what.length - MAX_SHOWN;
  const which = [
    ...group.what
      .slice(0, MAX_SHOWN)
      .map(({ call, calls }) => `${call} ×${calls}`),
    ...(more > 0 ? [`+${more} more: --json lists them all`] : []),
  ];
  return which.map((each, index) =>
    index
      ? ["", "", "", "", each]
      : [
          group.rule ?? "(no rule matched)",
          group.reason,
          String(group.calls),
          list(group.agents),
          each,
        ],
  );
}

export function auditText(audit: Audit) {
  const { unreachable, waits } = audit;
  const beside = [
    ...(unreachable.total ? [unreachableText(unreachable)] : []),
    ...(waits.total ? [auditedWaits(waits)] : []),
  ];
  // Nothing watched, but calls went ahead unanswered or waited for a slot:
  // the hook enforces, so what watch mode would have denied says nothing here.
  if (!audit.total && beside.length)
    return [
      `${audit.source} · last ${audit.since}`,
      beside.map((lines) => lines.join("\n")).join("\n\n"),
      ...audit.notes,
    ].join("\n");
  const lines = [
    `${audit.source} · last ${audit.since} · ${audit.total} call${audit.total === 1 ? "" : "s"} would have been denied`,
  ];
  if (audit.groups.length)
    lines.push(
      table([
        ["RULE", "REASON", "CALLS", "AGENTS", "WHICH CALLS"],
        ...audit.groups.flatMap(groupRows),
      ]),
    );
  else if (audit.runs === 0)
    lines.push(
      "No calls recorded in this window. Audit mode records only where the hook watches: connect: { decide: local, enforce: watch } in nodrail.yaml, then nodrail apply.",
    );
  else lines.push("Nothing would have been denied.");
  for (const each of beside) lines.push("", ...each);
  lines.push(...audit.notes);
  return lines.join("\n");
}

/** The calls that waited for a run limit's slot. */
const auditedWaits = (waits: Waits) => [
  `${waits.total} call${waits.total === 1 ? "" : "s"} waited for a run limit's slot`,
  ...waitsText(waits),
];

/** The calls that went ahead while the control plane couldn't answer. */
function unreachableText(unreachable: Audit["unreachable"]) {
  return [
    `${unreachable.total} call${unreachable.total === 1 ? "" : "s"} went ahead while the control plane couldn't answer (unreachable: allow)`,
    table([
      ["WENT PAST", "CALLS", "AGENTS", "OPERATIONS"],
      ...unreachable.groups.map((group) => [
        group.entries.length
          ? list(group.entries)
          : "(no limit or budget; stop and pause unconfirmed)",
        String(group.calls),
        list(group.agents),
        list(group.operations),
      ]),
    ]),
  ];
}
export async function runsAudit(command: Command) {
  const audit = localAudit(
    command.io.cwd,
    command.io.env,
    auditWindow(command.values.since),
  );
  command.print(audit, () => auditText(audit));
}
