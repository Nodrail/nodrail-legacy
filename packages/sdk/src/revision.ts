// The revision the work is at, as the runtime observes it, for gate
// requirements with `subject: revision`: the commit, plus the uncommitted
// changes (tracked diffs, and untracked files that git doesn't ignore, by
// name and content). Two readings are equal only when nothing in the work
// tree changed between them. Anything that can't be read makes the
// revision unknown, never a match, with the reason and what to do. Node only.
//
// What git reads is the person's: their system and global config apply as
// they do for them (safe.directory, core.excludesFile, line endings). What
// an agent can change with an ordinary git command in the repository can't
// steer a reading: no fsmonitor, hook, textconv or external diff runs from
// any config, the caller's GIT_* variables are dropped, and the
// repository's own config may not include other files. The only filter
// driver that runs, from any config, is Git LFS's as `git lfs install`
// writes it; tracked files using any other make the revision unknown. The
// setup guard keeps agents from writing the person's git config.
// Files the index hides (assume-unchanged, skip-worktree, sparse checkout)
// are read from the work tree as their own part of the revision.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { hookWait } from "./hook-guard.ts";
import {
  DIFF_FLAGS,
  gitEnvironment,
  HARDENED_ARGS,
  PROBLEMS,
  repositoryConfig,
  filterProblem,
} from "./git-config.ts";

export {
  DIFF_FLAGS,
  filterProblem,
  GIT_LFS_FILTERS,
  gitEnvironment,
  HARDENED_ARGS,
  PROBLEMS,
  repositoryConfig,
} from "./git-config.ts";

/** All of git's work for one reading, so a hook stays inside its host's time limit. */
const TOTAL_MS = 5000;
/** Past this much diff, the revision is unknown rather than read slowly. */
const MAX_OUTPUT = 32 * 1024 * 1024;
/** Past this many untracked files, the revision is unknown. */
const MAX_UNTRACKED = 2000;
/** Index entries flagged assume-unchanged or skip-worktree, from `ls-files -v`. */
export function hiddenEntries(listed: Buffer | string): boolean {
  return /(?:^|\0)(?:[a-z]|S) /.test(listed.toString());
}

/**
 * One git command a reading needs, and what it gets back: constant
 * arguments (paths go on stdin), and the filter drivers to turn off.
 */
type Ask = { cwd: string; args: string[]; input?: string; filters?: string[] };
type Step<T> = Generator<Ask, T, Buffer | null>;
/** An ask in the work tree's top folder, after the hardened options. */
type Asking = (args: string[], input?: string) => Ask;

/** The paths the index hides, as the copy of the work must take them. */
export type Hidden = { changed: string[]; removed: string[] };

export type ReadResult = {
  digest: string | null;
  /** Why it can't be read, and what to do about it. */
  problem: string | null;
  /**
   * The work tree's top folder, HEAD, the repository's filter drivers
   * turned off, and the person's that apply.
   */
  root: string | null;
  head: string | null;
  filters: string[];
  drivers: string[];
  hidden: Hidden;
};

const unknown = (problem: string | null): ReadResult => ({
  digest: null,
  problem,
  root: null,
  head: null,
  filters: [],
  drivers: [],
  hidden: { changed: [], removed: [] },
});

const lines = (output: Buffer) =>
  output.toString("utf8").trim().split("\n").filter(Boolean);
const entries = (output: Buffer) =>
  output.toString("utf8").split("\0").filter(Boolean);

/**
 * The repository's filter driver a tracked file uses, if any: then git
 * would run the repository's own program, so the revision is unknown.
 */
function* usedFilter(
  root: string,
  filters: string[],
): Step<string | null | undefined> {
  if (!filters.length) return null;
  const tracked = yield {
    cwd: root,
    args: [...HARDENED_ARGS, "ls-files", "-z"],
    filters,
  };
  if (!tracked) return undefined;
  if (!tracked.length) return null;
  const attributes = yield {
    cwd: root,
    args: [...HARDENED_ARGS, "check-attr", "--stdin", "-z", "filter"],
    filters,
    input: tracked.toString("utf8"),
  };
  if (!attributes) return undefined;
  const answer = entries(attributes);
  for (let at = 2; at < answer.length; at += 3)
    if (filters.includes(answer[at]!)) return answer[at]!;
  return null;
}

/**
 * What the index hides, read from the work tree: each flagged file whose
 * content (cleaned as git would) differs from its index entry, a flagged
 * file gone from the tree (assume-unchanged only: sparse checkouts leave
 * skip-worktree files out), and flagged links and folders as they are.
 * Null when it can't be read; `part` empty when nothing differs.
 */
function* hiddenPart(
  root: string,
  ask: Asking,
): Step<{ part: string; hidden: Hidden } | null> {
  const hidden: Hidden = { changed: [], removed: [] };
  const flags = yield ask(["ls-files", "-v", "-z"]);
  if (!flags) return null;
  if (!hiddenEntries(flags)) return { part: "", hidden };
  const staged = yield ask(["ls-files", "-s", "-v", "-z"]);
  if (!staged) return null;
  const { marks, files } = flagged(root, staged, hidden);
  if (files.some(({ path }) => path.includes("\n"))) return null;
  if (files.length) {
    const hashed = yield ask(
      ["hash-object", "--stdin-paths"],
      `${files.map(({ path }) => path).join("\n")}\n`,
    );
    if (!hashed) return null;
    const oids = lines(hashed);
    files.forEach(({ path, oid }, index) => {
      if (oids[index] === oid) return;
      hidden.changed.push(path);
      marks.push(`${path}\0${oids[index]}`);
    });
  }
  return { part: marks.length ? `hidden\0${marks.join("\0")}` : "", hidden };
}

/**
 * The flagged entries of `ls-files -s -v -z`, as the work tree holds them:
 * marks for what is gone, a link or not a file, and the files to hash.
 */
function flagged(root: string, staged: Buffer, hidden: Hidden) {
  const marks: string[] = [];
  const files: { path: string; oid: string }[] = [];
  for (const entry of entries(staged)) {
    const [tag = "", mode = "", oid = ""] = entry.split(" ", 3);
    const path = entry.slice(entry.indexOf("\t") + 1);
    if (!/^(?:[a-z]|S)$/.test(tag)) continue;
    let stat;
    try {
      stat = lstatSync(join(root, path));
    } catch {
      if (tag !== "s" && tag !== "S") {
        hidden.removed.push(path);
        marks.push(`${path}\0removed`);
      }
      continue;
    }
    if (stat.isFile() && mode !== "120000") files.push({ path, oid });
    else {
      hidden.changed.push(path);
      marks.push(
        `${path}\0${stat.isSymbolicLink() ? `link ${readlinkSync(join(root, path))}` : "other"}`,
      );
    }
  }
  return { marks, files };
}

/** Untracked files by name and content, or null when they can't all be read. */
function* untracked(ask: Asking): Step<Buffer[] | string> {
  const others = yield ask([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (!others) return PROBLEMS.index;
  const names = entries(others);
  // A name with a newline can't go through --stdin-paths: unknown, not guessed.
  if (names.length > MAX_UNTRACKED || names.some((name) => name.includes("\n")))
    return PROBLEMS.untracked;
  if (!names.length) return [others];
  const contents = yield ask(
    ["hash-object", "--stdin-paths", "--no-filters"],
    `${names.join("\n")}\n`,
  );
  return contents ? [others, contents] : PROBLEMS.hashing;
}

function* reading(cwd: string): Step<ReadResult> {
  // Read from the top of the work tree: from a folder below it, ls-files
  // would list only that folder's untracked files, relative to it, and
  // hash-object would look for them from the top. Same work, same revision.
  const found = yield {
    cwd,
    args: [
      ...HARDENED_ARGS,
      "rev-parse",
      "--show-toplevel",
      "--verify",
      "-q",
      "HEAD",
    ],
  };
  const text = found?.toString("utf8").replace(/\r?\n$/, "") ?? "";
  const cut = text.lastIndexOf("\n");
  const root = text.slice(0, Math.max(cut, 0));
  const head = text.slice(cut + 1);
  if (cut < 0 || !root) return unknown(PROBLEMS.repository);
  const config = yield {
    cwd: root,
    args: ["config", "--list", "-z", "--show-scope"],
  };
  if (!config) return unknown(PROBLEMS.config);
  const { filters, drivers, problem } = repositoryConfig(config);
  if (problem) return unknown(problem);
  const ask: Asking = (args, input) => ({
    cwd: root,
    args: [...HARDENED_ARGS, ...args],
    input,
    filters,
  });
  const used = yield* usedFilter(root, filters);
  if (used === undefined) return unknown(PROBLEMS.index);
  if (used) return unknown(filterProblem(used));
  const hidden = yield* hiddenPart(root, ask);
  if (!hidden) return unknown(PROBLEMS.hashing);
  const diff = yield ask(["diff", "HEAD", "--binary", ...DIFF_FLAGS]);
  if (!diff) return unknown(PROBLEMS.diff);
  const others = yield* untracked(ask);
  if (typeof others === "string") return unknown(others);
  const parts = [Buffer.from(`${head}\n`), diff, ...others];
  if (hidden.part) parts.push(Buffer.from(hidden.part, "utf8"));
  return {
    digest: digestOf(parts),
    problem: null,
    root,
    head,
    filters,
    drivers,
    hidden: hidden.hidden,
  };
}

/** How long one reading may take in all. */
export type ReadOptions = { budgetMs?: number };

/** The reading, with git run synchronously: for hooks. */
export function readWorkRevision(
  cwd: string,
  options: ReadOptions = {},
): ReadResult {
  const deadline = Date.now() + hookWait(options.budgetMs ?? TOTAL_MS);
  const steps = reading(cwd);
  let next = steps.next();
  while (!next.done) {
    const { cwd: at, args, input, filters } = next.value;
    const left = deadline - Date.now();
    if (left <= 0) return unknown(PROBLEMS.time);
    const result = spawnSync("git", args, {
      cwd: at,
      env: gitEnvironment(process.env, filters),
      encoding: "buffer",
      timeout: left,
      maxBuffer: MAX_OUTPUT,
      windowsHide: true,
      // A Buffer: Node encodes string input with `encoding`, and "buffer"
      // isn't one, so a string here would make every untracked file unknown.
      ...(input === undefined ? {} : { input: Buffer.from(input, "utf8") }),
    });
    const output = result.error || result.status !== 0 ? null : result.stdout;
    if (output === null && Date.now() >= deadline)
      return unknown(PROBLEMS.time);
    next = steps.next(output);
  }
  return next.value;
}

/** One git command off the event loop: its output, or null. */
function gitAsync(
  ask: Ask,
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBytes?: number;
  },
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    if (options.timeoutMs <= 0) return resolve(null);
    const child = spawn("git", ask.args, {
      cwd: ask.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let failed = false;
    const timer = setTimeout(() => {
      failed = true;
      child.kill("SIGKILL");
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > (options.maxBytes ?? MAX_OUTPUT)) {
        failed = true;
        child.kill("SIGKILL");
      } else chunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(
      ask.input === undefined ? undefined : Buffer.from(ask.input, "utf8"),
    );
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(failed || code !== 0 ? null : Buffer.concat(chunks));
    });
  });
}

/**
 * The git commands the check runner's copy runs, by name: each one's
 * arguments are constant, and any path goes on stdin, so nothing a caller
 * passes ever becomes an argument git could read as an option.
 */
const COPY_COMMANDS = {
  tree: ["ls-tree", "-r", "-z", "--full-tree", "HEAD"],
  changes: [
    "diff",
    "HEAD",
    "--name-status",
    "-z",
    "--no-renames",
    ...DIFF_FLAGS,
  ],
  untracked: ["ls-files", "--others", "--exclude-standard", "-z"],
  filters: ["check-attr", "--stdin", "-z", "filter"],
  rawHashes: ["hash-object", "--no-filters", "--stdin-paths"],
  objects: ["cat-file", "--batch"],
} as const;
export type GitCommand = keyof typeof COPY_COMMANDS;

/** A named command's full arguments, the hardened options first. */
export const gitCommandArgs = (command: GitCommand) => [
  ...HARDENED_ARGS,
  ...COPY_COMMANDS[command],
];

/** Runs a named command off the event loop: its output, or null. */
export function runGit(
  cwd: string,
  command: GitCommand,
  options: {
    input?: string;
    filters?: readonly string[];
    timeoutMs: number;
    maxBytes?: number;
  },
): Promise<Buffer | null> {
  return gitAsync(
    { cwd, args: gitCommandArgs(command), input: options.input },
    {
      env: gitEnvironment(process.env, options.filters),
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes,
    },
  );
}

/** The reading, with git run off the event loop and its own time budget. */
export async function readWorkRevisionAsync(
  cwd: string,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const deadline = Date.now() + (options.budgetMs ?? TOTAL_MS);
  const steps = reading(cwd);
  let next = steps.next();
  while (!next.done) {
    const left = deadline - Date.now();
    if (left <= 0) return unknown(PROBLEMS.time);
    const env = gitEnvironment(process.env, next.value.filters);
    const output = await gitAsync(next.value, { env, timeoutMs: left });
    if (output === null && Date.now() >= deadline)
      return unknown(PROBLEMS.time);
    next = steps.next(output);
  }
  return next.value;
}

/**
 * `sha256:` over HEAD, the tracked changes against it and the untracked
 * files, or null when git can't say (no repository, no commit, out of time,
 * too much to read, or a repository whose own config could steer git).
 */
export function workRevision(cwd: string): string | null {
  return readWorkRevision(cwd).digest;
}

function digestOf(parts: Buffer[]) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(`${part.length}\n`).update(part);
  return `sha256:${hash.digest("hex")}`;
}

/** A full commit id as git prints it: 40 hex (SHA-1) or 64 hex (SHA-256). */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The revision `workRevision` reads on a clean checkout of `commit`: no
 * tracked change and no untracked file. Computed from the commit alone, so
 * a server can tie CI evidence for a commit to the exact local subject.
 * Null for anything that isn't a full lowercase commit id.
 */
export function cleanRevision(commit: string): string | null {
  if (!COMMIT.test(commit)) return null;
  const empty = Buffer.alloc(0);
  return digestOf([Buffer.from(`${commit}\n`), empty, empty]);
}
