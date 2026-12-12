// The skills `nodrail import` brings along: those agents preload, and a
// plugin's others. A skill is someone's instructions and can run commands of
// its own, so one that does waits until the person names it.
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { HOST_NAMES, type Runtime } from "../setup/state.ts";
import type { Found, FoundSkill } from "./found.ts";
import type { FoundAgent } from "./hosts.ts";
import { PROJECT, SKILL_FOLDERS } from "./places.ts";
import type { ImportOptions, ImportPlan } from "./plan.ts";
import type { Write } from "./resources.ts";
import { skillRuns } from "./skill-runs.ts";

/** Skills that wait for the person to name them, and who'd get each newly. */
export type Waiting = ReadonlyMap<FoundSkill, Runtime[]>;

/**
 * The skills that wait for the person to name them: each runs commands or
 * allows tools by itself, and a host nodrail.yaml is for doesn't load it in
 * this project yet. apply gives every one of those hosts a copy, so being in
 * one host's folder says nothing for another.
 */
export function waitingSkills(found: Found, options: ImportOptions): Waiting {
  const loads = (host: Runtime, skill: FoundSkill) =>
    found.skills.some(
      (each) =>
        each.place !== null &&
        SKILL_FOLDERS[host].includes(posix.dirname(each.place)) &&
        each.name === skill.name &&
        sameFiles(each, skill),
    );
  const waiting = new Map<FoundSkill, Runtime[]>();
  for (const skill of found.skills) {
    if (options.allowSkills?.includes(skill.name)) continue;
    const without = found.hosts.filter((host) => !loads(host, skill));
    const inPlace = skill.place !== null && without.length === 0;
    if (!inPlace && skillRuns(skill).length > 0) waiting.set(skill, without);
  }
  return waiting;
}

/** Names each skill left out for what it runs, and who goes without it. */
function sayWaiting(
  skills: FoundSkill[],
  wanted: ReadonlyMap<string, string[]>,
  { options, plan, waiting }: Choosing,
) {
  for (const skill of skills) {
    const agents = wanted.get(skill.name) ?? [];
    const without = waiting.get(skill);
    if (!without || (agents.length === 0 && !skill.plugin)) continue;
    // Why one already in a host's folder waits all the same.
    const newly = skill.place
      ? `; ${without.map((host) => HOST_NAMES[host]).join(" and ")} ${without.length > 1 ? "don't" : "doesn't"} load it in this project today`
      : "";
    plan.losses.push(
      `${skill.from}: skill ${skill.name} has ${skillRuns(skill).join(", ")}, so it isn't copied${agents.length > 0 ? ` and ${agents.join(", ")} won't preload it` : ""}${newly}. Read it; to copy it as it is, import again with --allow-skill ${skill.name}`,
    );
  }
  for (const name of options.allowSkills ?? [])
    if (!skills.some((skill) => skill.name === name))
      plan.problems.push(`--allow-skill ${name}: no skill found has that name`);
}

type Choosing = {
  options: ImportOptions;
  plan: ImportPlan;
  waiting: Waiting;
};

/** The skills agents preload, found by name; the rest stay as they are. */
export function chooseSkills(
  agents: FoundAgent[],
  skills: FoundSkill[],
  choosing: Choosing,
) {
  const { plan, waiting } = choosing;
  const byName = new Map<string, FoundSkill>();
  for (const skill of skills) {
    const earlier = byName.get(skill.name);
    if (earlier && !sameFiles(earlier, skill))
      plan.problems.push(
        `Two skills are named ${skill.name} and differ: ${earlier.from} and ${skill.from}. Rename one, or point import at only one of them.`,
      );
    else if (!earlier) byName.set(skill.name, skill);
  }
  const used = new Set<string>();
  const wanted = new Map<string, string[]>();
  for (const agent of agents)
    agent.skills = agent.skills.filter((name) => {
      const skill = byName.get(name);
      if (skill && waiting.has(skill)) {
        wanted.set(name, [...(wanted.get(name) ?? []), agent.name]);
        return false;
      }
      if (skill) {
        used.add(name);
        return true;
      }
      plan.losses.push(
        `${agent.from}: skill ${name} wasn't found (point import at it with --skills); ${agent.name} won't preload it`,
      );
      return false;
    });
  sayWaiting([...byName.values()], wanted, choosing);
  for (const skill of skills)
    if (used.has(skill.name) || wanted.has(skill.name)) continue;
    else if (skill.place)
      plan.kept.push(
        `${skill.place}: no agent preloads this skill, so it stays as it is; the host keeps offering it and your policy decides which agents may load it`,
      );
    else if (!skill.plugin)
      plan.losses.push(
        `${skill.from}: no agent preloads skill ${skill.name}, so it isn't copied`,
      );
  return [...used].sort().map((name) => byName.get(name)!);
}

/** A folder name every system and host takes for a skill. */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * A plugin's skills no agent preloads, copied to the project's own: the
 * person is told to uninstall the plugin, which would take them with it.
 */
export function carrySkills(
  skills: FoundSkill[],
  preloaded: FoundSkill[],
  write: Write,
  { plan, waiting }: Choosing,
) {
  const carried: FoundSkill[] = [];
  for (const skill of skills) {
    const { name, from } = skill;
    if (
      !skill.plugin ||
      waiting.has(skill) ||
      [...preloaded, ...carried].some((each) => each.name === name)
    )
      continue;
    if (!SKILL_NAME.test(name)) {
      plan.losses.push(
        `${from}: its name isn't one a project skill can have (letters, digits, - and _), so it isn't copied`,
      );
      continue;
    }
    carried.push(skill);
    const to = `${PROJECT["claude-code"].skills}/${name}`;
    plan.losses.push(...skill.losses);
    for (const file of skill.files)
      write(`${to}/${file.path}`, file.content, `skill ${name}`);
    const files = skill.files.map((file) => file.path);
    plan.projectSkills.push({ name, from, to, files });
  }
  if (carried.length > 0)
    plan.notes.push(
      "The project skills above are copied as they are, without execute permission, and are yours: apply and destroy leave them. Nodrail doesn't check what a skill says to do, so read each one before you commit it. Your policy decides the tool calls agents make, not what a skill runs by itself.",
    );
  return carried;
}

/**
 * Names that differ only in case are one folder on macOS and Windows: one
 * skill's files would land among another's, with --force too.
 */
export function shareFolders(
  written: FoundSkill[],
  there: readonly string[],
  plan: ImportPlan,
) {
  const names = [...new Set([...written.map(({ name }) => name), ...there])];
  for (const name of new Set(written.map((skill) => skill.name))) {
    const others = names.filter(
      (each) => each !== name && each.toLowerCase() === name.toLowerCase(),
    );
    for (const other of others)
      // Once for a pair import writes both of.
      if (there.includes(other) || name < other)
        plan.problems.push(
          `Skills ${name} and ${other} would share one folder on macOS and Windows. Rename one, then import again.`,
        );
  }
}

/** What a skill that comes along holds besides instructions, each said. */
export function sayContents(
  skills: FoundSkill[],
  /** Whether a skill is copied, not read where it is. */
  copied: (skill: FoundSkill) => boolean,
  plan: ImportPlan,
) {
  let runs = false;
  for (const skill of skills) {
    const { name, from } = skill;
    const has = skillRuns(skill);
    if (has.length > 0) {
      runs = true;
      plan.notes.push(`${from}: skill ${name} has ${has.join(", ")}`);
    }
    if (skill.git.length > 0)
      plan.notes.push(
        copied(skill)
          ? `${from}: its ${skill.git.join(", ")} aren't copied`
          : `${from}: it holds ${skill.git.join(", ")}, which apply would copy with it. Remove that first`,
      );
    const nested = skill.files
      .map(({ path }) => path)
      .filter((path) => path.toLowerCase().split("/").includes(".claude"));
    if (nested.length > 0)
      plan.notes.push(
        `${from}: skill ${name} holds ${nested.slice(0, 5).join(", ")}${nested.length > 5 ? ` and ${nested.length - 5} more` : ""}: a host working in that folder may load it as its own setup`,
      );
  }
  if (runs)
    plan.notes.push(
      "A skill's hooks, and the commands run when it loads, aren't tool calls, so no rule of your policy decides them; its allowed-tools run without the host asking you. Read each skill named above before you commit it.",
    );
}

const sameFiles = (a: FoundSkill, b: FoundSkill) =>
  JSON.stringify(a.files.map((f) => [f.path, digest(f.content)])) ===
  JSON.stringify(b.files.map((f) => [f.path, digest(f.content)]));

const digest = (content: Buffer) =>
  createHash("sha256").update(content).digest("hex");
