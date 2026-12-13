// Which run a hook event belongs to, and where the local run files are kept.
// No zod and no YAML: the Cloud hook bundles this and must stay small.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { hookTimeLeft, hookWait } from "./hook-guard.ts";
import { OPEN_MS, readIfThere } from "./replace-file.ts";
import { nonEmptyText } from "./text.ts";
import { readGrowing, writeRegular } from "./regular-file.ts";

export type Environment = Record<string, string | undefined>;

/** Run keys are at most this long, as runs take them. */
const MAX_KEY = 200;

/** How long one git command may take before the hook stops waiting. */
const GIT_TIMEOUT_MS = 5000;

/**
 * Whatever git prints, or "" when it fails or isn't there. A git that
 * doesn't answer in time throws: guessing "not a repository" then would
 * keep the run somewhere else (~/.nodrail) and lose its history.
 */
export function git(cwd: string, args: string[]) {
  const result = printed(cwd, args);
  return result.status === 0 ? result.stdout.trim() : "";
}

function printed(cwd: string, args: string[]) {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    // Zero would mean no limit.
    timeout: Math.max(
      1,
      Math.min(GIT_TIMEOUT_MS, Math.floor(hookTimeLeft() - 1_000)),
    ),
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT")
    throw new Error(
      `git didn't answer in time, so the run's history can't be found.`,
    );
  return { status: result.status, stdout: result.stdout ?? "" };
}

/** Git's folders for a folder, as git prints them, and its HEAD commit. */
type GitPlace = { common: string; own: string; head: string | null };

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** Asked once per process: a hook lives for one event and asks many times. */
const places = new Map<string, GitPlace>();

/**
 * The shared git folder, the worktree's own and the commit HEAD names, from
 * one git process; null outside git. Only a folder with a commit is kept: one
 * that isn't a repository yet, or has no commit, is asked again.
 */
export function gitPlace(cwd: string): GitPlace | null {
  const kept = places.get(cwd);
  if (kept) return kept;
  // Before the first commit it fails on HEAD, having printed the folders.
  const said = printed(cwd, [
    "rev-parse",
    "--git-common-dir",
    "--git-dir",
    "HEAD",
  ]).stdout.split("\n");
  const [common, own, head] = said;
  if (common && own && head && OID.test(head) && said.length === 4) {
    const place = { common, own, head };
    places.set(cwd, place);
    return place;
  }
  // Outside git it prints nothing at all: no need to ask again.
  if (!common) return null;
  // No commit yet: git repeats the word it couldn't resolve.
  if (own && head === "HEAD" && said.length === 4)
    return { common, own, head: null };
  // A folder's name git can't print on one line.
  const ask = (what: string) => git(cwd, ["rev-parse", what]);
  const shared = ask("--git-common-dir");
  const commit = ask("HEAD");
  return shared
    ? {
        common: shared,
        own: ask("--git-dir"),
        head: OID.test(commit) ? commit : null,
      }
    : null;
}

/**
 * Where Nodrail keeps local files for this folder: `nodrail` in the shared git
 * directory, so worktrees share it and it is never committed, or ~/.nodrail
 * outside git, the home folder read from `env` (HOME) like everything else
 * the hook is given.
 */
export function nodrailDirectory(cwd: string, env: Environment = process.env) {
  const place = gitPlace(cwd);
  if (!place) return join(env.HOME || homedir(), ".nodrail");
  return join(resolve(cwd, place.common), "nodrail");
}

/**
 * The first root commit HEAD descends from. Finding it walks the whole
 * history, so each worktree keeps its HEAD commit's in its git folder: a
 * commit's roots never change, unless a replace ref (`git replace`) gives a
 * commit other parents, and then the one kept stands until HEAD moves. A
 * shallow clone's do, when it is deepened, so nothing is kept for one.
 */
function rootCommit(cwd: string, { common, own, head }: GitPlace) {
  if (!head) return undefined;
  const whole = !existsSync(join(resolve(cwd, common), "shallow"));
  const file = join(resolve(cwd, own), "nodrail", "root");
  const [commit, kept = ""] = whole ? readWords(file) : [];
  if (commit === head && OID.test(kept)) return kept;
  const [root] = git(cwd, ["rev-list", "--max-parents=0", head])
    .split("\n")
    .filter(Boolean)
    .sort();
  if (root && whole)
    try {
      // A reader that sees half of it finds the root again.
      mkdirSync(dirname(file), { recursive: true });
      writeRegular(file, `${head} ${root}`);
    } catch {
      // Not kept: found again next time.
    }
  return root;
}

function readWords(file: string) {
  try {
    return readGrowing(file).split(" ");
  } catch {
    return [];
  }
}

/**
 * Where this machine keeps the leases of limits `across: machine` for the
 * repository `cwd` is in: one folder per repository under ~/.nodrail/leases,
 * named by a digest of its first root commit, so every clone and worktree of
 * it on this machine share it and no remote setting moves it; before its
 * first commit, of its origin's host/owner/name, else of its shared git
 * folder. Null outside git. The setup guard keeps agents' commands out of
 * the whole folder.
 */
export function machineLeaseDirectory(
  cwd: string,
  env: Environment = process.env,
) {
  const place = gitPlace(cwd);
  if (!place) return null;
  const root = rootCommit(cwd, place);
  const which = root ? `root:${root}` : unrooted(cwd, place.common);
  const name = createHash("sha256").update(which).digest("hex").slice(0, 32);
  return join(machineLeasesRoot(env), name);
}

/** What names a repository with no commit yet: its origin, else its folder. */
function unrooted(cwd: string, common: string) {
  const remote = repositoryName(git(cwd, ["remote", "get-url", "origin"]));
  return remote
    ? `remote:${caseless(remote)}`
    : `local:${resolve(cwd, common)}`;
}

/** Hosts whose owner and repository names ignore case. */
const CASELESS_HOSTS = new Set(["github.com", "gitlab.com", "bitbucket.org"]);

const caseless = (name: string) =>
  CASELESS_HOSTS.has(name.split("/")[0] ?? "") ? name.toLowerCase() : name;

/** The folder every repository's machine leases are kept under. */
export const machineLeasesRoot = (env: Environment = process.env) =>
  join(env.HOME || homedir(), ".nodrail", "leases");

/**
 * Where the check runner makes its clean copies: `checks` in the person's
 * ~/.nodrail, so the MCP server and the setup guard (which protects it
 * like the ledger) find the same folder whatever temp folder each process
 * is given. It is outside every work tree, and the runner refuses it when a
 * folder above holds a node_modules a resolver climbing from a copy would
 * load from.
 */
export function checksDirectory(env: Environment = process.env) {
  return join(env.HOME || homedir(), ".nodrail", "checks");
}

/**
 * The event's field that keeps where the hook placed the call (`placeCall`).
 * A host never sends it, and the hook always writes its own over it.
 */
const PLACED = "nodrail_place";

/** The folder a call is counted in, and the one its session started in. */
type Placed = { folder: string; start: string } | { problem: string };

/** The shared git folder `cwd` is in, by its real path; null outside git. */
function sharedGit(cwd: string) {
  const place = gitPlace(cwd);
  return place && realPath(resolve(cwd, place.common));
}

/** A path with its links followed, or as it is when it isn't there. */
export function realPath(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * The folder a call is counted in: the one the host says it runs in, only
 * while that is a work tree of `project`'s own repository, so each worktree
 * keeps its branch. Anywhere else (outside git, a nested repository, another
 * clone, git's own folder, a folder that isn't there) is the project itself:
 * on some hosts the agent picks the call's folder, and it must not pick which
 * stops, limits and budgets hold. A relative NODRAIL_LEDGER is the project's.
 */
function placedIn(project: string, folder: string | null, env: Environment) {
  if (!folder || folder === project) return project;
  if (env.NODRAIL_LEDGER && !isAbsolute(env.NODRAIL_LEDGER)) return project;
  const shared = sharedGit(project);
  // Git says what is a work tree: one can be inside a bare repository's folder.
  const own =
    shared !== null &&
    shared === sharedGit(folder) &&
    git(folder, ["rev-parse", "--is-inside-work-tree"]) === "true";
  return own ? folder : project;
}

/**
 * The event with where its call is counted: in `project`, whose policy
 * judges it. `session` is the folder the session started in, when the host
 * gives each call a folder of its own (Codex): a run not pinned yet is named
 * there. A project that can't be found is said wherever it is asked for.
 */
export function placeCall<T extends Record<string, unknown>>(
  event: T,
  { project, session }: { project: string; session?: string },
  env: Environment,
): T {
  let placed: Placed;
  try {
    if (!existsSync(project))
      throw new Error(`the project's folder (${project}) isn't there.`);
    const folder = placedIn(project, nonEmptyText(event.cwd), env);
    const start = session ? placedIn(project, session, env) : folder;
    placed = { folder, start };
  } catch (error) {
    placed = { problem: (error as Error).message };
  }
  return { ...event, [PLACED]: placed };
}

function placedOf(event: object) {
  const placed = (event as { [PLACED]?: Placed })[PLACED];
  if (placed && "problem" in placed) throw new Error(placed.problem);
  return placed;
}

/**
 * The folder whose stops, limits, budgets and leases hold for a call. Never
 * where its relative paths are, nor the work it is about: see `asSent`.
 */
export const callFolder = (event: { cwd?: unknown }) =>
  placedOf(event)?.folder ?? nonEmptyText(event.cwd) ?? process.cwd();

/**
 * The event as the host sent it, read where the call runs: the work its gates
 * are about (its steps, its evidence, its revision) is that folder's. A gate
 * met by the project's work says nothing about another repository's.
 */
export function asSent<T extends object>(event: T): T {
  const { [PLACED]: _, ...sent } = event as T & { [PLACED]?: Placed };
  return sent as T;
}

/** `asSent`, for an event still as text; what isn't one is left as it is. */
export function textAsSent(stdin: string) {
  try {
    const event = JSON.parse(stdin) as unknown;
    return event && typeof event === "object"
      ? JSON.stringify(asSent(event))
      : stdin;
  } catch {
    return stdin;
  }
}

/** Whether a call runs away from where it is counted. */
export function isAway(event: { cwd?: unknown }) {
  const placed = placedOf(event);
  const there = nonEmptyText(event.cwd) ?? process.cwd();
  return !!placed && (placed.folder !== there || placed.start !== there);
}

/**
 * Whether a call can be in two runs: the one it is counted in and the one it
 * runs in. Also in its own project, for a session whose first call ran
 * elsewhere, which has a pin of each (see `callPlaces`).
 */
export function mayBeInTwoRuns(
  event: { cwd?: unknown; session_id?: unknown },
  env: Environment,
) {
  if (isAway(event)) return true;
  if (!placedOf(event)) return false;
  return !!pinnedApart(event, env, ledgerDirectory(callFolder(event), env));
}

/** The run a call is counted in: `runKey`, where its session is. */
export const callRun = (
  event: { cwd?: unknown; session_id?: unknown },
  env: Environment,
  found: { pin?: boolean; directory?: string; known?: string | null } = {},
) => {
  const session = nonEmptyText(event.session_id);
  const sent = nonEmptyText(event.cwd) ?? process.cwd();
  const placed = placedOf(event);
  return placed
    ? projectRun(placed.start, sent, { ...found, session, env })
    : runKey(sent, session, env, found);
};

/** The call's placement, for an event read as another one. */
export const placementOf = (event: object) => {
  const placed = (event as { [PLACED]?: Placed })[PLACED];
  return placed ? { [PLACED]: placed } : {};
};

export type Placement = {
  directory: string;
  run: string | null;
  cwd: string;
  env: Environment;
};

/**
 * Resolve the run and its on-disk location from a host event. `placed` is
 * the same event's placement, found earlier without pinning: git isn't
 * asked again, and only the pin is left to write.
 */
export function runPlacement(
  event: Record<string, unknown>,
  env: Environment,
  { pin = true, placed }: { pin?: boolean; placed?: Placement } = {},
): Placement {
  if (placed && !pin) return placed;
  const cwd = callFolder(event);
  const directory = placed?.directory ?? ledgerDirectory(cwd, env);
  const run = callRun(event, env, {
    pin,
    directory,
    known: placed?.run,
  });
  return { directory, run, cwd, env };
}

/**
 * Both places of a call: `work`, where it runs, whose history its gates read,
 * and `project`, where its stops and budgets also hold; null when the two are
 * one run, as they are unless the call left its session's repository. `placed`
 * is where the call is counted, when that was found already. Both are found
 * before either is used: `project` names its run before `work` pins one.
 */
export function callPlaces(
  event: Record<string, unknown>,
  env: Environment,
  { pin = true, placed: found }: { pin?: boolean; placed?: Placement } = {},
): { work: Placement; project: Placement | null } {
  const placed = placedOf(event);
  const sent = asSent(event);
  if (!isAway(event)) {
    const directory =
      found?.directory ?? ledgerDirectory(callFolder(event), env);
    const apart = placed && pinnedApart(event, env, directory);
    const work = runPlacement(sent, env, {
      pin,
      placed: apart ? undefined : found,
    });
    const one = !apart || apart === work.run;
    return { work, project: one ? null : { ...work, run: apart } };
  }
  const project = runPlacement(event, env, { pin, placed: found });
  const work = runPlacement(sent, env, { pin });
  const one =
    work.run === project.run &&
    realPath(work.directory) === realPath(project.directory);
  return { work, project: one ? null : project };
}

/** The run ledger: NODRAIL_LEDGER, else `runs` in the Nodrail directory. */
export function ledgerDirectory(cwd: string, env: Environment = process.env) {
  if (env.NODRAIL_LEDGER) return resolve(cwd, env.NODRAIL_LEDGER);
  return join(nodrailDirectory(cwd, env), "runs");
}

/** Session pins: inside a moved ledger, else next to the ledger. */
function sessionsDirectory(ledger: string, env: Environment) {
  return join(env.NODRAIL_LEDGER ? ledger : dirname(ledger), "sessions");
}

/**
 * A remote as host/owner/name: no scheme, port, credentials or `.git`, so a
 * token in the remote's URL never reaches a run key. Null for a local remote.
 */
export function repositoryName(remote: string): string | null {
  let text = remote.trim();
  if (/^[a-z]:[\\/]/i.test(text)) return null; // a Windows path
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    // scp-like: [user@]host:owner/name
    const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(text);
    if (!scp) return null;
    text = `ssh://${scp[1]}/${scp[2]}`;
  }
  if (!URL.canParse(text)) return null;
  const { hostname, pathname } = new URL(text);
  const path = pathname
    .split("/")
    .filter(Boolean)
    .join("/")
    .replace(/\.git$/, "");
  if (!hostname || !path) return null;
  return `${hostname.toLowerCase()}/${path}`;
}

/** The branch every session starts from: origin's HEAD, else main or master. */
function isDefaultBranch(cwd: string, branch: string) {
  const head = git(cwd, [
    "symbolic-ref",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  if (head) return head === `refs/remotes/origin/${branch}`;
  return branch === "main" || branch === "master";
}

/**
 * `<repo>/<branch>`, or `session:<id>` on the default branch, on a detached
 * HEAD or outside git, where a branch doesn't name one piece of work.
 */
function computeKey(cwd: string, sessionId: string | null) {
  const session = sessionId ? `session:${sessionId}` : null;
  const branch = git(cwd, ["branch", "--show-current"]);
  if (!branch || isDefaultBranch(cwd, branch)) return session;
  const remote = repositoryName(git(cwd, ["remote", "get-url", "origin"]));
  const repo = remote ?? basename(git(cwd, ["rev-parse", "--show-toplevel"]));
  return repo ? `${repo}/${branch}` : branch;
}

/**
 * The key pinned to a session. The first event of a session stores it, and
 * every later one reuses it, so switching branch can't move work to a run
 * with no history. The first writer wins: a file created only if missing.
 * Throws when a pin is there and can't be read: a key found anew could name
 * another run, and miss this one's stop.
 */
function pinned(file: string, key: () => string | null, write: boolean) {
  const keptKey = () =>
    readIfThere(file, hookWait(OPEN_MS), readGrowing)?.trim().slice(0, MAX_KEY);
  const kept = keptKey();
  if (kept) return kept;
  const computed = key()?.slice(0, MAX_KEY) ?? null;
  if (!computed || !write) return computed;
  try {
    writeFileSync(file, computed, { flag: "wx", mode: 0o600 });
    return computed;
  } catch {
    // Another event of this session pinned it first, or the folder is read-only.
    return keptKey() || computed;
  }
}

function makeFolder(directory: string) {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    // Unpinned, the key is still the right one for this event.
  }
}

const pinName = (session: string) =>
  createHash("sha256").update(session).digest("hex").slice(0, 32);

/**
 * The run a call belongs to. NODRAIL_RUN when set; otherwise the key pinned
 * to the session: `<repo>/<branch>` where the session started, or
 * `session:<id>` on the default branch. Null with neither a run nor a session.
 * `directory` (the ledger's) and `known` (the key, as found for the same
 * event) spare asking git again.
 */
export function runKey(
  cwd: string,
  sessionId: string | null,
  env: Environment = process.env,
  {
    pin = true,
    directory,
    known,
  }: { pin?: boolean; directory?: string; known?: string | null } = {},
): string | null {
  const named = env.NODRAIL_RUN?.trim();
  if (named) return named.slice(0, MAX_KEY);
  const compute = () => known ?? computeKey(cwd, sessionId);
  if (!sessionId) return compute()?.slice(0, MAX_KEY) ?? null;
  const sessions = sessionsDirectory(
    directory ?? ledgerDirectory(cwd, env),
    env,
  );
  if (pin) makeFolder(sessions);
  return pinned(join(sessions, pinName(sessionId)), compute, pin);
}

/** The pin of the project's run, for a session whose first call ran elsewhere. */
const apartPin = (sessions: string, session: string) =>
  join(sessions, `${pinName(session)}-project`);

/** The run in that pin, found from the call's ledger; null without one. */
function pinnedApart(
  event: { session_id?: unknown },
  env: Environment,
  ledger: string,
) {
  const session = nonEmptyText(event.session_id);
  if (env.NODRAIL_RUN?.trim() || !session) return null;
  const beside = env.NODRAIL_LEDGER ? ledger : dirname(ledger);
  const file = apartPin(join(beside, "sessions"), session);
  return existsSync(file) ? pinned(file, () => null, false) : null;
}

/**
 * The run of a session that is in `start`, for a call that runs in `sent`. A
 * session pinned already keeps its run. One that isn't is named at `start`,
 * in a pin of its own when its first call runs elsewhere. The folder of that
 * call then doesn't choose the run its budgets and stops are in, and the
 * ordinary pin, whose run the gates of later calls read, is still written by
 * the first call that runs there, on the branch it is on by then.
 */
function projectRun(
  start: string,
  sent: string,
  {
    session,
    env,
    pin = true,
    directory: ledger,
    known,
  }: {
    session: string | null;
    env: Environment;
    pin?: boolean;
    directory?: string;
    known?: string | null;
  },
) {
  if (env.NODRAIL_RUN?.trim() || !session)
    return runKey(start, session, env, { pin, known });
  const directory = sessionsDirectory(
    ledger ?? ledgerDirectory(start, env),
    env,
  );
  const apart = apartPin(directory, session);
  if (existsSync(apart)) return pinned(apart, () => null, false);
  const file = join(directory, pinName(session));
  const key = () => known ?? computeKey(start, session);
  if (pin) makeFolder(directory);
  const elsewhere = start !== sent && !existsSync(file);
  return pinned(elsewhere ? apart : file, key, pin);
}

/**
 * The branch each folder is on, read once per hook process; `again` reads it
 * now, for a process that outlives one call and for a gate that asks whether
 * it changed.
 */
const branches = new Map<string, string>();
export function currentBranch(cwd: string, { again = false } = {}) {
  let branch = again ? undefined : branches.get(cwd);
  if (branch === undefined) {
    branch = git(cwd, ["branch", "--show-current"]);
    branches.set(cwd, branch);
  }
  return branch;
}
