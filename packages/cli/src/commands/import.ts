import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { SETUP_PLACES } from "@nodrail/sdk/yaml";
import { visible } from "../api.ts";
import type { Command } from "../context.ts";
import { CliError, confirm, UsageError } from "../io.ts";
import {
  ADOPTED_FILE,
  adoptedCopy,
  adoptedText,
  fromProject,
  leadsOut,
  readAdopted,
} from "../setup/adopted.ts";
import { HOST_NAMES, type Runtime } from "../setup/state.ts";
import { folderHost } from "../project/host.ts";
import { readBytes } from "../setup/steps.ts";
import { discover } from "../import/discover.ts";
import { PROJECT } from "../import/places.ts";
import { linkText } from "../import/sources.ts";
import { importPlan, type ImportPlan } from "../import/plan.ts";

const PREFER: Record<string, Runtime> = {
  claude: "claude-code",
  "claude-code": "claude-code",
  codex: "codex",
  copilot: "copilot",
};

/** `--into`: a project folder of its own, outside every host's places. */
function intoFolder(value: string | undefined) {
  const into = (value ?? "agents").replace(/^\.\//, "").replace(/\/+$/, "");
  if (
    !/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(into) ||
    into.split("/").some((part) => part === "." || part === "..")
  )
    throw new UsageError(
      `--into is a folder in the project, such as agents or nodrail/agents, not ${value}.`,
    );
  if (
    [...SETUP_PLACES, ".github"].some(
      (place) => into === place || into.startsWith(`${place}/`),
    )
  )
    throw new UsageError(
      `--into can't be ${into}: hosts and nodrail write there. Pick a folder of its own, such as agents.`,
    );
  return into;
}

export function checkImportArgs(values: Command["values"]) {
  intoFolder(values.into);
  if (values.prefer !== undefined && !PREFER[values.prefer])
    throw new UsageError("--prefer is claude, codex or copilot.");
  if (values.json && !values.yes && !values["dry-run"])
    throw new UsageError(
      "`nodrail import --json` needs --yes or --dry-run: it can't ask.",
    );
}

/**
 * A line as the terminal shows it: a name read from someone's files can't
 * start a line of its own, move the cursor or turn the text around.
 */
const plain = (line: string) =>
  visible(line).replace(
    /[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (each) => `\\u{${each.codePointAt(0)!.toString(16)}}`,
  );

const list = (title: string, lines: string[], mark: string) =>
  lines.length
    ? ["", title, ...lines.map((line) => `  ${mark} ${plain(line)}`)]
    : [];

/** The first files of a skill, how many more there are, and how to see them. */
const shortList = (files: string[], most = 10) =>
  files.length > most
    ? `${files.slice(0, most).join(", ")} and ${files.length - most} more (nodrail import … --dry-run --json lists every file)`
    : files.join(", ");

function importText(plan: ImportPlan, root: string) {
  const width = Math.max(
    0,
    ...[
      ...plan.agents,
      ...plan.skills,
      ...plan.projectSkills,
      ...plan.connections,
    ].map((each) => each.name.length),
  );
  const row = (name: string, from: string) =>
    `${name.padEnd(width)}  from ${from}`;
  return [
    `Import into ${root}`,
    plan.hosts.length
      ? `Found setup for ${plan.hosts.map((host) => HOST_NAMES[host]).join(", ")}.`
      : "Found no host setup.",
    ...list(
      `Agents (${plan.agents.length})`,
      plan.agents.map((each) => row(each.name, each.from.join(", "))),
      "+",
    ),
    ...list(
      `Skills they preload (${plan.skills.length})`,
      plan.skills.map((each) => row(each.name, each.from)),
      "+",
    ),
    ...(plan.projectSkills.length > 0
      ? list(
          `Project skills (${plan.projectSkills.length})`,
          plan.projectSkills.map(({ name, from, to, files }) =>
            row(name, `${from}, to ${to}: ${shortList(files)}`),
          ),
          "+",
        )
      : []),
    ...list(
      `Connections (${plan.connections.length})`,
      plan.connections.map((each) => row(each.name, each.from)),
      "+",
    ),
    ...list(
      "Files import writes",
      plan.files
        .filter((file) => !file.path.includes("/skills/"))
        .map((file) => `${file.path}  ${file.why}`),
      "+",
    ),
    ...list("Host files apply will rewrite", plan.rewrites, "~"),
    ...list("Kept as they are", plan.kept, "="),
    ...list("Can't carry over", plan.losses, "!"),
    ...list("Read from outside the project", plan.outside, "<"),
    ...list("Skipped", plan.skipped, "-"),
    ...list("Notes", plan.notes, "·"),
    ...list("Stops the import", plan.problems, "✗"),
  ].join("\n");
}

/** The folders in a folder, none when it isn't there. */
function foldersIn(folder: string) {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** Files import would write over that hold something else. */
function overwrites(root: string, plan: ImportPlan) {
  return plan.files.flatMap((file) => {
    const disk = readBytes(root, file.path);
    if (disk === null) return [];
    if (Buffer.isBuffer(disk) && disk.equals(file.content)) return [];
    return [file.path];
  });
}

/**
 * `nodrail import`: reads the agents, skills and MCP servers a project
 * already has for Claude Code, Codex and Copilot (and folders or globs it
 * is pointed at, and with --user the person's own), shows what it would
 * write and what it can't carry, then writes nodrail.yaml and its files.
 * Host files stay as they are: apply replaces the ones nodrail.yaml now
 * describes, and destroy puts them back.
 */
export async function importSetup(command: Command) {
  const { io, values } = command;
  checkImportArgs(values);
  const root = io.cwd;
  const into = intoFolder(values.into);
  const plan = importPlan(
    discover({
      root,
      home: io.home,
      env: io.env,
      agents: [...command.args, ...(values.agents ?? [])],
      skills: values.skills ?? [],
      mcp: values.mcp ?? [],
      plugins: values.plugin ?? [],
      user: values.user === true,
      followLinks: values["follow-links"] === true,
    }),
    {
      into,
      prefer: values.prefer ? PREFER[values.prefer]! : null,
      copy: values.copy === true,
      watch: values.watch === true,
      allowSkills: values["allow-skill"] ?? [],
      skillFolders: foldersIn(join(root, PROJECT["claude-code"].skills)),
    },
  );
  const blocked = blockers(root, plan, values);
  command.print(
    { ...plan, files: plan.files.map((file) => file.path), blocked },
    () => importText({ ...plan, problems: blocked }, root),
  );
  if (blocked.length > 0) throw new CliError("Nothing was written.");
  if (!(await goAhead(command, plan))) return;
  writeImport(root, plan);
  command.say(
    [
      "",
      `Wrote nodrail.yaml and ${into}/. Your host files are as they were.`,
      values.watch
        ? "Audit mode is on (connect: { decide: local, enforce: watch }): nothing will be blocked by the policy. Next: add a policy (nodrail add @nodrail/read-only, or your own rules file), run nodrail apply, work as usual, then read nodrail runs audit."
        : "Next: add a policy (nodrail add @nodrail/read-only, or your own rules file), then run nodrail plan.",
    ].join("\n"),
  );
}

/** What stops the import: its own problems, nothing found, --strict, overwrites. */
function blockers(root: string, plan: ImportPlan, values: Command["values"]) {
  const blocked = [...plan.problems];
  // Audit mode needs only a host to watch: an empty Team sets up its hook.
  const watchable = values.watch === true && plan.hosts.length > 0;
  if (plan.agents.length === 0 && blocked.length === 0 && !watchable)
    blocked.push(
      "No agents found to import. Point import at them: nodrail import <folder or glob>, or --agents, --user.",
    );
  if (values.strict && plan.losses.length > 0)
    blocked.push(
      `--strict: ${plan.losses.length} thing${plan.losses.length === 1 ? "" : "s"} can't be carried over (above).`,
    );
  if (values.strict && plan.skipped.length > 0)
    blocked.push(
      `--strict: ${plan.skipped.length} file${plan.skipped.length === 1 ? " was" : "s were"} skipped (above). Point import at the agent files alone.`,
    );
  // Copied into the host's own folder, which may be a link to anywhere.
  const host = folderHost(root);
  blocked.push(
    ...plan.projectSkills.flatMap(({ to, files }) => {
      const linked = files
        .map((file) => `${to}/${file}`)
        .find((path) => host.real(path) !== path);
      return linked === undefined
        ? []
        : [`${linked} goes through a link, so the skill isn't copied there.`];
    }),
  );
  const taken = overwrites(root, plan);
  if (taken.length > 0 && !values.force)
    blocked.push(
      `Already there, with other content: ${taken.join(", ")}. Move them, or run again with --force to write over them.`,
    );
  return blocked;
}

/** Writes only on --yes or a yes at the terminal; else says nothing was. */
async function goAhead(command: Command, plan: ImportPlan) {
  const { io, values } = command;
  if (values["dry-run"]) {
    command.say("\nDry run: nothing was written.");
    return false;
  }
  if (values.yes) return true;
  if (!io.interactive) {
    command.say(
      "\nNothing was written: run again with --yes to write these files.",
    );
    return false;
  }
  if (await confirm(io, `\nWrite ${plan.files.length} files?`)) return true;
  command.say("Nothing was written.");
  return false;
}

/** The files, then the copies of the host files taken over, then their record. */
function writeImport(root: string, plan: ImportPlan) {
  const put = (path: string, content: Buffer) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  for (const file of plan.files) put(file.path, file.content);
  const adopted = readAdopted(root);
  for (const place of plan.adoption.places) {
    const content = readFileSync(join(root, place));
    const sha256 = createHash("sha256").update(content).digest("hex");
    // A link is kept as a link: destroy puts it back, not a copy. Where it
    // leads now is the only file apply may ever write through it.
    if (lstatSync(join(root, place)).isSymbolicLink()) {
      const real = fromProject(root, realpathSync(join(root, place)));
      adopted.files[place] = {
        sha256,
        link: linkText(join(root, place)),
        // Only a link out may ever be written through: where it led.
        ...(leadsOut(real) ? { real } : {}),
      };
      continue;
    }
    put(adoptedCopy(place), content);
    adopted.files[place] = { sha256 };
  }
  Object.assign(adopted.mcpServers, plan.adoption.adopted.mcpServers);
  if (
    Object.keys(adopted.files).length > 0 ||
    Object.keys(adopted.mcpServers).length > 0
  )
    put(ADOPTED_FILE, Buffer.from(adoptedText(adopted)));
}
