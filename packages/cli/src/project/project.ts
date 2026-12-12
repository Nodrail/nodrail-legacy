import { reviewableLines } from "@nodrail/sdk/ledger";
import { hostRunContractProblems } from "../setup/mediated.ts";
import { readFileSync } from "node:fs";
import { manifestChecks } from "./check-result.ts";
import { join } from "node:path";
import { keysOf, type PolicyDocument } from "@nodrail/sdk";
import {
  jobKeyProblems,
  resolveProject,
  type Catalog,
  type ProjectHost,
  type PolicySource,
  type ProjectResolution,
} from "@nodrail/sdk/yaml";
import {
  asOnDisk,
  checksSource,
  queriesSource,
  contractHost,
  contractsSource,
  projectContracts,
} from "../contracts/sources.ts";
import { projectCases } from "../contracts/cases.ts";
import { CliError } from "../io.ts";
import { bundledCatalog } from "./catalog.ts";
import { effectivePolicy } from "./effective.ts";
import { folderHost } from "./host.ts";
import { contentFiles, declaresSetup } from "./workspace.ts";
import {
  LOCK_FILE,
  lockFor,
  MANIFEST_FILE,
  pinsOf,
  readLock,
  sha256,
  type Lock,
} from "./lockfile.ts";
import { refuseCheckSubjects } from "../contracts/check-subjects.ts";

function readOptional(path: string) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export type ProposedProject = { manifest: string; lock: Lock };

/** The project's manifest and lock as they are on disk. */
export function readProject(root: string) {
  const manifest = readOptional(join(root, MANIFEST_FILE));
  const lockText = readOptional(join(root, LOCK_FILE));
  const lock = lockText === null ? null : readLock(lockText);
  if (typeof lock === "string") throw new CliError(lock);
  return { manifest, lock, lockText };
}

/** Problems found while resolving, as one error naming each reference. */
function failOn(resolution: ProjectResolution) {
  if (resolution.problems.length === 0) return;
  throw new CliError(
    reviewableLines(
      resolution.problems.flatMap(({ ref, from, message }) => {
        // A YAML error shows the place in the file, on lines of its own.
        const [first, ...more] = message.startsWith("Not YAML: ")
          ? message.split("\n")
          : [message];
        return [`${ref}${from ? ` (in ${from})` : ""}: ${first}`, ...more];
      }),
    ),
  );
}

/**
 * The project with this manifest, resolved, and its declared contracts
 * (preview) compiled: null when it declares none. Reads only.
 */
export function resolveWithContracts(input: {
  root: string;
  manifest: string;
  previous: Lock | null;
  pins?: Record<string, string>;
  catalog: Catalog;
  /** Contract test cases to run too (`nodrail contracts test`). */
  cases?: unknown[];
}) {
  const files = folderHost(input.root);
  // The manifest under review may not be written yet: read it from here.
  const host: ProjectHost = {
    read: (path) =>
      path === MANIFEST_FILE ? input.manifest : files.read(path),
    real: (path) => (path === MANIFEST_FILE ? path : files.real(path)),
    list: (path) => files.list?.(path),
  };
  const read = contractHost(host, MANIFEST_FILE);
  const resolved = resolveProject({
    host: read.host,
    catalog: input.catalog,
    manifest: MANIFEST_FILE,
    pins: { ...pinsOf(input.previous), ...input.pins },
  });
  failOn(resolved);
  const resolution = asOnDisk(resolved, read.declared);
  const contracts = projectContracts(resolution, read.declared);
  return {
    resolution,
    contracts,
    tested:
      input.cases === undefined
        ? null
        : projectCases(resolution, read.declared, input.cases),
    /** The rule-file entry that carries the contracts to the hook, or null. */
    entry: contractsSource(resolution, read.declared, contracts),
  };
}

/**
 * Each job's brief fields against the keys the compiled policy declares,
 * the very set the hook reads (`keysOf`): nodrail.yaml's and any a
 * contract or rule file adds. The setup schema never sees them.
 */
function jobKeyChecks(resolution: ProjectResolution, document: PolicyDocument) {
  failOn({
    ...resolution,
    problems: resolution.setup.jobs.flatMap((job) =>
      jobKeyProblems(job, keysOf(document)).map((message) => ({
        ref: `jobs.${job.name}`,
        from: MANIFEST_FILE,
        message,
      })),
    ),
  });
}

/** What the project would be with this manifest: resolved, compiled, locked. */
export function planProject(input: {
  root: string;
  manifest: string;
  previous: Lock | null;
  pins?: Record<string, string>;
  catalog?: Catalog;
}) {
  const catalog = input.catalog ?? bundledCatalog();
  const { resolution, contracts, entry } = resolveWithContracts({
    ...input,
    catalog,
  });
  failOn({
    ...resolution,
    problems: hostRunContractProblems(
      resolution.setup.connections,
      contracts,
    ).map((problem) => ({ ...problem, from: MANIFEST_FILE })),
  });
  // The contracts go first, in their own entry: the hook reads them there.
  // The checks' pins go last: they name evidence the contracts declare.
  refuseCheckSubjects(input.manifest, input.root);
  const checks = checksSource(input.manifest);
  const withEntry = (sources: PolicySource[]) => {
    const queries = queriesSource(input.manifest, sources);
    return [
      ...(entry ? [entry] : []),
      ...sources,
      ...(checks ? [checks] : []),
      ...(queries ? [queries] : []),
    ];
  };
  const pending = resolution.modules.filter((use) => use.missing.length > 0);
  // What is in effect must compile. While a module waits for values, the
  // whole project is checked with stand-ins, so a file that layers over the
  // module is checked against it already.
  const checking =
    pending.length > 0 ? effectivePolicy(withEntry(resolution.checking)) : null;
  const compiled =
    pending.length === 0 && resolution.sources.length > 0
      ? effectivePolicy(withEntry(resolution.sources))
      : null;
  const document = (compiled ?? checking)?.document;
  if (document) jobKeyChecks(resolution, document);
  if (pending.length === 0 && compiled === null)
    throw new CliError(
      "The project has no rules yet. Add a module or a rules file.",
    );
  const effective = pending.length === 0 ? compiled : null;
  const declared = Object.fromEntries(manifestChecks(input.manifest));
  const lock = lockFor({
    resolution,
    manifest: { path: MANIFEST_FILE, text: input.manifest },
    catalog,
    effective: effective?.text ?? null,
    previous: input.previous,
    content: declaresSetup(resolution.setup)
      ? contentFiles(input.root, resolution.setup, sha256)
      : null,
    contracts,
    checks: declared,
  });
  return {
    resolution,
    catalog,
    effective,
    pending,
    lock,
    contracts,
    /** The checks this manifest declares, for the permission review. */
    checks: declared,
  };
}

export type ProjectPlan = ReturnType<typeof planProject>;

/**
 * Refuses a catalog module whose files differ from what the lock recorded
 * at the same version: a changed package is an error, never an update.
 */
export function checkIntegrity(previous: Lock | null, next: Lock) {
  for (const module of next.modules) {
    const locked = previous?.modules.find(
      (entry) => entry.id === module.id && entry.version === module.version,
    );
    if (!locked) continue;
    const same = JSON.stringify(locked.files) === JSON.stringify(module.files);
    if (same) continue;
    const changed = module.files
      .filter(
        (file) =>
          !locked.files.some(
            (entry) => entry.path === file.path && entry.sha256 === file.sha256,
          ),
      )
      .map((file) => file.path);
    throw new CliError(
      `${module.id}@${module.version} doesn't match nodrail.lock.yaml${changed.length ? ` (${changed.join(", ")})` : ""}. The installed package was changed; reinstall nodrail, or ask for another version with \`nodrail add ${module.id}@<version>\`.`,
    );
  }
}
