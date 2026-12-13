import { sameNameNotes } from "./own-servers.ts";
import { agentSources, sourceSteps, type SourcePlan } from "./agent-sources.ts";
import { hasLegacySetup, LEGACY_HINT } from "./legacy.ts";
import { nameCollisionNotes } from "./name-collisions.ts";
import { launcherCheck } from "./launcher.ts";
import { HOST_NAMES } from "./state.ts";
import type { ProjectSetup, SetupConnection } from "@nodrail/sdk/yaml";
import { jobNotes } from "@nodrail/sdk/yaml";
import { withheldTokenNotes } from "../jobs/token-notes.ts";
import { frozenPolicy, setupOf } from "../commands/project.ts";
import type { Preview } from "../api.ts";
import type { Env } from "../config.ts";
import { CliError } from "../io.ts";
import { LOCK_FILE, MANIFEST_FILE } from "../project/lockfile.ts";
import {
  bindingNotes,
  changeLines,
  contractChanges,
} from "../contracts/changes.ts";
import type { CompiledContracts } from "../contracts/engine.ts";
import {
  planProject,
  readProject,
  type ProposedProject,
} from "../project/project.ts";
import { codexSetup, MIN_CODEX } from "./codex.ts";
import { copilotHookChecks, copilotSetup, MIN_COPILOT } from "./copilot.ts";
import { hostLosses } from "./host-losses.ts";
import { versionCheck } from "./tools.ts";

export { atLeast, findOnPath } from "./tools.ts";
import {
  claudeCodeSetup,
  MIN_CLAUDE,
  type DesiredFile,
  type DesiredSettings,
} from "./claude-code.ts";
import { claudeSteps } from "./claude-settings.ts";
import type { UsageOwned } from "./claude-usage-settings.ts";
import { claudeUsageSettings, type UserUsagePlan } from "./user-usage.ts";
import { managedChecks } from "./managed.ts";
import { pinChecks } from "./connection-pins.ts";
import { goneDataNotes, telemetryNote } from "./connections.ts";
import { planProblems } from "./mediated.ts";
import { keeping } from "./originals.ts";
import { connectNotes } from "./connect.ts";
import { workspaceIdFor } from "./workspace-id.ts";
import { setupFiles } from "./project-files.ts";
import { appliedPins, pinsKeys } from "./signing-pins.ts";
import {
  planFileSteps,
  type Owner,
  type Step,
  type StepAction,
} from "./steps.ts";
import { runningHere, testedCheck } from "./tested.ts";
import {
  claudePluginNote,
  codexInstallChecks,
  originChecks,
} from "./plugins.ts";
import { accountableHere, type Accountable } from "./accountable.ts";
import { policyNotes } from "./tiers.ts";
import { lockedRevision, stateNotes, type Revision } from "./status.ts";
import {
  hostState,
  readState,
  STATE_FILE,
  type Runtime,
  type SetupState,
} from "./state.ts";

export type { Step, StepAction };
/** Something the host needs, and whether it's there. */
/**
 * A check `plan` shows. One not ok blocks; one unverified doesn't, but says
 * what wasn't proven here.
 */
export type Check = {
  name: string;
  ok: boolean;
  detail: string;
  /** The detail line by line, when it is meant to have several. */
  lines?: string[];
  unverified?: boolean;
};

export type SetupPlan = {
  runtime: Runtime;
  /** Every host nodrail.yaml sets up: with more than one, commands need `--runtime`. */
  runtimes: readonly Runtime[];
  /** The Agents read from host files, each resolved and pinned by digest. */
  sources: SourcePlan[];
  team: string;
  /** The agent a session starts as, or null when it is the person's own. */
  entry: string | null;
  /** Whether nodrail.yaml asks to start the host once it is set up. */
  start: boolean;
  checks: Check[];
  steps: Step[];
  /** Why apply can't go ahead, beyond a failed check or a conflict. */
  problems: string[];
  notes: string[];
  /** What apply would write, in the order of `steps`. */
  files: DesiredFile[];
  /** Files shared with the person's own entries, as apply would write them. */
  merged: Record<string, Record<string, unknown>>;
  /** The tool connections, for the checks that start them. */
  connections: SetupConnection[];
  /** Where decisions are sent, for the secret checks and the status. */
  telemetry: ProjectSetup["telemetry"];
  /** The Nodrail the project is connected to, for the credential check. */
  connect: ProjectSetup["connect"];
  /** Whether the connection pins the keys the control plane signs with. */
  pinsKeys: boolean;
  /** The project's stable id, which a published policy is tied to. */
  projectId: ProjectSetup["id"];
  agents: ProjectSetup["agents"];
  catalogRules: ReadonlySet<string>;
  observeNames: boolean;
  contracts: CompiledContracts | null;
  remoteChanges?: Preview;
  state: SetupState | null;
  /** The reviewed revision the setup is made from, as the lock records it. */
  revision: Revision;
  /** Claude Code: the marketplaces and plugins its settings switch on. */
  claudePlugins: { marketplaces: string[]; enabled: string[] };
  /**
   * Claude Code: the usage telemetry `env` names and headers helper that are
   * nodrail's (it adds them, or set them before); not the person's own.
   */
  claudeUsage: UsageOwned | null;
  /** Claude Code: the person's own user settings, outside the project. */
  userUsage: UserUsagePlan | null;
  /** The setup's plugins, for the hook command and the checks. */
  plugins: ProjectSetup["plugins"];
  /** Numeric budgets and evidence requirements (engine level 5), as enforced here. */
  accountable: Accountable;
};

/** Whether apply could go ahead: every check passes, nothing conflicts. */
export const isReady = (plan: SetupPlan) =>
  plan.problems.length === 0 &&
  plan.checks.every((check) => check.ok) &&
  plan.steps.every((step) => step.action !== "conflict");

/** What planSetup reads from. */
export type SetupInput = {
  root: string;
  home: string;
  env: Env;
  /** A reviewed manifest and lock still in memory. */
  proposed?: ProposedProject;
  /** Planned by `apply` while it holds the project. */
  held?: boolean;
  /** The host `--runtime` names, when nodrail.yaml lists more than one. */
  runtime?: string;
  /** Where an administrator's files are, for tests: by default, the system's. */
  managed?: { claude?: string; codex?: string; profile?: string };
  /** This run's answer on usage telemetry, and whether apply couldn't ask. */
  usageTelemetry?: boolean;
  usageUnasked?: boolean;
  /** What a `from` file says that an Agent can't carry stops apply. */
  strict?: boolean;
  /** The keys the control plane signs with; without, those applied before. */
  pins?: readonly string[];
  /** The connected workspace's id, once the control plane said it. */
  workspaceId?: string;
};

/**
 * What `nodrail apply` would do here, found by reading only: the files the
 * host needs, compared with the disk and with what nodrail wrote before, and
 * the tools it needs, looked for on PATH.
 */
export function planSetup(input: SetupInput): SetupPlan {
  const { root } = input;
  const checks: Check[] = [];
  const policy = lockedPolicy(input, checks);
  const { setup } = policy;
  const runtime = chooseRuntime(setup.runtimes, input.runtime);
  const base = { ...projectBase(input, setup), runtime, checks };
  const host = hostSetup(runtime, {
    ...input,
    ...policy,
    effective: policy.text ?? "",
  });
  checks.push(...hostChecks(input, runtime, setup, host.check));
  checks.push(
    ...managedChecks(runtime, {
      root,
      setup,
      settings: host.settings,
      managed: input.managed,
    }),
  );
  const pinning = pinsKeys(setup, policy.text);
  const files = setupFiles(host.files, setup, base.revision, {
    locked: policy.text !== null,
    workspaceId: workspaceIdFor(input, setup, policy.text ?? ""),
    pins: pinning ? (input.pins ?? appliedPins(root, base.state)) : [],
  });
  const level5 = accountableHere(
    { ...input, decide: setup.connect?.decide },
    runtime,
    policy.text ?? "",
    files,
  );
  const { userUsage, settings } = claudeUsageSettings(input, host.settings);
  const owner = { ...base, links: setup.links };
  const reviewed = reviewFiles(root, owner, files, settings);
  const sources = agentSources(root, setup, base.state, input.strict === true);
  const losses = hostLosses(runtime, setup, policy.text ?? "");
  const parts = [sources, host, level5, losses, keeping(input, host)];
  return {
    ...base,
    sources: sources.sources,
    steps: sourceSteps(reviewed.steps, sources.sources, runtime),
    problems: planProblems(parts, setup, policy),
    notes: [
      ...sources.notes,
      ...notesFor(input, { setup, files }, host.skipped),
      ...sameNameNotes(runtime, setup.connections, input),
      ...losses.notes,
      ...(runtime === "claude-code" ? claudePluginNote(setup) : []),
      ...stateNotes({ ...base, runtime }, reviewed.steps),
      ...goneDataNotes(hostState(base.state, runtime)?.data, setup),
      ...policy.contractNotes,
      ...policyNotes(input, policy, runtime),
    ],
    files,
    merged: reviewed.merged,
    connections: setup.connections,
    telemetry: setup.telemetry,
    connect: setup.connect,
    pinsKeys: pinning,
    projectId: setup.id,
    agents: setup.agents,
    catalogRules: policy.catalogRules,
    observeNames: setup.observe.names,
    contracts: policy.contracts,
    claudePlugins: pluginNames(host.settings),
    claudeUsage: reviewed.usage,
    userUsage,
    plugins: setup.plugins,
    accountable: level5,
  };
}

/** What the plan says of the project itself, whichever host it is for. */
function projectBase({ root, proposed }: SetupInput, setup: ProjectSetup) {
  if (setup.team === null)
    throw new CliError(`${MANIFEST_FILE} has no Team to start.`);
  return {
    runtimes: setup.runtimes,
    team: setup.team.name,
    entry: setup.team.entry,
    start: setup.start,
    state: readState(root),
    revision: lockedRevision(root, proposed?.lock),
  };
}

function reviewFiles(
  root: string,
  base: Owner,
  files: DesiredFile[],
  settings: ReturnType<typeof hostSetup>["settings"],
) {
  const steps = planFileSteps(root, base, files);
  const merged: Record<string, Record<string, unknown>> = {};
  let usage: UsageOwned | null = null;
  if (settings)
    for (const each of claudeSteps(
      root,
      hostState(base.state, base.runtime)?.settings,
      settings,
    )) {
      steps.push(each.step);
      if (each.value) merged[each.step.path] = each.value;
      if (each.usage) usage = each.usage;
    }
  return { steps, merged, usage };
}

/** What the host needs, and whether its program is there. */
function hostSetup(
  runtime: Runtime,
  input: {
    root: string;
    setup: ProjectSetup;
    effective: string;
    inputs: string[];
    contracts: CompiledContracts | null;
    env: Env;
  },
) {
  const { env } = input;
  if (runtime === "copilot")
    return {
      ...copilotSetup(input),
      settings: null,
      check: versionCheck("copilot", MIN_COPILOT, "install Copilot CLI", env),
    };
  return runtime === "codex"
    ? {
        ...codexSetup(input),
        settings: null,
        check: versionCheck("codex", MIN_CODEX, "install Codex", env),
      }
    : {
        ...claudeCodeSetup(input),
        check: versionCheck("claude", MIN_CLAUDE, "install Claude Code", env),
      };
}

/** The host's checks: its program, nodrail, Codex's plugins, the profile. */
function hostChecks(
  input: { root: string; home: string; env: Env },
  runtime: Runtime,
  setup: ProjectSetup,
  host: Check,
) {
  return [
    host,
    launcherCheck(input.env),
    ...(runtime === "copilot" ? copilotHookChecks(input) : []),
    ...(runtime === "codex"
      ? codexInstallChecks({
          root: input.root,
          setup,
          env: input.env,
          home: input.home,
        })
      : []),
    ...profileCheck(setup, runtime, host),
    ...pinChecks(setup),
    ...originChecks(setup),
  ];
}

/** Claude Code's marketplaces and plugins its settings switch on. */
const pluginNames = (settings: DesiredSettings | null) => ({
  marketplaces: Object.keys(settings?.plugins.marketplaces ?? {}),
  enabled: Object.keys(settings?.plugins.enabled ?? {}),
});

/** The tested-versions check, when nodrail.yaml names them. */
function profileCheck(setup: ProjectSetup, runtime: Runtime, host: Check) {
  const running = runningHere(runtime, host.ok ? host.detail : null);
  const tested = testedCheck(setup.tested, runtime, running);
  return tested ? [tested] : [];
}

/** What the plan says beside its steps: who is left out, and telemetry. */
function notesFor(
  { root, home, env }: { root: string; home: string; env: Env },
  { setup, files }: { setup: ProjectSetup; files: readonly { path: string }[] },
  skipped: string[],
) {
  const telemetry = telemetryNote(home, root, setup);
  return [
    ...skipped.map(
      (name) =>
        `Agent ${name} isn't on team ${setup.team!.name}; it isn't set up.`,
    ),
    ...nameCollisionNotes(root, setup),
    `apply records what it writes in ${STATE_FILE}.`,
    ...(telemetry ? [telemetry] : []),
    ...connectNotes(setup),
    ...jobNotes(setup.jobs),
    ...withheldTokenNotes(setup, files),
    ...(hasLegacySetup(root, home, env) ? [LEGACY_HINT] : []),
  ];
}

/**
 * The host to set up: the one nodrail.yaml names, or, when it lists both,
 * the one `--runtime` picks. A host it doesn't list is refused.
 */
export function chooseRuntime(
  listed: readonly Runtime[],
  asked: string | undefined,
): Runtime {
  if (listed.length === 0)
    throw new CliError(
      `${MANIFEST_FILE} doesn't say which host to set up. Add runtime: claude-code, runtime: codex, or runtimes: [claude-code, codex].`,
    );
  if (asked === undefined) {
    if (listed.length === 1) return listed[0]!;
    throw new CliError(
      `${MANIFEST_FILE} sets up ${listed.map((name) => HOST_NAMES[name]).join(" and ")}: say which with ${listed.map((name) => `--runtime ${name}`).join(" or ")}.`,
    );
  }
  const found = listed.find((name) => name === asked);
  if (found === undefined)
    throw new CliError(
      `${MANIFEST_FILE} doesn't set up ${asked}; it lists ${listed.join(", ")}.`,
    );
  return found;
}

/** The locked policy, or the setup alone with a failed check saying why. */
function lockedPolicy(
  input: {
    root: string;
    home: string;
    held?: boolean;
    proposed?: ProposedProject;
  },
  checks: Check[],
): {
  text: string | null;
  catalogRules: ReadonlySet<string>;
  setup: ProjectSetup;
  inputs: string[];
  contracts: CompiledContracts | null;
  /** Each agent's contracts, and how they differ from an out-of-date lock. */
  contractNotes: string[];
} {
  try {
    const { workspace, ...frozen } = frozenPolicy(input);
    checks.push({
      name: "policy",
      ok: true,
      detail: "matches nodrail.lock.yaml",
    });
    if (workspace) checks.push({ name: "workspace", ...workspace });
    return { ...frozen, contractNotes: bindingNotes(frozen) };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const project = input.proposed ?? readProject(input.root);
    if (project.manifest === null) throw error;
    checks.push({ name: "policy", ok: false, detail: error.message });
    const plan = planProject({
      root: input.root,
      manifest: project.manifest,
      previous: project.lock,
    });
    const contractNotes = [
      ...bindingNotes(setupOf(plan)),
      ...changeLines(
        contractChanges(
          project.lock?.contractsBaseline ?? null,
          plan.contracts,
        ),
        LOCK_FILE,
      ),
    ];
    return { text: null, ...setupOf(plan), contractNotes };
  }
}
