// What `nodrail import` reads: where it looks, and what it found there.
import type { Runtime } from "../setup/state.ts";
import type { FoundAgent, FoundServer } from "./hosts.ts";

/** A skill folder found, with its files by path inside it. */
export type FoundSkill = {
  name: string;
  from: string;
  /** Its folder in the project, when it was read from there. */
  place: string | null;
  /** Its real folder in the project, links followed, or null when outside. */
  real: string | null;
  files: { path: string; content: Buffer }[];
  /** Files it holds that can't be copied, said whole. */
  losses: string[];
  /** The `.git` folders and files in it, which import doesn't copy. */
  git: string[];
  /** It came with a plugin, so it goes when the plugin does. */
  plugin?: true;
};

/** A host file read and left as it is, which hosts keep reading. */
export type KeptFile = { from: string; why: string };

export type Found = {
  /** The hosts whose setup was found, in a stable order. */
  hosts: Runtime[];
  agents: FoundAgent[];
  skills: FoundSkill[];
  servers: FoundServer[];
  kept: KeptFile[];
  /** Files that can't be read as what they were taken for. */
  unreadable: string[];
  /**
   * Files left out, each with why: Markdown beside the agents that isn't an
   * agent, such as notes; a link not followed; a file over 1 MB.
   */
  skipped: string[];
  /** What import read through a link, and what that means for apply. */
  notes: string[];
  /** Each file read from outside the project, as shown, and where it is. */
  outside: string[];
  /** Codex's project config, when it holds more than MCP servers. */
  codexConfigOther: { from: string; keys: string[] } | null;
  /** What a plugin brings that isn't carried, such as its hooks. */
  pluginLosses: string[];
};

export type ImportSources = {
  root: string;
  home: string;
  env: Record<string, string | undefined>;
  /** Folders or globs of agent files, besides the hosts' own places. */
  agents: string[];
  skills: string[];
  mcp: string[];
  /** Claude Code plugin folders: their agents, skills and MCP servers. */
  plugins?: string[];
  /** Also the person's own user-level agents and skills. */
  user: boolean;
  /**
   * Follow an agent file a host's own agents folder links to outside the
   * project, read only: the link itself, not a folder or a skill's files.
   */
  followLinks?: boolean;
};
