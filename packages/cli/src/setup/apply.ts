import { reviewableLines } from "@nodrail/sdk/ledger";
import {
  ADOPTED_FILE,
  adoptedCopy,
  adoptedText,
  readAdopted,
  wroteThrough,
  type Adopted,
} from "./adopted.ts";
import { recordAppliedHook } from "@nodrail/sdk/command-line";
import { SETTINGS_FILE } from "./claude-code.ts";
import { holdsOurs } from "./claude-settings.ts";
import { keepOriginals, type SharedWrite } from "./originals.ts";
import type { Env } from "../config.ts";
import { CliError } from "../io.ts";
import { onDisk, journalWriter, replayReviewed } from "../project/journal.ts";
import { sha256 } from "../project/lockfile.ts";
import { holdProject, type Place } from "../project/store.ts";
import { planSetup, type SetupPlan } from "./plan.ts";
import { readBytes } from "./steps.ts";
import { applyUserUsage } from "./user-usage.ts";
import {
  hostState,
  otherOwners,
  STATE_FILE,
  type HostState,
  type SetupState,
} from "./state.ts";

/** What the person reviewed: every step, and the bytes behind each. */
function fingerprint(plan: SetupPlan) {
  return JSON.stringify({
    steps: plan.steps,
    problems: plan.problems,
    files: plan.files.map((file) => [file.path, sha256(file.content)]),
    merged: plan.merged,
    // A lock made meanwhile is another revision, even with the same files.
    revision: plan.revision,
    userUsage: plan.userUsage,
  });
}

const same = (a: SetupPlan, b: SetupPlan) => fingerprint(a) === fingerprint(b);

/** The plan's changes as journal entries, the setup state last. */
function journalFor(place: Place, plan: SetupPlan) {
  const { root } = place;
  const { entries, contents, change, changeThrough } = journalWriter(root);
  const adopted = readAdopted(root);
  const released: string[] = [];
  const shared: SharedWrite[] = [];
  const ours = hostState(plan.state, plan.runtime)?.settings;
  for (const step of plan.steps) {
    if (step.action === "remove") change(step.path, null);
    if (step.action !== "create" && step.action !== "update") continue;
    if (step.through !== undefined) {
      const { path, through } = step;
      writeThrough(
        root,
        { path, through },
        { plan, adopted, change, changeThrough },
      );
      if (!plan.files.some((file) => file.path === path)) released.push(path);
      continue;
    }
    const value = plan.merged[step.path];
    if (value) {
      const { path } = step;
      const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
      const now = readBytes(root, path);
      shared.push({
        path,
        bytes,
        holdsOurs:
          Buffer.isBuffer(now) && holdsOurs(path, now.toString("utf8"), ours),
      });
      change(path, bytes);
    } else
      change(
        step.path,
        plan.files.find((file) => file.path === step.path)!.content,
      );
  }
  // Before any write: what it keeps is what is there now.
  keepOriginals(place, shared);
  if (released.length > 0) letGo(adopted, released, change);
  const state = nextState(plan, readAdopted(root));
  const text = Buffer.from(`${JSON.stringify(state, null, 2)}\n`);
  if (onDisk(root, STATE_FILE) !== sha256(text)) change(STATE_FILE, text);
  return { entries, contents };
}

/**
 * The import record without the links no longer needed, which stay as they
 * are; gone when nothing is left in it.
 */
function letGo(
  adopted: Adopted,
  paths: string[],
  change: (path: string, bytes: Buffer | null) => void,
) {
  const files = Object.fromEntries(
    Object.entries(adopted.files).filter(([path]) => !paths.includes(path)),
  );
  const left = { ...adopted, files };
  const empty =
    Object.keys(files).length === 0 &&
    Object.keys(adopted.mcpServers).length === 0;
  change(ADOPTED_FILE, empty ? null : Buffer.from(adoptedText(left)));
}

/**
 * A step through an adopted link: the file it leads to, copied first the
 * one time it still holds what import read, so destroy can put it back;
 * then nodrail's bytes written through the link. A file no longer needed
 * gets that content back, and the copy goes.
 */
function writeThrough(
  root: string,
  step: { path: string; through: string },
  {
    plan,
    adopted,
    change,
    changeThrough,
  }: {
    plan: SetupPlan;
    adopted: Adopted;
    change: (path: string, bytes: Buffer | null) => void;
    changeThrough: (path: string, through: string, bytes: Buffer) => void;
  },
) {
  const copy = adoptedCopy(step.path);
  const file = plan.files.find((each) => each.path === step.path);
  if (file === undefined) {
    const before = readBytes(root, copy);
    if (!Buffer.isBuffer(before)) return;
    changeThrough(step.path, step.through, before);
    change(copy, null);
    return;
  }
  const now = readBytes(root, step.path);
  if (
    !wroteThrough(root, step.path) &&
    Buffer.isBuffer(now) &&
    sha256(now) === adopted.files[step.path]?.sha256
  )
    change(copy, now);
  changeThrough(step.path, step.through, file.content);
}

/**
 * The state once the plan is applied: this host's entry made anew, and each
 * other host's kept, with the new hash of any shared file written now.
 */
/** Claude Code's usage telemetry settings that are nodrail's, when it set any. */
const usageSettings = ({ claudeUsage }: SetupPlan) =>
  claudeUsage
    ? { env: claudeUsage.env, otelHeadersHelper: claudeUsage.helper }
    : {};

/** The revision applied, as the state records it: digests that exist. */
/** Claude Code's plugin settings nodrail set, when it set any. */
const pluginNames = ({ claudePlugins }: SetupPlan) =>
  claudePlugins.enabled.length > 0
    ? {
        marketplaces: claudePlugins.marketplaces,
        plugins: claudePlugins.enabled,
      }
    : {};

const revisionOf = ({ revision }: SetupPlan) => {
  const known = Object.fromEntries(
    Object.entries(revision).filter(([, digest]) => digest !== null),
  ) as { policy?: string; workspace?: string };
  return Object.keys(known).length > 0 ? { revision: known } : {};
};

function nextState(plan: SetupPlan, adopted: Adopted): SetupState {
  const { runtime } = plan;
  // nodrail owns what it writes, and what it owned already, for this host or
  // the other: never a file that merely matched, which is the person's and
  // must never be removed.
  const written = new Set(
    plan.steps
      .filter((step) => step.action === "create" || step.action === "update")
      .map((step) => step.path),
  );
  // A file `nodrail import` took over that already matches is nodrail's
  // too: destroy puts the person's copy back.
  const owned = (path: string) =>
    written.has(path) ||
    (plan.steps.some((step) => step.path === path && step.action === "keep") &&
      (hostState(plan.state, runtime)?.files[path] !== undefined ||
        otherOwners(plan.state, runtime, path).length > 0 ||
        adopted.files[path] !== undefined));
  const hashes = new Map(
    plan.files.map((file) => [file.path, sha256(file.content)]),
  );
  const mine: HostState = {
    files: Object.fromEntries([...hashes].filter(([path]) => owned(path))),
    // Only Claude Code's settings are shared with the person's own.
    settings:
      runtime === "claude-code"
        ? {
            ...(plan.entry !== null ? { agent: plan.entry } : {}),
            mcpServers: plan.connections.map((each) => each.name),
            ...pluginNames(plan),
            ...usageSettings(plan),
          }
        : {},
    ...dataOf(plan.connections),
    ...revisionOf(plan),
  };
  const hosts: SetupState["hosts"] = {};
  for (const [name, entry] of Object.entries(plan.state?.hosts ?? {}))
    if (name !== runtime && entry)
      hosts[name as keyof typeof hosts] = {
        ...entry,
        files: Object.fromEntries(
          Object.entries(entry.files).map(([path, hash]) => [
            path,
            written.has(path) ? hashes.get(path)! : hash,
          ]),
        ),
      };
  hosts[runtime] = mine;
  return { state: 2, hosts };
}

/** Each connection's declared data, when any keeps some. */
function dataOf(connections: SetupPlan["connections"]) {
  const kept = connections.filter((each) => each.spec.data);
  return kept.length === 0
    ? {}
    : {
        data: Object.fromEntries(
          kept.map((each) => [each.name, each.spec.data!]),
        ),
      };
}

/**
 * Applies a reviewed plan as the project's only writer. It plans again
 * inside the hold and refuses if anything differs from what was reviewed.
 * The changes are journaled first, so a stop partway is finished by the next
 * nodrail, and a file someone changes meanwhile is left alone and named.
 */
export function applySetup(
  place: Place & {
    env: Env;
    runtime?: string;
    usageTelemetry?: boolean;
    usageUnasked?: boolean;
    pins?: readonly string[];
    workspaceId?: string;
  },
  reviewed: SetupPlan,
  again = "`nodrail apply`",
): string[] {
  return holdProject(place, (folder) => {
    const left = replayReviewed(
      folder,
      place.root,
      { reviewed, now: planSetup({ ...place, held: true }), same, again },
      (plan) => journalFor(place, plan),
    );
    if (left.length > 0)
      throw new CliError(
        reviewableLines([
          "These changed while applying and were left as they are:",
          ...left.map((path) => `  ${path}`),
          `Run ${again.replace("nodrail apply", "nodrail plan")} to see where things stand.`,
        ]),
      );
    const settings = reviewed.merged[SETTINGS_FILE];
    if (reviewed.runtime === "claude-code" && settings)
      recordAppliedHook(place.home, place.root, settings);
    // Outside the project, once its own files are in place: the person's
    // user settings, and what nodrail keeps about them.
    const usage = reviewed.userUsage;
    return usage
      ? applyUserUsage(place.home, [usage.step], usage.registry)
      : [];
  });
}
