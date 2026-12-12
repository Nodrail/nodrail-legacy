import type { Runtime } from "../setup/state.ts";

/** Where each host keeps its own setup in a project, and its agent files. */

/** Each host's project places, as the hosts document them. */
export const PROJECT = {
  "claude-code": {
    agents: ".claude/agents",
    skills: ".claude/skills",
    mcp: ".mcp.json",
    kept: ["CLAUDE.md", ".claude/CLAUDE.md"],
    /** Files that hold the host's own hooks and plugins: they stay, beside Nodrail's hook. */
    settings: [".claude/settings.json", ".claude/settings.local.json"],
  },
  codex: {
    agents: ".codex/agents",
    skills: ".agents/skills",
    mcp: ".codex/config.toml",
    kept: ["AGENTS.md", "AGENTS.override.md"],
    /** Files that hold the host's own hooks and plugins: they stay, beside Nodrail's hook. */
    settings: [".codex/hooks.json"],
  },
  copilot: {
    agents: ".github/agents",
    skills: ".github/skills",
    mcp: ".github/mcp.json",
    kept: [".github/copilot-instructions.md"],
    /** Files that hold the host's own hooks and plugins: they stay, beside Nodrail's hook. */
    settings: [],
  },
} as const;

/** The project folders each host loads skills from; apply writes the first. */
export const SKILL_FOLDERS: Record<Runtime, readonly string[]> = {
  "claude-code": [PROJECT["claude-code"].skills],
  codex: [PROJECT.codex.skills],
  copilot: [
    PROJECT.copilot.skills,
    PROJECT.codex.skills,
    PROJECT["claude-code"].skills,
  ],
};

/** The project file apply writes an agent to, on its host. */
export const agentPlace = (host: Runtime, name: string) =>
  host === "claude-code"
    ? `.claude/agents/${name}.md`
    : host === "codex"
      ? `.codex/agents/${name}.toml`
      : `.github/agents/${name}.agent.md`;

/** The ending of each host's agent file in its agents folder. */
export const AGENT_SUFFIX: Record<Runtime, string> = {
  "claude-code": ".md",
  codex: ".toml",
  copilot: ".agent.md",
};

/** Which host's agent a file is, by its name. */
export function agentHost(path: string): Runtime | null {
  if (path.endsWith(".agent.md")) return "copilot";
  if (path.endsWith(".md")) return "claude-code";
  if (path.endsWith(".toml")) return "codex";
  return null;
}

/** Whether a file in a host's agents folder is that host's agent. */
export const isAgentOf = (host: Runtime, file: string) =>
  host === "copilot" ? file.endsWith(".md") : agentHost(file) === host;
