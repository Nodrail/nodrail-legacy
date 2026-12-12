import { reviewableLines } from "@nodrail/sdk/ledger";
import { removeAppliedHook } from "@nodrail/sdk/command-line";
import { HOST_NAMES } from "./state.ts";
import { existsSync, readdirSync, readFileSync, rmdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Env } from "../config.ts";
import { CliError } from "../io.ts";
import { journalWriter, onDisk, replayReviewed } from "../project/journal.ts";
import { sha256 } from "../project/lockfile.ts";
import { holdProject, type Place } from "../project/store.ts";
import { claudeUndoSteps, type UndoStep } from "./claude-settings.ts";
import type { Step } from "./plan.ts";
import { readBytes, removalStep, restoreThrough } from "./steps.ts";
import {
  adoptedCopy,
  adoptionNotes,
  leadsOut,
  readAdopted,
  type Adopted,
} from "./adopted.ts";
import {
  keepOriginals,
  originalKept,
  originalOf,
  SHARED_FILES,
  type Original,
} from "./originals.ts";
import { CODEX_MARKETPLACE } from "./plugins.ts";
import {
  applyUserUsage,
  planUserUsageUndo,
  type Registry,
  type UserUsageStep,
} from "./user-usage.ts";
import {
  readState,
  STATE_FILE,
  type Runtime,
  type SetupState,
} from "./state.ts";

/**
 * `nodrail destroy`: everything `apply` set up for a host, taken out, and
 * only that. It reads what the state says nodrail wrote, not nodrail.yaml,
 * so it works on a project whose setup no longer reads. Kept, always:
 * nodrail.yaml, the lock, the resources, each connection's data, and any
 * file edited since nodrail wrote it. A file another host still needs stays
 * for it. What a person installed for their whole host, such as a Codex
 * plugin, is named, never removed.
 */
export type DestroyPlan = {
  /** The hosts taken out. */
  hosts: Runtime[];
  steps: Step[];
  /** Shared settings files with nodrail's entries out, by path. */
  merged: Record<string, Record<string, unknown>>;
  /** Shared settings files put back whole, by path: nobody edited them. */
  originals: Record<string, Original>;
  notes: string[];
  state: SetupState | null;
  /**
   * The person's Claude Code user settings, outside the project: nodrail's
   * usage telemetry entries out, once no other project here relies on them.
   */
  user: { steps: UserUsageStep[]; registry: Registry | null };
  /** Files `nodrail import` took over, put back from their copies. */
  restore: string[];
};

export function planDestroy(input: {
  root: string;
  home: string;
  env: Env;
  runtime?: string;
}): DestroyPlan {
  const { root } = input;
  const state = readState(root);
  const recorded = Object.keys(state?.hosts ?? {}) as Runtime[];
  if (
    input.runtime !== undefined &&
    input.runtime !== "claude-code" &&
    input.runtime !== "codex" &&
    input.runtime !== "copilot"
  )
    throw new CliError(
      `--runtime is claude-code, codex or copilot, not ${input.runtime}.`,
    );
  const hosts =
    input.runtime === undefined
      ? recorded
      : recorded.filter((host) => host === input.runtime);
  const staying = recorded.filter((host) => !hosts.includes(host));
  const steps: Step[] = [];
  const merged: Record<string, Record<string, unknown>> = {};
  const originals: Record<string, Original> = {};
  const adopted = readAdopted(root);
  for (const host of hosts)
    hostSteps({ ...input, state: state!, host, staying, adopted }, steps, {
      merged,
      originals,
    });
  return {
    hosts,
    steps,
    merged,
    originals,
    restore: steps
      .filter(
        (step) =>
          step.action === "update" && adopted.files[step.path] !== undefined,
      )
      .map((step) => step.path),
    notes: [
      ...notesFor(input, state, hosts, staying),
      ...keptNotes(input, steps),
    ],
    state,
    user: hosts.includes("claude-code")
      ? planUserUsageUndo({ root, home: input.home })
      : { steps: [], registry: null },
  };
}

/** One host's files and shared settings, each path once. */
function hostSteps(
  at: Place & {
    state: SetupState;
    host: Runtime;
    staying: Runtime[];
    adopted: Adopted;
  },
  steps: Step[],
  { merged, originals }: Pick<DestroyPlan, "merged" | "originals">,
) {
  const entry = at.state.hosts[at.host]!;
  const known = (path: string) => steps.some((step) => step.path === path);
  for (const [path, hash] of Object.entries(entry.files))
    if (!known(path)) steps.push(fileStep(at, path, hash));
  if (at.host !== "claude-code") return;
  for (const path of SHARED_FILES) {
    const before = originalOf(at, path);
    if (before === null || known(path)) continue;
    steps.push({
      path,
      action: "update",
      why: "not edited since apply: your file from before apply put back as it was",
    });
    originals[path] = before;
  }
  for (const undo of claudeUndoSteps(at.root, entry.settings)) {
    if (known(undo.path)) continue;
    steps.push(withoutValue(undo));
    if (undo.value) merged[undo.path] = undo.value;
  }
}

const withoutValue = ({ path, action, why }: UndoStep): Step => ({
  path,
  action,
  why,
});

/**
 * A file nodrail wrote: removed while it holds what was written, or, when
 * it replaced a file `nodrail import` took over, that file put back.
 */
function fileStep(
  {
    root,
    state,
    staying,
    adopted,
  }: { root: string; state: SetupState; staying: Runtime[]; adopted: Adopted },
  path: string,
  hash: string,
): Step {
  const needed = staying.filter(
    (host) => state.hosts[host]?.files[path] !== undefined,
  );
  if (needed.length > 0)
    return {
      path,
      action: "keep",
      why: `kept for ${needed.map((host) => HOST_NAMES[host]).join(" and ")}`,
    };
  // Written through your link: what the file it leads to held, put back.
  const through = restoreThrough(root, path, hash, "written by nodrail");
  if (through !== null) return through;
  const step = removalStep(root, path, hash, {
    edited: "edited since nodrail wrote it: kept, yours now",
    removed: "written by nodrail",
  });
  const link = adopted.files[path]?.link;
  if (step.action === "remove" && link !== undefined)
    return {
      path,
      action: "update",
      why: `written by nodrail: your link to ${link} put back`,
    };
  const copy = readBytes(root, adoptedCopy(path));
  if (
    step.action === "remove" &&
    adopted.files[path] !== undefined &&
    Buffer.isBuffer(copy)
  )
    return {
      path,
      action: "update",
      why: "written by nodrail: your file from before import put back",
    };
  return step;
}

/** What stays, and what only the person can take out. */
function notesFor(
  input: { root: string; home: string; env: Env },
  state: SetupState | null,
  hosts: Runtime[],
  staying: Runtime[],
) {
  if (hosts.length === 0) return [];
  const data = new Map<string, string[]>();
  for (const host of hosts)
    for (const [name, paths] of Object.entries(state!.hosts[host]!.data ?? {}))
      data.set(name, paths);
  return [
    "Kept: nodrail.yaml, nodrail.lock.yaml and the files they name.",
    ...adoptionNotes(input.root),
    ...[...data].map(
      ([name, paths]) =>
        `Kept: the data of connection ${name}, at ${paths.join(", ")}. Agents can reach it with file tools once the hook is gone.`,
    ),
    ...(hosts.includes("codex") ? codexPluginNotes(input) : []),
    ...(staying.length > 0
      ? [
          `${staying.map((host) => HOST_NAMES[host]).join(" and ")} stays set up.`,
        ]
      : []),
  ];
}

/** A settings file nodrail can't take its entries out of: the copy stays. */
const keptNotes = (place: Place, steps: Step[]) =>
  steps.flatMap(({ path, action }) => {
    const copy = action === "conflict" ? originalKept(place, path) : null;
    return copy === null
      ? []
      : [
          `Kept: ${path} as it was before apply, at ${copy}. nodrail leaves both files to you: put it back yourself if you want it, then delete the copy, as it can hold secrets.`,
        ];
  });

/** The project's plugins Codex has installed: for every folder, so the person's to remove. */
function codexPluginNotes({
  root,
  home,
  env,
}: {
  root: string;
  home: string;
  env: Env;
}) {
  let listed: { name?: unknown; plugins?: { name?: unknown }[] };
  try {
    listed = JSON.parse(
      readFileSync(join(root, CODEX_MARKETPLACE), "utf8"),
    ) as typeof listed;
  } catch {
    return [];
  }
  const market = typeof listed.name === "string" ? listed.name : null;
  if (market === null) return [];
  const cache = join(
    env.CODEX_HOME ?? join(home, ".codex"),
    "plugins/cache",
    market,
  );
  return (listed.plugins ?? [])
    .map((plugin) => plugin.name)
    .filter(
      (name): name is string =>
        typeof name === "string" && existsSync(join(cache, name)),
    )
    .map(
      (name) =>
        `Codex still has plugin ${name} installed, for every folder: run \`codex plugin remove ${name}@${market}\` if you no longer want it.`,
    );
}

/** What the person reviewed. */
const fingerprint = (plan: DestroyPlan) =>
  JSON.stringify({
    hosts: plan.hosts,
    steps: plan.steps,
    merged: plan.merged,
    originals: Object.entries(plan.originals).map(([path, { bytes, mode }]) => [
      path,
      sha256(bytes),
      mode,
    ]),
    state: plan.state,
    user: plan.user,
    restore: plan.restore,
  });

/** The state once the hosts are out; null when none is left. */
function nextState(plan: DestroyPlan): SetupState | null {
  const hosts = Object.fromEntries(
    Object.entries(plan.state?.hosts ?? {}).filter(
      ([host]) => !plan.hosts.includes(host as Runtime),
    ),
  );
  return Object.keys(hosts).length === 0 ? null : { state: 2, hosts };
}

/**
 * A file `nodrail import` took over, put back: the content a link led to,
 * written through it; the link itself; or the file, from its copy. The
 * import's record and a file's copy stay, so the project is as import left
 * it and `apply` can set it up again; only the copy apply made before
 * writing through a link goes, as that marks the link written through.
 */
function putBack(
  root: string,
  step: Step,
  adopted: Adopted["files"][string] | undefined,
  writer: Pick<
    ReturnType<typeof journalWriter>,
    "change" | "relink" | "changeThrough"
  >,
) {
  if (step.through === undefined && adopted?.link !== undefined) {
    writer.relink(step.path, adopted.link, leadsOut(adopted.real));
    return;
  }
  const copy = readBytes(root, adoptedCopy(step.path));
  if (!Buffer.isBuffer(copy)) return;
  if (step.through === undefined) writer.change(step.path, copy);
  else {
    writer.changeThrough(step.path, step.through, copy);
    writer.change(adoptedCopy(step.path), null);
  }
}

function journalFor(root: string, plan: DestroyPlan) {
  const { entries, contents, change, relink, changeThrough } =
    journalWriter(root);
  const links = readAdopted(root).files;
  for (const step of plan.steps) {
    if (step.action === "remove") change(step.path, null);
    if (step.action === "update" && plan.restore.includes(step.path))
      putBack(root, step, links[step.path], { change, relink, changeThrough });
    else if (step.action === "update") {
      const original = plan.originals[step.path];
      if (original) change(step.path, original.bytes, original.mode);
      else
        change(
          step.path,
          Buffer.from(`${JSON.stringify(plan.merged[step.path], null, 2)}\n`),
        );
    }
  }
  const state = nextState(plan);
  if (state === null) {
    if (onDisk(root, STATE_FILE) !== null) change(STATE_FILE, null);
  } else change(STATE_FILE, Buffer.from(`${JSON.stringify(state, null, 2)}\n`));
  return { entries, contents };
}

/**
 * Takes out what the reviewed plan showed, as the project's only writer,
 * then the folders that held only nodrail's files. It plans again inside
 * the hold and refuses if anything differs from what was reviewed.
 */
export function destroySetup(
  place: Place & { env: Env; runtime?: string },
  reviewed: DestroyPlan,
  again: string,
) {
  const left = holdProject(place, (folder) => {
    const left = replayReviewed(
      folder,
      place.root,
      {
        reviewed,
        now: planDestroy(place),
        same: (a, b) => fingerprint(a) === fingerprint(b),
        again,
      },
      (plan) => journalFor(place.root, plan),
    );
    if (reviewed.hosts.includes("claude-code"))
      removeAppliedHook(place.home, place.root);
    // Put back, or no longer the file they were of: the copies go.
    keepOriginals(place, []);
    return [
      ...left,
      ...applyUserUsage(
        place.home,
        reviewed.user.steps,
        reviewed.user.registry,
      ),
    ];
  });
  for (const step of reviewed.steps)
    if (step.action === "remove") pruneFolders(place.root, dirname(step.path));
  for (const path of reviewed.restore)
    pruneFolders(place.root, dirname(adoptedCopy(path)));
  if (left.length > 0)
    throw new CliError(
      reviewableLines([
        "These changed meanwhile and were left as they are:",
        ...left.map((path) => `  ${path}`),
      ]),
    );
}

/** Empty folders a removed file leaves, up to the project folder. */
function pruneFolders(root: string, folder: string) {
  for (
    let at = folder;
    at !== "." && at !== "" && at !== "/";
    at = dirname(at)
  ) {
    const full = join(root, at);
    try {
      if (readdirSync(full).length > 0) return;
      rmdirSync(full);
    } catch {
      return;
    }
  }
}
