import { createHash } from "node:crypto";
import {
  COORDINATED_DOCUMENT_VERSION,
  COORDINATION_ENGINE_LEVEL,
} from "@nodrail/sdk";
import {
  compilePolicies,
  declaredChecks,
  GENERAL_ENGINE_LEVEL,
  isRemote,
  QUERY_ENGINE_LEVEL,
  readsHistory,
  readsQueries,
  REMOTE_CONNECTION_ENGINE_LEVEL,
  UNREACHABLE_ENGINE_LEVEL,
  CALLS_ENGINE_LEVEL,
  usesCallLimits,
  SHARED_ENGINE_LEVEL,
  usesHostRunConnection,
  usesLevel13,
  usesGeneralForm,
  usesUnreachable,
  type Catalog,
  type ProjectResolution,
} from "@nodrail/sdk/yaml";
import { Document, isScalar, parse, Scalar, visit } from "yaml";
import { z } from "zod";
import type { CheckConfig } from "./check-result.ts";
import { workspaceDigest, type Hashed } from "./workspace.ts";
import { lockedContracts } from "../contracts/changes.ts";
import {
  ACCOUNTABLE_ENGINE_LEVEL,
  type CompiledContracts,
  type ResolvedShape,
} from "../contracts/engine.ts";

const isRecord = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const MANIFEST_FILE = "nodrail.yaml";
export const LOCK_FILE = "nodrail.lock.yaml";
/** A policy-only project's lock. */
const LOCK_SCHEMA = 1;
/** A setup's lock: the policy, and the whole workspace the hosts get. */
const LOCK_WORKSPACE = 2;

/** Text is hashed as UTF-8; bytes as they are. */
export const sha256 = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

const hashed = z.object({ path: z.string(), sha256: z.string() }).strict();

const lockShape = z
  .object({
    lock: z.union([z.literal(LOCK_SCHEMA), z.literal(LOCK_WORKSPACE)]),
    engine: z.number().int(),
    manifest: hashed,
    modules: z.array(
      z
        .object({
          id: z.string(),
          version: z.string(),
          with: z.record(z.string(), z.string()),
          missing: z.array(z.string()),
          files: z.array(hashed),
        })
        .strict(),
    ),
    files: z.array(hashed),
    edges: z.array(z.object({ from: z.string(), to: z.string() }).strict()),
    order: z.array(z.string()),
    effective: z.object({ sha256: z.string() }).strict().nullable(),
    /**
     * The reviewed workspace: one digest over every file above, the
     * catalog's included, and the instructions and skill files listed here.
     */
    workspace: z
      .object({ sha256: z.string(), files: z.array(hashed) })
      .strict()
      .optional(),
    /**
     * Declared contracts (preview), only when the project declares any: the
     * engine's digests of every shape, projection and the whole closure.
     */
    contracts: z
      .object({
        dialect: z.literal(1),
        digest: z.string(),
        shapes: z.record(
          z.string(),
          z.object({ contract: z.string(), projection: z.string() }).strict(),
        ),
      })
      .strict()
      .optional(),
    /** The contracts last reviewed, resolved, to classify the next change. */
    contractsBaseline: z
      .object({
        bindings: z.record(
          z.string(),
          z
            .object({
              surface: z.string(),
              shape: z.string().nullable(),
              digest: z.string(),
            })
            .strict(),
        ),
        agents: z.record(
          z.string(),
          z
            .object({
              receipt: z.string().nullable(),
              implicit: z.boolean(),
              brief: z.string().nullable(),
            })
            .strict(),
        ),
        shapes: z.record(z.string(), z.custom<ResolvedShape>(isRecord)),
      })
      .strict()
      .optional(),
    /** The effective policy last reviewed, to show what the next change does. */
    baseline: z.string(),
  })
  .strict()
  .refine(
    (lock) => (lock.lock === LOCK_WORKSPACE) === (lock.workspace !== undefined),
  )
  .refine(
    (lock) =>
      (lock.contracts === undefined) === (lock.contractsBaseline === undefined),
  );

export type Lock = z.infer<typeof lockShape> & {
  /**
   * The checks with `subject: none` as last locked, whole, for the next
   * permission review: they run as the person, outside the work. Empty
   * when there are none; absent when an older nodrail wrote the lock.
   */
  checks?: Record<string, CheckConfig>;
  /** Its checks line can't be read, or there are several: `checks` is absent. */
  unreadChecks?: true;
};

const HEADER = `# Written by \`nodrail add\` and \`nodrail policy lock\`. Commit it with
# nodrail.yaml. \`nodrail policy export --frozen\` checks every file below
# against it and refuses to export anything that differs.
`;

/**
 * The checks go in a comment: a lock key an older nodrail doesn't know makes
 * it refuse the whole lock (0.13.2 calls it damaged), and it skips this. It
 * is one line of ASCII JSON, so no command in it can end the line.
 */
const CHECKS = "# checks: ";
const checksLine = (checks: Lock["checks"]) =>
  checks === undefined
    ? ""
    : `${CHECKS}${JSON.stringify(checks).replace(
        /[\u007f-\uffff]/g,
        (each) => `\\u${each.charCodeAt(0).toString(16).padStart(4, "0")}`,
      )}\n`;

/** The checks a lock's comment line records, if it has one, and only one. */
function checksIn(text: string): Pick<Lock, "checks" | "unreadChecks"> {
  const lines = text.split(/\r?\n/).filter((line) => line.startsWith(CHECKS));
  if (lines.length === 0) return {};
  // nodrail writes one: with more, none says which was reviewed.
  if (lines.length > 1) return { unreadChecks: true };
  try {
    // Read as nodrail.yaml is, so a default added since is no change.
    const checks = declaredChecks.safeParse(
      JSON.parse(lines[0]!.slice(CHECKS.length)),
    ).data;
    return checks ? { checks } : { unreadChecks: true };
  } catch {
    return { unreadChecks: true };
  }
}

/**
 * The checks a lock records: those about nothing in the work. None is said
 * too (`{}`), so a line taken out isn't read as a project that had none.
 */
const checksFor = (checks: Record<string, CheckConfig>) =>
  Object.fromEntries(
    Object.entries(checks).filter(([, check]) => check.subject === "none"),
  );

/**
 * The engine level a lock asks for, so a nodrail that can't read its policy
 * refuses it, and one that can is never refused for being older: level 5,
 * what every lock has said since locks have had a level, 6 once the
 * effective policy uses level 6 syntax (document version 5), or 7 once it
 * has a requirement with only `where` or a receipt with no verdict role,
 * 9 once a connection is a remote server, 10 once a gate reads a saved
 * query, 11 once a run limit or budget says `unreachable: allow`, 12 once
 * a run limit counts calls, and 13 once the policy or a connection uses
 * what that level adds. A project that uses none of it keeps its
 * lock byte for byte.
 */
function engineFor(effective: string | null, resolution: ProjectResolution) {
  const compiled = effective
    ? compilePolicies([{ name: "effective.yaml", text: effective }])
    : null;
  const document = compiled?.ok ? compiled.document : null;
  const { connections } = resolution.setup;
  if (connections.some((each) => usesHostRunConnection(each.spec)))
    return SHARED_ENGINE_LEVEL;
  // The newest syntax first: a lock asks for the highest level it uses.
  const newest = document
    ? NEWER_LEVELS.find(([uses]) => uses(document))
    : undefined;
  if (newest) return newest[1];
  if (connections.some((each) => isRemote(each.spec)))
    return REMOTE_CONNECTION_ENGINE_LEVEL;
  if (!compiled) return ACCOUNTABLE_ENGINE_LEVEL;
  if (document && usesGeneralForm(document)) return GENERAL_ENGINE_LEVEL;
  return document?.version === COORDINATED_DOCUMENT_VERSION
    ? COORDINATION_ENGINE_LEVEL
    : ACCOUNTABLE_ENGINE_LEVEL;
}

type CompiledDocument = Extract<
  ReturnType<typeof compilePolicies>,
  { ok: true }
>["document"];

/** Policy syntax newer than a remote connection's level, newest first. */
const NEWER_LEVELS: [(document: CompiledDocument) => boolean, number][] = [
  [usesLevel13, SHARED_ENGINE_LEVEL],
  [usesCallLimits, CALLS_ENGINE_LEVEL],
  [usesUnreachable, UNREACHABLE_ENGINE_LEVEL],
  [readsQueries, QUERY_ENGINE_LEVEL],
  [readsHistory, QUERY_ENGINE_LEVEL],
];

/** The lock for a resolved project. Same inputs, same bytes, on any machine. */
export function lockFor(input: {
  resolution: ProjectResolution;
  manifest: { path: string; text: string };
  catalog: Catalog;
  effective: string | null;
  previous: Lock | null;
  /** A setup's instructions and skill files; null for a policy alone. */
  content: Hashed[] | null;
  /** The declared contracts (preview), or null: the lock then has none. */
  contracts?: CompiledContracts | null;
  /** The checks nodrail.yaml declares. */
  checks?: Record<string, CheckConfig>;
}): Lock {
  const { resolution, manifest, catalog, effective, content } = input;
  const lock: Lock = {
    lock: content === null ? LOCK_SCHEMA : LOCK_WORKSPACE,
    engine: engineFor(effective, resolution),
    manifest: { path: manifest.path, sha256: sha256(manifest.text) },
    modules: resolution.modules
      .map((use) => {
        const module = catalog.find(
          (entry) => entry.id === use.id && entry.version === use.version,
        );
        return {
          id: use.id,
          version: use.version,
          with: use.bindings,
          missing: use.missing,
          files: Object.entries(module?.files ?? {})
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([path, text]) => ({ path, sha256: sha256(text) })),
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    files: resolution.inputs.flatMap((file) =>
      file.kind === "local" && file.path !== manifest.path
        ? [{ path: file.path, sha256: sha256(file.text) }]
        : [],
    ),
    edges: resolution.edges,
    order: resolution.sources.map((source) => source.name),
    effective: effective === null ? null : { sha256: sha256(effective) },
    baseline: effective ?? input.previous?.baseline ?? "",
    checks: checksFor(input.checks ?? {}),
  };
  // Contracts and the workspace go before the baseline, which is long.
  const { baseline, ...rest } = lock;
  const declared = input.contracts ? lockedContracts(input.contracts) : {};
  const withContracts: Lock = { ...rest, ...declared, baseline };
  if (content === null) return withContracts;
  const { contracts, contractsBaseline } = withContracts;
  return {
    ...rest,
    workspace: {
      sha256: workspaceDigest(sourcesOf(withContracts, content), sha256),
      files: content,
    },
    ...(contracts ? { contracts, contractsBaseline } : {}),
    baseline,
  };
}

/**
 * What the workspace digest covers: every file the lock records, each by its
 * path, catalog files by module, and the effective policy compiled from them,
 * so another engine's policy is another revision.
 */
export function sourcesOf(lock: Lock, content: Hashed[]): Hashed[] {
  return [
    ...(lock.effective
      ? [{ path: "<effective policy>", sha256: lock.effective.sha256 }]
      : []),
    lock.manifest,
    ...lock.files,
    ...lock.modules.flatMap((module) =>
      module.files.map((file) => ({
        path: `${module.id}@${module.version}/${file.path}`,
        sha256: file.sha256,
      })),
    ),
    ...content,
    // The contracts' closure, by the engine's digest: the same files read by
    // another engine are another revision.
    ...(lock.contracts
      ? [
          {
            path: "<contracts>",
            sha256: lock.contracts.digest.replace(/^sha256:/, ""),
          },
        ]
      : []),
  ];
}

/**
 * The lock as text. Hashes are quoted: one that happens to be all digits
 * would otherwise read back as a number.
 */
export function lockText({ checks, ...lock }: Lock) {
  // Said to whoever reads a lock, never written to one.
  delete lock.unreadChecks;
  const document = new Document(lock);
  visit(document, {
    Pair(_key, pair) {
      if (
        isScalar(pair.key) &&
        pair.key.value === "sha256" &&
        isScalar(pair.value)
      )
        pair.value.type = Scalar.QUOTE_DOUBLE;
    },
  });
  return (
    HEADER +
    checksLine(checks) +
    document.toString({ lineWidth: 0, blockQuote: "literal" })
  );
}

/** Whether two locks pin the same, whichever nodrail wrote each. */
export const sameLock = (a: Lock, b: Lock) =>
  lockText({ ...a, checks: undefined }) ===
  lockText({ ...b, checks: undefined });

/** The lock, or a reason it can't be read. */
export function readLock(text: string): Lock | string {
  let value: unknown;
  try {
    value = parse(text);
  } catch {
    return "nodrail.lock.yaml is not YAML";
  }
  if (
    value !== null &&
    typeof value === "object" &&
    "lock" in value &&
    value.lock !== LOCK_SCHEMA &&
    value.lock !== LOCK_WORKSPACE
  )
    return `nodrail.lock.yaml uses lock format ${String(value.lock)}; this nodrail reads ${LOCK_SCHEMA} and ${LOCK_WORKSPACE}. Update nodrail.`;
  const lock = lockShape.safeParse(value);
  if (!lock.success) return "nodrail.lock.yaml is damaged";
  return { ...lock.data, ...checksIn(text) };
}

export const pinsOf = (lock: Lock | null) =>
  Object.fromEntries((lock?.modules ?? []).map((m) => [m.id, m.version]));
