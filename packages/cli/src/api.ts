import type { SigningKeys } from "./api-signing-keys.ts";
import type { QueryAnswer } from "@nodrail/sdk";
import { DEFAULT_CONTROL_PLANE_URL } from "@nodrail/sdk/yaml";
/**
 * A small client for Nodrail's personal API (`/api/v1`, `ndp_` tokens). The
 * command line and the MCP server both use it, so each call is written once.
 */

export const DEFAULT_URL = DEFAULT_CONTROL_PLANE_URL;

export { visible, visibleLines } from "@nodrail/sdk/ledger";

export type Scope =
  | "read"
  | "rules:write"
  | "agents:manage"
  | "members:manage"
  | "workspace:settings"
  | "inventory:write";

export type Me = {
  token: {
    id: string;
    name: string;
    prefix: string;
    scopes: Scope[];
    created_at: string;
    expires_at: string | null;
    last_used_at: string | null;
  };
  person: { name: string };
  workspace: { id: string; name: string; slug: string };
  role: string;
  effective_scopes?: Scope[];
  can: { read: boolean; rules_write: boolean };
  environments: { slug: string; name: string; default: boolean }[];
};

export type Page<T> = { items: T[]; next_cursor: string | null };

export type ActivityEvent = {
  id: string;
  occurred_at: string;
  code: string;
  outcome: string;
  label: string;
  actor: { kind: string; name: string | null; via?: string | null };
  agent_key: string | null;
  action: {
    tool_key: string;
    operation_key: string;
    resource: string;
    reference: string;
  } | null;
  subject: string | null;
  detail: string | null;
  [field: string]: unknown;
};

export type Run = {
  id: string;
  key: string;
  /** The run's keys declared `share: cloud`, by name (`issue: ENG-123`). */
  keys?: Record<string, string>;
  agent_key: string | null;
  status: string;
  steps: number;
  actions: number;
  waiting: number;
  held: number;
  last_activity_at: string;
  /** Set while a person or a loop guard has the run stopped. */
  stop?: RunStop | null;
  /** The declared job the run is; `outcome` null while it runs. */
  job?: { name: string; outcome: string | null } | null;
  [field: string]: unknown;
};

export type RunStop = {
  at: string;
  by: { kind: "person"; name: string } | { kind: "guard"; guard: string };
  reason: string;
};

export type Preview = {
  pins_current?: boolean;
  catalog_removed?: string[];
  agent_changes?: { added: string[]; changed: string[]; removed: string[] };
  publishes_policy?: boolean;
  workspace_lock_current?: boolean;
  policy_counts?: { added: number; changed: number; removed: number };
  takeover?: {
    project_id: string;
    hosts: { id: string; name: string }[];
  } | null;
  issues: { line: number; column: number; message: string }[];
  warnings: { line: number; column: number; message: string }[];
  policy_revision: number;
  file_digest: string;
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: number;
};

/** The repository project and lock a policy is published from. */
export type ManagedSource = {
  project_id: string;
  revision: string;
  policy_revision: string | null;
};

export type LiveRules = {
  environment: string;
  policy_revision: number;
  published_at: string | null;
  published_by: string | null;
  managed: ManagedSource | null;
  source_digest: string | null;
  managed_agent_keys?: string[] | null;
  workspace_lock_current?: boolean;
  /** What the server reads beyond 0.12.0 (CONTROL_PLANE_FEATURES); absent from older ones. */
  features?: string[];
};

export type Published = {
  policy_revision: number;
  added: number;
  changed: number;
  removed: number;
};

/** The workspace revision a team intends for a project, in an environment. */
export type IntendedRevision = {
  entry_agent?: string;
  project: string;
  project_id: string;
  revision: string;
  policy_revision: string | null;
  files: { path: string; sha256: string }[];
  published_by: string;
  published_at: string;
};

/** An evidence verifier: who may submit externally verified evidence. */
export type Verifier = {
  id: string;
  name: string;
  kind: string;
  repository: string;
  jobWorkflowRef: string;
  environments: string[];
  audience: string;
  revokedAt: string | null;
  [field: string]: unknown;
};

export type Declarations = {
  project_id: string;
  agents: { key: string; description: string | null }[];
};
export type Machine = {
  id: string;
  runtime: "claude-code" | "codex" | "copilot";
  credential?: string;
};
export type ProjectApply = {
  yaml: string;
  policy_revision: number;
  file_digest?: string;
  replace_live?: boolean;
  intended: ReturnType<
    typeof import("./project/revision-bindings.ts").revisionBindings
  > &
    Pick<
      IntendedRevision,
      | "project"
      | "project_id"
      | "revision"
      | "policy_revision"
      | "files"
      | "entry_agent"
    >;
  declarations: Declarations;
  machine?: Machine & {
    expected_credential: string | null;
    proposed_credential?: { prefix: string; digest: string };
  };
};

export type Query = Record<string, string | string[] | number | undefined>;

/** An answer from the API that isn't a success, with its code and request id. */
export class ApiError extends Error {
  readonly detail?: string;
  readonly origin?: string;

  constructor(
    readonly status: number,
    readonly code: string,
    readonly requestId: string | null,
    { detail, origin }: { detail?: string; origin?: string } = {},
  ) {
    super(`${code}${requestId ? ` (request ${requestId})` : ""}`);
    this.name = "ApiError";
    this.detail = detail;
    this.origin = origin;
  }
}

export type ApiOptions = {
  token: string;
  url?: string;
  workspace?: string;
  /** An environment's slug; the workspace's default when left out. */
  environment?: string;
  fetch?: typeof fetch;
};

const enc = encodeURIComponent;

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function failure(status: number, body: unknown, origin: string) {
  const error = (
    body as { error?: { code?: string; request_id?: string; message?: string } }
  )?.error;
  return new ApiError(
    status,
    error?.code ?? `HTTP_${status}`,
    error?.request_id ?? null,
    { detail: error?.message, origin },
  );
}

/**
 * The URL with any slashes at its end removed. A loop, not a regular
 * expression, so a URL of many slashes takes no longer than its length.
 */
export function withoutTrailingSlashes(url: string) {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end -= 1;
  return url.slice(0, end);
}

export class NodrailApi {
  readonly url: string;
  private readonly token: string;
  private readonly workspace: string | undefined;
  private readonly environment: string | undefined;
  private readonly fetcher: typeof fetch;

  constructor(options: ApiOptions) {
    this.url = withoutTrailingSlashes(options.url ?? DEFAULT_URL);
    this.token = options.token;
    this.environment = options.environment;
    this.workspace = options.workspace;
    this.fetcher = options.fetch ?? fetch;
  }

  private async call<T>(
    method: "GET" | "POST",
    path: string,
    options: { query?: Query; body?: object; scoped?: boolean } = {},
  ): Promise<T> {
    const query: Query = { workspace: this.workspace, ...options.query };
    if (options.scoped !== false && this.environment)
      query.environment = this.environment;
    const response = await this.fetcher(this.target(path, query), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        authorization: `Bearer ${this.token}`,
        accept: "application/json",
        ...(options.body ? { "content-type": "application/json" } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    const parsed = parseJson(await response.text());
    if (!response.ok) throw failure(response.status, parsed, this.url);
    return parsed as T;
  }

  private target(path: string, query: Query) {
    const target = new URL(`${this.url}/api/v1${path}`);
    for (const [name, value] of Object.entries(query))
      if (Array.isArray(value))
        for (const each of value) target.searchParams.append(name, each);
      else if (value !== undefined && value !== "")
        target.searchParams.set(name, String(value));
    return target;
  }

  me() {
    return this.call<Me>("GET", "/me", { scoped: false });
  }

  activity(query: Query = {}) {
    return this.call<Page<ActivityEvent>>("GET", "/activity", { query });
  }

  event(id: string) {
    return this.call<ActivityEvent>("GET", `/activity/${enc(id)}`);
  }

  runs(query: Query = {}) {
    return this.call<Page<Run>>("GET", "/runs", { query });
  }

  run(id: string) {
    return this.call<Run & { timeline: unknown[] }>("GET", `/runs/${enc(id)}`);
  }

  /** The step query, over what Cloud keeps: never unshared text. */
  steps(query: Query = {}) {
    return this.call<QueryAnswer>("GET", "/runs/steps", { query });
  }

  /** A run's whole page but its timeline: usage, budgets, guards, stop, live, overlaps, PR. */
  runOverview(id: string) {
    return this.call<Run & Record<string, unknown>>(
      "GET",
      `/runs/${enc(id)}/overview`,
    );
  }

  /** Spend today, cost per surviving PR, active, stuck and stopped runs, conflicts. */
  dashboard() {
    return this.call<Record<string, unknown>>("GET", "/overview/dashboard");
  }

  /** Measured spend by model, person, project or agent over a range. */
  spend(query: Query = {}) {
    return this.insight("spend", query);
  }

  /** The runs active now, their conflicts and a merge order. */
  activeRuns(query: Query = {}) {
    return this.call<Record<string, unknown>>("GET", "/runs/active", { query });
  }

  /** Merged PRs in a range, with their run's measured cost. */
  // Keep this small GET wrapper on one line to stay under the API client's file-size limit.
  // prettier-ignore
  outcomes(query: Query = {}) { return this.call<Record<string, unknown>>("GET", "/outcomes", { query }); }

  insights(days?: number) {
    return this.insight("", { days });
  }

  runReport(days?: number) {
    return this.insight("report", { days });
  }
  outcomeInsights(query: Query = {}) {
    return this.insight("outcomes", query);
  }

  private insight(path: string, query: Query) {
    return this.call<Record<string, unknown>>(
      "GET",
      `/insights${path ? `/${path}` : ""}`,
      { query },
    );
  }

  rules() {
    return this.call<{ environment: string; yaml: string }>("GET", "/rules");
  }

  previewRules(
    yaml: string,
    declarations?: Declarations,
    intended?: ProjectApply["intended"],
  ) {
    return this.call<Preview>("POST", "/rules/preview", {
      body: { yaml, declarations, intended },
    });
  }

  enrollmentStatus(project_id: string, machine: Machine) {
    return this.call<{
      valid: boolean;
      fresh: boolean;
      installation_id: string | null;
      current_credential: string | null;
    }>("POST", "/projects/enrollment", { body: { project_id, machine } });
  }

  reconcileEnrollment(
    project_id: string,
    machine_id: string,
    generation: string,
  ) {
    return this.call<{ status: "revoked" | "never_activated" }>(
      "POST",
      "/projects/enrollment/reconcile",
      { body: { project_id, machine_id, generation } },
    );
  }

  cliWorkspaces() {
    return this.call<Page<{ slug: string }>>("GET", "/cli/workspaces", {
      scoped: false,
      query: { workspace: undefined },
    });
  }

  applyProject(body: ProjectApply) {
    return this.call<{
      published: Published | null;
      enrollment: {
        installation_id: string;
        credential: string | null;
        credential_generation?: string | null;
      } | null;
    }>("POST", "/projects/apply", { body });
  }

  logout() {
    return this.call<{ ok: true }>("POST", "/cli/logout", { scoped: false });
  }

  /** Evidence verifiers, revoked ones too (`read`). */
  verifiers() {
    return this.call<Page<Verifier>>("GET", "/verifiers");
  }

  intendedRevision(projectId: string) {
    return this.call<{ revision: IntendedRevision | null }>(
      "GET",
      "/workspace-revisions",
      { query: { project_id: projectId } },
    );
  }

  publishRevision(body: {
    project: string;
    project_id: string;
    revision: string;
    policy_revision: string | null;
    files: { path: string; sha256: string }[];
  }) {
    return this.call<{ revision: IntendedRevision; previous: string | null }>(
      "POST",
      "/workspace-revisions",
      { body },
    );
  }

  publishRules(
    yaml: string,
    preview: Pick<Preview, "policy_revision" | "file_digest">,
    managed?: ManagedSource,
  ) {
    return this.call<Published>("POST", "/rules/publish", {
      body: {
        yaml,
        policy_revision: preview.policy_revision,
        file_digest: preview.file_digest,
        ...(managed ? { managed } : {}),
      },
    });
  }

  /** The keys this workspace's access answers are signed with. */
  signingKeys = () => this.call<SigningKeys>("GET", "/signing-keys");

  /** What is live in the environment, and the project and lock it came from. */
  liveRules(workspaceRevision?: string) {
    return this.call<LiveRules>("GET", "/rules/live", {
      query: { workspace_revision: workspaceRevision },
    });
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The API names requests by UUID, not by the REQ- reference shown on screen. */
export const isUuid = (value: string) => uuid.test(value);
