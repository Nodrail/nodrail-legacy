import {
  compilePolicies,
  permissionChanges,
  renderPermissionChanges,
  unreachableAllowed,
  type ModuleUse,
} from "@nodrail/sdk/yaml";
import { spawnSync } from "node:child_process";
import type { ContractsBaseline } from "../contracts/changes.ts";
import { lineDiff } from "../diff.ts";
import { LOCK_FILE, readLock, sha256, type Lock } from "./lockfile.ts";
import type { ProjectPlan } from "./project.ts";
import {
  committedRemotes,
  remoteLines,
  remotesChanged,
  remotesOnDisk,
  type Remote,
} from "./remote-review.ts";
import { reviewableLine } from "@nodrail/sdk/ledger";

const indent = (text: string) =>
  text
    .replace(/\n$/, "")
    .split("\n")
    .map((line) => `  ${line}`);

/**
 * The policy a change is compared with, and where it came from; with the
 * remote servers it reached then, by connection, when that is known.
 */
export type Baseline = {
  text: string;
  source: string;
  remotes?: Record<string, Remote>;
  /** Why no remote servers can be compared with, when there are none. */
  noRemotes?: string;
};

const git = (root: string, args: string[]) =>
  spawnSync("git", args, { cwd: root, encoding: "utf8" });

/**
 * What the change is compared with. In a git repository, the lock as last
 * committed: an agent that can edit the working tree can't make a weakening
 * look like no change. Elsewhere, the lock on disk, only if it is whole.
 */
export function reviewBaseline(root: string, onDisk: Lock | null): Baseline {
  const last = committedLock(root);
  if (last !== null)
    return "lock" in last
      ? {
          text: last.lock.baseline,
          source: last.source,
          ...committedRemotes(root, last.lock),
        }
      : {
          text: "",
          source: last.source,
          ...(last.damaged
            ? { noRemotes: `the committed ${LOCK_FILE} can't be read` }
            : {}),
        };
  const remotes = remotesOnDisk(root, onDisk);
  if (!onDisk?.effective)
    return {
      text: "",
      source: "nothing yet: no policy was in effect",
      ...remotes,
    };
  return sha256(onDisk.baseline) === onDisk.effective.sha256
    ? {
        text: onDisk.baseline,
        source: `${LOCK_FILE} on disk (not a git repository)`,
        ...remotes,
      }
    : {
        text: "",
        source: `nothing: ${LOCK_FILE} on disk doesn't hold its own review`,
        ...remotes,
      };
}

/**
 * The lock as last committed, or why there is none to compare with; null
 * outside a git repository.
 */
function committedLock(
  root: string,
): { lock: Lock; source: string } | { source: string; damaged?: true } | null {
  const committed = git(root, ["show", `HEAD:./${LOCK_FILE}`]);
  if (committed.status === 0) {
    const lock = readLock(committed.stdout);
    return typeof lock === "string"
      ? {
          source: `nothing: the committed ${LOCK_FILE} can't be read`,
          damaged: true,
        }
      : { lock, source: `the last committed ${LOCK_FILE}` };
  }
  if (git(root, ["rev-parse", "--is-inside-work-tree"]).status === 0)
    return { source: `nothing yet: ${LOCK_FILE} isn't committed` };
  return null;
}

/**
 * The contracts (preview) a change is compared with, chosen as the policy's
 * baseline is: the lock as last committed, else the lock on disk.
 */
export function contractsReview(
  root: string,
  onDisk: Lock | null,
): { baseline: ContractsBaseline | null; source: string } {
  const last = committedLock(root);
  if (last !== null)
    return {
      baseline: "lock" in last ? (last.lock.contractsBaseline ?? null) : null,
      source: last.source,
    };
  return onDisk
    ? {
        baseline: onDisk.contractsBaseline ?? null,
        source: `${LOCK_FILE} on disk (not a git repository)`,
      }
    : { baseline: null, source: "nothing yet: no lock" };
}

/**
 * Run limits and budgets that now go ahead, or no longer go ahead, when the
 * control plane can't answer (`unreachable: allow`): each loosens what the
 * control plane holds while it is cut off.
 */
function unreachableChanges(
  before: Parameters<typeof unreachableAllowed>[0] | null,
  after: Parameters<typeof unreachableAllowed>[0],
) {
  const was = new Set(before ? unreachableAllowed(before) : []);
  const is = new Set(unreachableAllowed(after));
  return [
    ...[...is]
      .filter((id) => !was.has(id))
      .map(
        (id) =>
          `+ ${id}: goes ahead uncounted when the control plane can't answer (unreachable: allow)`,
      ),
    ...[...was]
      .filter((id) => !is.has(id))
      .map((id) => `- ${id}: blocks again when the control plane can't answer`),
  ];
}

/** The document last reviewed, or null before the first one. */
function reviewed(baseline: Baseline) {
  if (!baseline.text) return null;
  const result = compilePolicies([
    { name: "baseline.yaml", text: baseline.text },
  ]);
  return result.ok ? result.document : null;
}

/** Whether the project differs from what was last reviewed. */
export const changedSince = (baseline: Baseline, plan: ProjectPlan) =>
  (plan.effective !== null && plan.effective.text !== baseline.text) ||
  remotesChanged(baseline, plan);

/** A waiting module's own policy files, as they would be added. */
function pendingSources(plan: ProjectPlan, use: ModuleUse) {
  const rules = plan.resolution.inputs.filter(
    (input) =>
      input.kind === "catalog" &&
      input.id === use.id &&
      !/^kind: nodrail\.module\//m.test(input.text),
  );
  return [
    `${use.id}@${use.version}: not in effect until it has ${use.missing.join(", ")}. Its rules:`,
    ...rules.flatMap((input) => [
      `  ${input.path}`,
      ...input.text
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `    + ${reviewableLine(line)}`),
    ]),
  ];
}

/**
 * What the change does, for the person about to commit it: who gains or
 * loses which actions since the last review, then the effective policy's
 * lines. A module still waiting for values shows its own files instead,
 * since nothing of it is in effect yet.
 */
export function reviewText(baseline: Baseline, plan: ProjectPlan) {
  const lines: string[] = [];
  if (plan.effective) {
    const before = reviewed(baseline);
    const changes = permissionChanges(before, plan.effective.document);
    lines.push(
      `Permissions, compared with ${baseline.source}:`,
      ...indent(renderPermissionChanges(changes)),
    );
    const unanswered = unreachableChanges(before, plan.effective.document);
    if (unanswered.length > 0)
      lines.push(
        `When the control plane can't answer, compared with ${baseline.source}:`,
        ...unanswered.map((line) => `  ${reviewableLine(line)}`),
      );
    const diff = lineDiff(baseline.text, plan.effective.text);
    if (diff.length > 0)
      lines.push(
        "Effective policy:",
        ...diff.map((line) => `  ${reviewableLine(line)}`),
      );
  } else {
    lines.push("Permissions: pending until every module has its values.");
  }
  lines.push(...remoteLines(baseline, plan));
  for (const use of plan.pending) lines.push(...pendingSources(plan, use));
  return lines.join("\n");
}
