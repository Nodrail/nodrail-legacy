// The Cloud hook's declared contracts: `nodrail apply` writes the
// compiled brief and input contracts to `.nodrail/contracts.json`, as it
// writes `connections.json`, and the hook sends what Cloud's rules read
// from them: the started agent's brief as its reporting projection in
// `params.brief`, an operation's input with classified fields as
// `[classified]`. The checking is the SDK's (`withContractFields`), loaded
// from its own file only for a call a contract covers, so the hook that
// runs on every call stays small and carries no schema or YAML library.
// Without the file nothing changes, and Cloud keeps a `where` on a brief
// closed. A contract that covers the call but can't be checked here blocks
// it: an unchecked brief must not reach Cloud as if it were valid.
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  CallContracts,
  ContractFields,
  contractFrom,
  receiptFor,
  withContractFields,
} from "./contract-fields.ts";
import { agentName } from "../names.ts";
import { nodrailDirectory, receiptText } from "../hook-runs.ts";
import { readFixedReceipt } from "./fixed-receipt.ts";
import type { CheckedReceipt } from "../shapes/receipt.ts";
import type { ActionDescriptor } from "./protocol.ts";
import type { Environment } from "./connection.ts";
import { readRegular, writeRegular } from "../regular-file.ts";

/** Where `nodrail apply` writes the contracts, from the project folder. */
export const CONTRACTS_FILE = ".nodrail/contracts.json";

/** Larger than any compiled closure; a bigger file isn't apply's. */
const MAX_BYTES = 1024 * 1024;

/** How far up from the session's folder the project folder may be. */
const MAX_DEPTH = 32;

type Chunk = {
  withContractFields: typeof withContractFields;
  receiptFor: typeof receiptFor;
  contractFrom: typeof contractFrom;
};

/** The SDK's checker: its own bundle next to the hook, or the source in tests. */
export const loadChecker = (): Promise<Chunk> => {
  const specifier = import.meta.url.endsWith(".ts")
    ? "./contract-fields.ts"
    : "./nodrail-hook-contracts.mjs";
  return import(specifier) as Promise<Chunk>;
};

/** The contracts file: the host's project folder, else the nearest above `cwd`. */
export const findContractsFile = (cwd: string, env: Environment) =>
  findProjectFile(cwd, env, CONTRACTS_FILE);

export function findProjectFile(cwd: string, env: Environment, name: string) {
  const project = env.CLAUDE_PROJECT_DIR?.trim();
  if (project) {
    const file = join(resolve(project), name);
    return existsSync(file) ? file : null;
  }
  let folder = resolve(cwd);
  for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
    const file = join(folder, name);
    if (existsSync(file)) return file;
    const parent = dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
  return null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The file's contracts, or why it can't be read. */
function readContracts(file: string): CallContracts | string {
  let raw: unknown;
  try {
    const text = readRegular(file);
    if (Buffer.byteLength(text) > MAX_BYTES) return "it is too large";
    raw = JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  if (!isRecord(raw) || raw.version !== 1) return "it isn't version 1";
  const { briefs, inputs, receipts } = raw;
  if (
    (briefs !== undefined && !isRecord(briefs)) ||
    (inputs !== undefined && !isRecord(inputs)) ||
    (receipts !== undefined && !isRecord(receipts))
  )
    return "its briefs, inputs or receipts aren't objects";
  return {
    ...(briefs ? { briefs: briefs as CallContracts["briefs"] } : {}),
    ...(inputs ? { inputs: inputs as CallContracts["inputs"] } : {}),
    ...(receipts ? { receipts: receipts as CallContracts["receipts"] } : {}),
  };
}

/** Whether a contract in the file covers this call: a brief or an input. */
function covers(contracts: CallContracts, action: ActionDescriptor) {
  const starts =
    (action.tool === "claude-code" || action.tool === "codex") &&
    action.operation === "agent" &&
    action.resource.kind === "agent";
  if (starts && Object.hasOwn(contracts.briefs ?? {}, action.resource.id))
    return true;
  return Object.hasOwn(
    contracts.inputs ?? {},
    `${action.tool}.${action.operation}`,
  );
}

const refused = (why: string): ContractFields => ({
  refusal: `Nodrail: ${why}, so this action is blocked.`,
});

/**
 * The action as Cloud should see it, or why it is refused before Cloud is
 * asked. Unchanged when no contracts file is there or none covers the call.
 */
export async function hookContractFields(
  action: ActionDescriptor,
  input: Record<string, unknown>,
  where: { cwd: string; env: Environment },
  load: () => Promise<Chunk> = loadChecker,
): Promise<ContractFields> {
  const file = findContractsFile(where.cwd, where.env);
  if (!file) return { action };
  const contracts = readContracts(file);
  if (typeof contracts === "string")
    return refused(
      `${CONTRACTS_FILE} can't be read (${contracts}); run nodrail apply`,
    );
  if (!covers(contracts, action)) return { action };
  let checker: Chunk;
  try {
    checker = await load();
  } catch {
    return refused(
      "this call has a declared contract and the hook couldn't load its checker",
    );
  }
  return checker.withContractFields(action, input, contracts);
}

/**
 * What a finished step sends: a declared receipt checked here, or a fixed
 * receipt's verdict, findings and usage. Never the block as written.
 */
export type HookReceipt =
  | { checked: CheckedReceipt }
  | {
      verdict: string | null;
      findings: string[];
      usage: { tokens?: number; usd?: number };
    };

/** A finish that carries nothing read: what goes when nothing could be read. */
const UNREAD = { verdict: null, findings: [], usage: {} };

/**
 * Where the hook keeps the receipt contracts Cloud gave it, one file per
 * agent holding the contract with the digest Cloud pins: Nodrail's own
 * folder (in the git directory, else ~/.nodrail), never the project's files.
 */
const cacheFile = (where: Where, key: string, name: string) =>
  join(
    nodrailDirectory(where.cwd, where.env),
    "receipt-contracts",
    key,
    `${name}.json`,
  );

function cached(where: Where, key: string, name: string): unknown {
  try {
    return JSON.parse(readRegular(cacheFile(where, key, name)));
  } catch {
    return undefined;
  }
}

/** Keeps Cloud's copy, or drops it when Cloud has none for the agent now. */
function keep(where: Where, key: string, name: string, contract: unknown) {
  try {
    const file = cacheFile(where, key, name);
    if (!contract) return rmSync(file, { force: true });
    mkdirSync(dirname(file), { recursive: true });
    writeRegular(file, JSON.stringify(contract));
  } catch {
    // Without the copy, the next finish asks Cloud again.
  }
}

type Where = { cwd: string; env: Environment };

export type ReceiptSources = {
  load?: () => Promise<Chunk>;
  /** Cloud's current contract for the agent: `{ contract }`. */
  current?: () => Promise<unknown>;
  /** Ask Cloud even when a copy is here: Cloud said it is out of date. */
  fresh?: boolean;
  /**
   * Whose copies: a short hash of the Cloud and credential, so two
   * projects or environments on one machine never share one.
   */
  cache?: string;
};

/** Where the contract a receipt was read with came from. */
export type ContractSource = "file" | "copy" | "cloud" | null;

/**
 * The agent's receipt contract as the hook has it: the contracts file's,
 * else the copy Cloud gave, else Cloud's own, which is then kept. Undefined
 * when there is none to be had, with a note when Cloud couldn't be asked.
 */
async function contractOf(
  where: Where,
  name: string,
  contracts: CallContracts | null,
  sources: ReceiptSources,
): Promise<{ raw: unknown; note: string | null; source: ContractSource }> {
  const key = sources.cache ?? "default";
  if (!sources.fresh) {
    if (Object.hasOwn(contracts?.receipts ?? {}, name))
      return { raw: contracts!.receipts![name], note: null, source: "file" };
    const copy = cached(where, key, name);
    if (copy !== undefined || !sources.current)
      return { raw: copy, note: null, source: copy ? "copy" : null };
  }
  if (!sources.current) return { raw: undefined, note: null, source: null };
  try {
    const { contract } = (await sources.current()) as { contract?: unknown };
    keep(where, key, name, contract);
    return { raw: contract, note: null, source: "cloud" };
  } catch {
    return {
      raw: undefined,
      note: `Nodrail: can't get ${name}'s receipt contract. Run nodrail apply.`,
      source: null,
    };
  }
}

/**
 * What goes when the checker can't load: a fixed receipt read by the
 * hook's own reader, so no gate on it closes; a declared one with nothing
 * read, and the person told.
 */
function withoutChecker(
  message: string,
  name: string,
  raw: unknown,
  note: string | null,
) {
  const fixed = raw ? null : readFixedReceipt(message);
  return fixed
    ? { receipt: fixed, note }
    : { receipt: UNREAD, note: `Nodrail: can't read ${name}'s receipt.` };
}

/**
 * A finished step's receipt for Cloud, read here and never sent as
 * written. The agent's receipt contract comes from the contracts file
 * `nodrail apply` writes, else from the copy Cloud gave this machine, else
 * from Cloud itself (`current`), which is then kept. With one, the receipt
 * is sent checked: only what the contract shares, text redacted and
 * capped. With none it is read
 * as a fixed receipt: verdict, findings and usage. When the checker can't
 * load, a fixed receipt is still read for those, and a declared one goes
 * with nothing read; `note` says what the person should do. Null receipt
 * when there is nothing to send.
 */
export async function hookReceipt(
  message: string,
  agent: string,
  where: Where,
  sources: ReceiptSources = {},
): Promise<{
  receipt: HookReceipt | null;
  note: string | null;
  source?: ContractSource;
}> {
  const file = findContractsFile(where.cwd, where.env);
  const read = file && readContracts(file);
  const contracts = typeof read === "object" ? read : null;
  const name = agentName(agent);
  const { raw, note, source } = await contractOf(
    where,
    name,
    contracts,
    sources,
  );
  if (!raw && receiptText(message, agent) === null)
    return { receipt: null, note };
  const chunk = await (sources.load ?? loadChecker)().catch(() => null);
  if (!chunk) return withoutChecker(message, name, raw, note);
  const contract = raw ? (chunk.contractFrom(raw) ?? undefined) : undefined;
  // A copy that isn't a contract, or whose digest isn't its shape's, is
  // no copy: Cloud is asked for the real one.
  if (raw && !contract && sources.current && !sources.fresh)
    return hookReceipt(message, agent, where, { ...sources, fresh: true });
  const receipt = chunk.receiptFor(message, contract, agent);
  return { receipt, note, source };
}
