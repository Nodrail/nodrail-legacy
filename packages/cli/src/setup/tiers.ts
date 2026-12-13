import {
  evidenceOf,
  guardsOf,
  limitsOf,
  pathLocksOf,
  runLimitsOf,
  telemetryBudgetsOf,
  type PolicyDocument,
} from "@nodrail/sdk";
import {
  compilePolicies,
  ownLedgerGates,
  type ProjectSetup,
} from "@nodrail/sdk/yaml";
import { parse } from "yaml";
import { readProject, type ProposedProject } from "../project/project.ts";
import { keyNeedNotes } from "../contracts/check-subjects.ts";
import { keyOnlyNotes } from "../contracts/key-gates.ts";
import { effectiveDocument } from "./accountable.ts";
import { checkGateNotes } from "./check-gates.ts";
import type { Runtime } from "./state.ts";

/**
 * How settled each object is (docs/objects/README.md#stability-tiers).
 * Stable: the project and its lock, modules (packaged rules files), rules,
 * and gates on receipts; plan, apply, destroy and the Claude Code hook.
 * Grammar-only objects never reach a plan: `nodrail plan` refuses them.
 */
type Uses = {
  manifest: Record<string, unknown>;
  setup: ProjectSetup;
  document: PolicyDocument | null;
};

/** Each preview object, with how a plan tells the project uses it. */
const PREVIEW: [string, (uses: Uses) => boolean][] = [
  ["Agent", ({ setup }) => setup.agents.length > 0],
  ["Team", ({ setup }) => setup.teams.length > 0],
  ["Skill", ({ setup }) => setup.agents.some((each) => each.skills.length)],
  ["Connection", ({ setup }) => setup.connections.length > 0],
  ["Plugin", ({ setup }) => setup.plugins.length > 0],
  ["Shape", ({ manifest }) => "shapes" in manifest],
  ["Receipt", ({ manifest }) => "receipts" in manifest],
  [
    "Evidence",
    ({ manifest, document }) =>
      "evidence" in manifest ||
      (!!document &&
        "gates" in document &&
        document.gates.some((gate) => evidenceOf(gate).length > 0)),
  ],
  ["Check", ({ manifest }) => "checks" in manifest],
  ["Key", ({ manifest }) => "keys" in manifest],
  [
    "Budget",
    ({ document }) =>
      !!document &&
      (("budgets" in document && document.budgets.length > 0) ||
        limitsOf(document).length > 0 ||
        telemetryBudgetsOf(document).length > 0),
  ],
  ["Guard", ({ document }) => !!document && guardsOf(document).length > 0],
  [
    "Run limit",
    ({ document }) => !!document && runLimitsOf(document).length > 0,
  ],
  [
    "Path lock",
    ({ document }) => !!document && pathLocksOf(document).length > 0,
  ],
  ["Job", ({ manifest }) => "jobs" in manifest],
  ["Notification", ({ manifest }) => "notifications" in manifest],
  ["Query", ({ manifest }) => "queries" in manifest],
  ["Telemetry", ({ manifest }) => "telemetry" in manifest],
  ["Observe", ({ manifest }) => "observe" in manifest],
  ["Connect", ({ manifest }) => "connect" in manifest],
];

/** The hosts whose hook is stable. */
const STABLE_HOSTS: readonly Runtime[] = ["claude-code"];

const HOST_NAMES: Record<Runtime, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  copilot: "Copilot",
};

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * The preview objects this project uses, and its host when that hook is
 * preview, as one note for the plan; nothing when all of it is stable.
 */
export function tierNotes(input: {
  manifest: string | null;
  setup: ProjectSetup;
  effective: string | null;
  runtime: Runtime;
}): string[] {
  let manifest: Record<string, unknown> = {};
  try {
    manifest = record(parse(input.manifest ?? ""));
  } catch {
    // The plan has already said what is wrong with it.
  }
  const compiled = input.effective
    ? compilePolicies([{ name: "effective.yaml", text: input.effective }])
    : null;
  const uses = {
    manifest,
    setup: input.setup,
    document: compiled?.ok ? compiled.document : null,
  };
  const preview = PREVIEW.filter(([, used]) => used(uses)).map(
    ([name]) => name,
  );
  if (!STABLE_HOSTS.includes(input.runtime))
    preview.unshift(`the ${HOST_NAMES[input.runtime]} hook`);
  if (preview.length === 0) return [];
  return [
    `Preview, and may change in a minor release: ${preview.join(", ")}. Stable: rules, receipt gates, the lock, plan, apply and destroy, and the Claude Code hook. See https://nodrail.com/docs/objects#stability-tiers.`,
  ];
}

/** The gates on a saved query an older hook of a connected project decides alone. */
function connectedQueryNotes(policy: {
  setup: ProjectSetup;
  text: string | null;
}) {
  if (policy.setup.connect?.decide !== "cloud" || !policy.text) return [];
  const document = effectiveDocument(policy.text);
  return document
    ? ownLedgerGates(policy.text, document).map(({ message }) => message)
    : [];
}

/** What the plan notes about the policy: gates checks open, and tiers. */
export function policyNotes(
  input: Parameters<typeof checkGateNotes>[0] & {
    root: string;
    proposed?: ProposedProject;
  },
  policy: { setup: ProjectSetup; text: string | null },
  runtime: Runtime,
) {
  return [
    ...checkGateNotes(input, policy.text ?? "", runtime),
    ...keyNeedNotes(policy.text),
    ...keyOnlyNotes(effectiveDocument(policy.text ?? "")),
    ...connectedQueryNotes(policy),
    ...tierNotes({
      manifest: (input.proposed ?? readProject(input.root)).manifest,
      setup: policy.setup,
      effective: policy.text,
      runtime,
    }),
  ];
}
