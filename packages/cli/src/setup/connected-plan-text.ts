import { reviewableLines } from "@nodrail/sdk/ledger";
import { connectUrl } from "./connect.ts";
import { isReady, type Check, type SetupPlan } from "./plan.ts";
import { remotePlanLines } from "./remote-plan-text.ts";
import { changesUserSettings, type UserUsageStep } from "./user-usage.ts";

/** What a check found; only one that says `lines` has more than one. */
export const checkDetail = ({ detail, lines }: Check) =>
  reviewableLines(lines ?? [detail]);

export const setupChangeCount = (plan: SetupPlan) =>
  plan.steps.filter(({ action }) => action !== "keep" && action !== "conflict")
    .length + Number(changesUserSettings(plan.userUsage?.step));

const USER_MARKS: Record<UserUsageStep["action"], string> = {
  create: "+",
  update: "~",
  keep: "=",
  remove: "-",
  conflict: "!",
  ask: "?",
  skip: "?",
  off: "=",
};

/**
 * The change to the person's own Claude Code user settings, on its own
 * lines: it is outside the project, and every project here shares it.
 */
export function userUsageLines(step: UserUsageStep | null | undefined) {
  if (!step) return [];
  return [
    "",
    "Outside this project: your Claude Code user settings",
    `  ${USER_MARKS[step.action]} ${step.path}  ${step.why}`,
  ];
}

export const setupChangesLabel = (count: number) =>
  `${count} setup change${count === 1 ? "" : "s"} on this machine`;

export function connectedPlanHeading(plan: SetupPlan, project: string) {
  const { connect } = plan;
  return connect?.decide === "cloud"
    ? `Plan for project ${project} (${plan.runtime}) · ${connect.workspace}/${connect.environment} at ${connectUrl(connect)}`
    : null;
}

export function connectedPlanText(
  plan: SetupPlan,
  options: {
    project: string;
    footer: boolean;
    apply: string;
    publishes: boolean;
  },
) {
  const { connect, checks, problems, steps } = plan;
  const files = setupChangeCount(plan);
  const live = checks.filter(
    ({ name, ok }) =>
      !ok ||
      [
        "live policy",
        "machine enrollment",
        "intended revision",
        "webhook notifications",
        "signing keys",
      ].includes(name),
  );
  const ready = isReady(plan);
  const next = !ready
    ? "Nothing was changed. Fix what is marked ! first."
    : files || options.publishes
      ? `Nothing was changed. ${options.apply} makes these changes.`
      : "Nothing to change. Nothing was changed.";
  return reviewableLines([
    connectedPlanHeading(plan, options.project) ?? "",
    ...live.flatMap((check) =>
      `  ${!check.ok ? "!" : check.unverified ? "?" : "✓"} ${checkDetail(check)}`.split(
        "\n",
      ),
    ),
    ...remotePlanLines(plan, false),
    `Setup: ${setupChangesLabel(files)}${connect?.enforce === "watch" ? " (watch mode)" : ""}.`,
    ...(plan.connections.length
      ? [`Tool connections to check on apply: ${plan.connections.length}.`]
      : []),
    ...steps
      .filter(({ action }) => action === "conflict")
      .map(({ path, why }) => `  ! ${path}: ${why}`),
    ...problems.map((problem) => `  ! ${problem}`),
    ...userUsageLines(plan.userUsage?.step),
    ...(options.footer ? [next, "Use --details for the full plan."] : []),
  ]);
}
