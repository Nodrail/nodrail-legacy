import { lstatSync, readdirSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { HOST_NAMES, type Runtime } from "../setup/state.ts";
import { CliError } from "../io.ts";
import {
  claudeAgent,
  codexAgent,
  codexConfig,
  copilotAgent,
  isNotAgent,
  jsonServers,
  type FoundAgent,
  type FoundServer,
} from "./hosts.ts";
import {
  kindAt,
  pointedFiles,
  readSource,
  realRoot,
  regularFile,
  showPath,
  skipping,
  walk,
  type Roots,
  type Skipped,
  type SourceFile,
} from "./sources.ts";
import type { Found, ImportSources } from "./found.ts";
import { readPlugin } from "./plugin.ts";
import { isSkillFile } from "./skill-runs.ts";
import {
  AGENT_SUFFIX,
  agentHost,
  agentPlace,
  isAgentOf,
  PROJECT,
} from "./places.ts";

export { agentPlace };

export type { Found, FoundSkill, ImportSources, KeptFile } from "./found.ts";

/** What to do about a link out of a host's agents folder. */
const FOLLOW_HINT =
  "To read it where it leads, run nodrail import --follow-links";

const READERS = {
  "claude-code": claudeAgent,
  codex: codexAgent,
  copilot: copilotAgent,
} as const;

const ORDER: Runtime[] = ["claude-code", "codex", "copilot"];

const isInside = (full: string, root: string) =>
  full === root || full.startsWith(`${root}/`) || full.startsWith(`${root}\\`);

/** What one `nodrail import` has read so far; each file read once. */
class Discovery {
  readonly found: Found = {
    hosts: [],
    agents: [],
    skills: [],
    servers: [],
    kept: [],
    unreadable: [],
    skipped: [],
    notes: [],
    outside: [],
    codexConfigOther: null,
    pluginLosses: [],
  };
  private readonly seen = new Set<string>();
  /** The project's real path: links may always lead inside it. */
  private readonly real: string;
  readonly roots: Roots;

  constructor(private readonly input: ImportSources) {
    this.real = realRoot(input.root);
    this.roots = [this.real];
  }

  /**
   * Whether a path is a host's own agent file, as a link itself in that
   * host's agents folder: the only link `--follow-links` follows out.
   */
  private agentLink(host: Runtime, full: string) {
    const folder = PROJECT[host].agents;
    const name = full.slice(join(this.input.root, folder).length + 1);
    return (
      dirname(full) === join(this.input.root, folder) &&
      /^[^/\\]+$/.test(name) &&
      name.endsWith(AGENT_SUFFIX[host]) &&
      !this.linked(dirname(full), folder)
    );
  }

  /**
   * The roots an agents folder is read with: with `--follow-links`, also
   * each regular file its own agent links lead to, and nothing beside.
   */
  private agentRoots(host: Runtime, folder: string): Roots {
    if (!this.input.followLinks) return this.roots;
    const files = readdirSync(folder).flatMap((entry) => {
      const full = join(folder, entry);
      if (!lstatSync(full).isSymbolicLink() || !this.agentLink(host, full))
        return [];
      try {
        const real = realpathSync(full);
        return regularFile(real) ? [real] : [];
      } catch {
        return [];
      }
    });
    return [...this.roots, ...files];
  }

  /** Says each file read from outside the project, and where it is. */
  private outsideRead(full: string) {
    const real = realpathSync(full);
    if (this.realIn(full) !== null) return;
    const shown = this.shown(full);
    const where = this.where(real);
    const line = shown === where ? shown : `${shown}, from ${where}`;
    if (!this.found.outside.includes(line)) this.found.outside.push(line);
  }

  /** A file in a skill left out, listed once, saying links out stay out. */
  private readonly skillSkip = (skipped: Skipped) =>
    this.skip(
      skipped.reason === "outside"
        ? skipped.hinted(
            "A skill's files are read only from where the skill is, also with --follow-links",
          )
        : skipped,
    );

  /** A file left out, listed once with why. */
  readonly skip = (skipped: Skipped) => {
    const line = skipped.shown(this.shown);
    if (!this.found.skipped.includes(line)) this.found.skipped.push(line);
  };

  /** What is at a path; null, and listed, when it is a link not followed. */
  kind(full: string, roots: Roots = this.roots) {
    return skipping(
      () => kindAt(full, roots),
      (skipped) => {
        this.skip(skipped);
        return null;
      },
    );
  }

  /** Whether a project path is reached through a link, at any step. */
  private linked(full: string, rel: string) {
    return realpathSync(full) !== join(this.real, rel);
  }

  /** A path's real place in the project, `/`-separated; null when outside. */
  realIn(full: string) {
    const inside = relative(this.real, realpathSync(full));
    if (inside === "" || inside.startsWith("..") || inside.includes(`:${sep}`))
      return null;
    return inside.split(sep).join("/");
  }

  /** Whether only the last step is a link, the folders above it real. */
  private lastIsLink(full: string, rel: string) {
    return (
      lstatSync(full).isSymbolicLink() &&
      realpathSync(dirname(full)) === dirname(join(this.real, rel))
    );
  }

  /** A real path outside, from home or the project; whole on another drive. */
  private where(real: string) {
    const [shown, from] = [this.shown(real), relative(this.real, real)];
    if (!isAbsolute(shown) || isAbsolute(from)) return shown;
    return from.split(sep).join("/");
  }

  /** How a path is shown: from the project as given, or as its real path. */
  shown = (full: string) => {
    const shown = showPath(full, this.input.root, this.input.home);
    return isAbsolute(shown)
      ? showPath(full, this.real, this.input.home)
      : shown;
  };

  host(name: Runtime) {
    if (!this.found.hosts.includes(name)) this.found.hosts.push(name);
  }

  /** Each file once, by where its links lead, however it was reached. */
  private once(full: string) {
    const real = realpathSync(full);
    if (this.seen.has(real)) return false;
    this.seen.add(real);
    return true;
  }

  /**
   * Where apply writes the agent, when it was read from there: a link
   * itself is taken over, a file reached through a linked folder isn't.
   */
  private place(agent: FoundAgent, full: string, kind: Runtime) {
    const rel = isInside(full, this.input.root) ? this.shown(full) : null;
    const place = agentPlace(kind, agent.name);
    agent.real = this.realIn(full);
    agent.place = rel === place ? rel : null;
    if (agent.place !== null && this.lastIsLink(full, agent.place))
      // A link itself is taken over: apply replaces it, destroy puts it back.
      this.found.notes.push(
        agent.real === null
          ? `${place} is a link to ${this.where(realpathSync(full))}, outside the project, read with --follow-links: apply replaces the link with the file it writes, and nodrail destroy puts the link back. With links: write-through in nodrail.yaml, apply writes through the link to that file instead, and destroy puts its content back`
          : `${place} is a link to ${agent.real}: apply replaces the link with the file it writes, and nodrail destroy puts the link back. Edit ${agent.real}, not ${place}`,
      );
    else if (agent.place !== null && this.linked(full, agent.place)) {
      // apply never writes through a linked folder: the file stays theirs.
      agent.place = null;
      this.found.notes.push(
        `${place} is reached through a linked folder, to ${showPath(realpathSync(full), this.real, this.input.home)}. apply doesn't write through a linked folder, so plan lists it as a conflict until you remove the link; ${agent.name} is imported from what it leads to`,
      );
    }
    // Only a file the host itself reads beside apply's own is seen twice.
    const hostFolder = `${PROJECT[kind].agents}/`;
    if (rel !== null && rel !== place && rel.startsWith(hostFolder))
      agent.losses.push(
        `${rel}: apply writes ${place} for ${agent.name}; this file stays, so ${HOST_NAMES[kind]} would see both until you remove it`,
      );
  }

  agent(full: string, as: Runtime | null, roots: Roots = this.roots) {
    const kind = as ?? agentHost(full);
    if (kind === null || !this.once(full)) return;
    const source = this.read(full, roots);
    if (source === null) return;
    const agent = READERS[kind](source);
    if (typeof agent === "string") {
      this.found.unreadable.push(agent);
      return;
    }
    if (isNotAgent(agent)) {
      this.found.skipped.push(agent.notAgent);
      return;
    }
    this.place(agent, full, kind);
    this.found.agents.push(agent);
    this.host(kind);
  }

  skill(folder: string, roots: Roots = this.roots) {
    if (!this.once(folder)) return;
    const losses: string[] = [];
    const git: string[] = [];
    const walked = walk(folder, roots, this.skillSkip, (path) =>
      git.push(path),
    );
    const files = walked.flatMap((path) => {
      const full = join(folder, path);
      const source = skipping(
        () => this.source(full, roots),
        (skipped) => {
          // A file the skill holds but can't be copied is a loss of it.
          if (skipped.reason === "big")
            losses.push(
              `${skipped.shown(this.shown)}; skill ${folder.split(/[/\\]/).pop()!} is copied without it`,
            );
          else this.skip(skipped);
          return null;
        },
      );
      return source === null ? [] : [{ path, content: source.content }];
    });
    // Only a host's own skills folder is one apply writes, and takes over.
    const shown = isInside(folder, this.input.root) ? this.shown(folder) : null;
    let place =
      shown !== null &&
      Object.values(PROJECT).some((host) => shown.startsWith(`${host.skills}/`))
        ? shown
        : null;
    if (
      place !== null &&
      (this.linked(folder, place) ||
        files.some(({ path }) =>
          this.linked(join(folder, path), `${place}/${path}`),
        ))
    ) {
      this.found.notes.push(
        `${place}: reached through a link. apply doesn't write through a linked skill, so plan lists its files as conflicts until you remove the link`,
      );
      place = null;
    }
    this.found.skills.push({
      name: folder.split(/[/\\]/).pop()!,
      from: this.shown(folder),
      place,
      real: this.realIn(folder),
      files,
      losses,
      git,
    });
  }

  /** A file's bytes, read once; one from outside the project is said. */
  source(full: string, roots: Roots) {
    const source = readSource(full, this.shown(full), roots);
    this.outsideRead(full);
    return source;
  }

  /** A file's bytes; null, and listed, when it is skipped. */
  private read(full: string, roots: Roots) {
    return skipping(
      () => this.source(full, roots),
      (skipped) => {
        this.skip(skipped);
        return null;
      },
    );
  }

  /** A skill folder itself, or a folder of skill folders. */
  skillsIn(folder: string, roots: Roots = this.roots) {
    const own = readdirSync(folder).filter(isSkillFile);
    if (own.some((file) => this.kind(join(folder, file), roots) === "file"))
      return this.skill(folder, roots);
    for (const file of walk(folder, roots, this.skillSkip)) {
      const [name = "", inside = "", ...deeper] = file.split("/");
      if (isSkillFile(inside) && deeper.length === 0)
        this.skill(join(folder, name), roots);
    }
  }

  servers(file: SourceFile, as: Runtime) {
    if (file.full.endsWith(".toml")) {
      const config = codexConfig(file);
      if (typeof config === "string") return this.found.unreadable.push(config);
      this.found.servers.push(...config.servers);
      if (config.other.length > 0)
        this.found.codexConfigOther = { from: file.shown, keys: config.other };
      return;
    }
    const servers = jsonServers(as, file);
    if (typeof servers === "string") this.found.unreadable.push(servers);
    else this.found.servers.push(...servers);
  }

  /** One host's places in the project. */
  project(name: Runtime) {
    const places = PROJECT[name];
    const root = this.input.root;
    const agents = join(root, places.agents);
    if (this.kind(agents) === "folder") {
      const roots = this.agentRoots(name, agents);
      // Only an agent file's own link out is one --follow-links reads.
      const skip = (skipped: Skipped) =>
        this.skip(
          skipped.real !== null && this.agentLink(name, skipped.full)
            ? skipped.hinted(FOLLOW_HINT)
            : skipped,
        );
      for (const file of walk(agents, roots, skip))
        if (isAgentOf(name, file)) this.agent(join(agents, file), name, roots);
    }
    if (this.kind(join(root, places.skills)) === "folder") {
      this.skillsIn(join(root, places.skills));
      this.host(name);
    }
    if (this.kind(join(root, places.mcp)) === "file") {
      this.servers(this.source(join(root, places.mcp), this.roots), name);
      this.host(name);
    }
    if (places.settings.some((file) => this.kind(join(root, file)) === "file"))
      this.host(name);
    for (const kept of places.kept)
      if (this.kind(join(root, kept)) === "file") {
        this.found.kept.push({
          from: kept,
          why: `${HOST_NAMES[name]} keeps reading it; Nodrail doesn't manage it`,
        });
        this.host(name);
      }
  }

  /** A Claude Code plugin folder, read as the project's own. */
  plugin(path: string) {
    readPlugin(this, resolve(this.input.root, path), path);
  }

  /** The person's own agents and skills, read only, never their MCP configs. */
  user() {
    const { env, home } = this.input;
    const codexHome = env.CODEX_HOME ?? join(home, ".codex");
    const claudeHome = env.CLAUDE_CONFIG_DIR ?? join(home, ".claude");
    const places: [Runtime, string, string][] = [
      ["claude-code", join(claudeHome, "agents"), join(claudeHome, "skills")],
      ["codex", join(codexHome, "agents"), join(home, ".agents/skills")],
      ["copilot", join(home, ".copilot/agents"), join(home, ".copilot/skills")],
    ];
    for (const [host, agents, skills] of places) {
      if (this.kind(agents) === "folder") {
        const roots = [...this.roots, realRoot(agents)];
        for (const file of walk(agents, roots, this.skip))
          if (isAgentOf(host, file))
            this.agent(join(agents, file), host, roots);
      }
      if (this.kind(skills) === "folder")
        this.skillsIn(skills, [...this.roots, realRoot(skills)]);
    }
  }

  pointedAgents(path: string) {
    const skipped = this.found.skipped.length;
    const pointed = pointedFiles(path, this.input.root, this.roots, this.skip);
    const agents = pointed.files.filter((file) => agentHost(file) !== null);
    // What was skipped there is listed, with why, in place of this.
    if (agents.length === 0 && this.found.skipped.length === skipped)
      throw new CliError(
        `${path}: no agent files there (.md, .agent.md or .toml).`,
      );
    for (const file of agents) this.agent(file, null, pointed.roots);
  }

  pointedSkills(path: string) {
    const pointed = pointedFiles(path, this.input.root, this.roots, this.skip);
    const folders = new Set(
      pointed.files
        .filter((file) => isSkillFile(basename(file)))
        .map((file) => dirname(file)),
    );
    if (folders.size === 0)
      throw new CliError(
        `${path}: no skill there (a folder holding SKILL.md).`,
      );
    for (const folder of folders) this.skill(folder, pointed.roots);
  }

  pointedServers(path: string) {
    const pointed = pointedFiles(path, this.input.root, this.roots, this.skip);
    for (const file of pointed.files)
      this.servers(
        this.source(file, pointed.roots),
        file.endsWith(".toml") ? "codex" : "claude-code",
      );
  }
}

/**
 * Everything import reads: each host's places in the project, the person's
 * own with --user, and every folder, glob or file it is pointed at.
 */
export function discover(input: ImportSources): Found {
  const discovery = new Discovery(input);
  for (const host of ORDER) discovery.project(host);
  if (input.user) discovery.user();
  // A plugin first: what it brings is the plugin's, also when pointed at.
  for (const path of input.plugins ?? []) discovery.plugin(path);
  for (const path of input.agents) discovery.pointedAgents(path);
  for (const path of input.skills) discovery.pointedSkills(path);
  for (const path of input.mcp) discovery.pointedServers(path);
  const { found } = discovery;
  found.hosts.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
  return found;
}
