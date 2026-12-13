// Every recipe in docs/recipes.md is a project that locks and plans: each
// `yaml contracts` block is written out as its files (nodrail.yaml, the
// resources in the folder it names, the rules file it imports), locked with
// `nodrail policy lock`, and planned on every runtime it declares. Each
// saved query it declares is run over a ledger of the steps its own shapes
// allow, and must match some, so a query can't name a path no step has.
// Each gate is driven through the hook `apply` installs: its command is
// denied until the gate is met (a valid receipt, or the check's evidence),
// then allowed, so a recipe can't gate a command no rule allows.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "vitest";
import { parse, stringify } from "yaml";
import { stepQuery } from "@nodrail/sdk";
import { queryRuns } from "@nodrail/sdk/ledger";
import { PASSED_ENV } from "../src/mcp/check-tools.ts";
import { serverFor } from "../src/mcp/main.ts";
import { projectFolder } from "./support/project-folder.ts";
import { codexTools, locked, planFor } from "./support/setup-project.ts";

type Property = {
  values?: unknown[];
  type?: string;
  min?: number;
  role?: string;
  properties?: Record<string, Property>;
};
type Recipe = {
  "nodrail.yaml": {
    runtimes: string[];
    resources?: string;
    imports?: (string | { ref: string })[];
    shapes?: Record<string, { properties: Record<string, Property> }>;
    receipts?: Record<string, { shape: string }>;
    keys?: Record<string, unknown>;
    queries?: Record<string, Record<string, unknown>>;
    checks?: Record<string, { command: string[] }>;
  };
  resources?: {
    kind: string;
    metadata: { name: string };
    spec?: { receipt?: string; brief?: string };
  }[];
  policy?: Record<string, any>[];
};

const page = readFileSync(
  join(import.meta.dirname, "../docs/recipes.md"),
  "utf8",
);
/** Each recipe by the heading of its section. */
const recipes = page
  .split(/^## /m)
  .slice(1)
  .flatMap((section) =>
    [...section.matchAll(/^```yaml contracts\n([\s\S]*?)^```$/gm)].map(
      ([, body]) => [section.split("\n")[0]!, parse(body!) as Recipe] as const,
    ),
  );

/** The project's files, where its manifest says they are. */
function filesOf(heading: string, recipe: Recipe) {
  const manifest = recipe["nodrail.yaml"];
  const files: Record<string, string> = {
    "nodrail.yaml": stringify(manifest),
  };
  if (recipe.resources) {
    if (!manifest.resources)
      throw new Error(`${heading}: resources, but no resources: folder`);
    files[join(manifest.resources, "agents.yaml")] = recipe.resources
      .map((resource) => stringify(resource))
      .join("---\n");
  }
  if (recipe.policy) {
    const [file] = (manifest.imports ?? [])
      .map((ref) => (typeof ref === "string" ? ref : ref.ref))
      .filter((ref) => ref.startsWith("./"));
    if (!file)
      throw new Error(
        `${heading}: a policy, but nodrail.yaml imports no ./ rules file to hold it`,
      );
    files[file] = stringify(recipe.policy);
  }
  return files;
}

/** Each value a property allows, its first one in every other property. */
function valuesOf(properties: Record<string, Property>) {
  const first = (property: Property): unknown =>
    property.properties
      ? Object.fromEntries(
          Object.entries(property.properties).map(([name, each]) => [
            name,
            first(each),
          ]),
        )
      : (property.values?.[0] ??
        (property.type === "integer" || property.type === "number"
          ? (property.min ?? 0)
          : property.type === "boolean"
            ? true
            : "sample"));
  const base = first({ properties }) as Record<string, unknown>;
  return [
    base,
    ...Object.entries(properties).flatMap(([name, property]) =>
      (property.values ?? []).map((value) => ({ ...base, [name]: value })),
    ),
  ];
}

/** A run ledger of the steps the recipe's agents and receipts allow. */
function ledgerOf(recipe: Recipe) {
  const manifest = recipe["nodrail.yaml"];
  const at = new Date().toISOString();
  const keys = Object.keys(manifest.keys ?? {}).map((name) => ({
    type: "run.key",
    at,
    name,
    value: "SAMPLE-1",
    source: "env:SAMPLE",
  }));
  const step = (agent: string, extra: object) => [
    {
      type: "action",
      step: null,
      agent: "main",
      at,
      tool: "claude-code",
      operation: "agent",
      outcome: "allow",
    },
    { type: "step.started", step: `s${agent}`, agent, at },
    {
      type: "step.finished",
      step: `s${agent}`,
      agent,
      at,
      verdict: null,
      findings: [],
      usage: { tokens: 10, usd: 0.5 },
      ...extra,
    },
  ];
  const events = (recipe.resources ?? [])
    .filter((resource) => resource.kind === "Agent")
    .flatMap(({ metadata: { name }, spec = {} }) => {
      const receipt = spec.receipt && manifest.receipts?.[spec.receipt];
      if (!receipt) return step(name, {});
      const { properties } = manifest.shapes![receipt.shape]!;
      const said = Object.keys(properties).find(
        (each) => properties[each]!.role === "verdict",
      );
      return valuesOf(properties).flatMap((value) =>
        step(name, {
          verdict: said ? value[said] : null,
          receipt: {
            name: spec.receipt,
            contract: `sha256:${"0".repeat(64)}`,
            state: "valid",
            via: "stop",
            value,
            findings: 0,
            issues: [],
            reason: null,
          },
        }),
      );
    });
  return [{ run: "r", events: [...keys, ...events] }] as never;
}

test("the page has a recipe for each common need", () => {
  expect(recipes.length).toBeGreaterThanOrEqual(9);
});

test.each(recipes)(
  "%s: locks and plans on each runtime it declares",
  async (heading, recipe) => {
    const p = await locked(filesOf(heading, recipe), codexTools());
    for (const runtime of recipe["nodrail.yaml"].runtimes) {
      // Codex can't be set up on Windows yet; plan says so (codex.ts).
      if (runtime === "codex" && process.platform === "win32") continue;
      const plan = planFor(p, runtime);
      expect(plan.problems, runtime).toEqual([]);
      expect(
        plan.checks.filter((check) => !check.ok),
        runtime,
      ).toEqual([]);
    }
  },
);

test.each(recipes.filter(([, recipe]) => recipe["nodrail.yaml"].queries))(
  "%s: each saved query matches steps the recipe's shapes allow",
  (_, recipe) => {
    const runs = ledgerOf(recipe);
    for (const [name, saved] of Object.entries(
      recipe["nodrail.yaml"].queries!,
    )) {
      const query = stepQuery.parse(saved);
      const { rows } = queryRuns(runs, query);
      const matched = rows.filter(
        (row) => !query.group_by || row.group !== null,
      );
      expect(matched.length, `${name} matches no step`).toBeGreaterThan(0);
      for (const measure of query.measures.filter((each) =>
        each.startsWith("sum("),
      ))
        expect(
          matched.some((row) => row.values[measure] !== null),
          `${name}: ${measure} reads nothing`,
        ).toBe(true);
    }
  },
);

/** A git repository of the recipe's files, applied for its first runtime. */
async function applied(heading: string, recipe: Recipe, runtime: string) {
  // The checks folder (~/.nodrail/checks) is in a home of the test's own.
  const home = mkdtempSync(join(tmpdir(), "nodrail-recipes-home-"));
  // What a check sees of the server's environment, as a person's server
  // has it: on Windows, npm.cmd needs PATHEXT, SystemRoot, ComSpec, the
  // temp and profile folders. A fake claude and codex first on PATH.
  const env: Record<string, string> = {
    ...Object.fromEntries(
      PASSED_ENV.filter((key) => !/^(PATH|Path|HOME)$/.test(key)).flatMap(
        (key) =>
          process.env[key] === undefined ? [] : [[key, process.env[key]!]],
      ),
    ),
    PATH: `${codexTools()}${delimiter}${process.env.PATH}`,
    HOME: home,
  };
  const p = projectFolder(
    {
      ...filesOf(heading, recipe),
      ".gitignore": ".claude/\n.codex/\n.nodrail/\n.mcp.json\n",
      // What the evidence recipes' checks run: a passing suite, an approval.
      "package.json": JSON.stringify({
        scripts: { test: "node --version", approved: "node --version" },
      }),
    },
    env,
  );
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: p.cwd, stdio: "pipe" });
  git("init", "-q", "-b", "feat/OPS-1");
  const lock = await p.run("policy", "lock");
  expect(lock.err).toBe("");
  const apply = await p.run("apply", "--yes", "--runtime", runtime);
  expect(apply.code, apply.err).toBe(0);
  git("add", "--all");
  git(
    "-c",
    "user.name=T",
    "-c",
    "user.email=t@example.com",
    "commit",
    "-qm",
    "r",
  );
  return { ...p, env };
}

/** A receipt that meets a requirement, in the agent's declared shape. */
function receiptFor(recipe: Recipe, need: Record<string, any>) {
  const manifest = recipe["nodrail.yaml"];
  const agent = recipe.resources!.find(
    (each) => each.kind === "Agent" && each.metadata.name === need.agent,
  )!;
  const { properties } =
    manifest.shapes![manifest.receipts![agent.spec!.receipt!]!.shape]!;
  const value: Record<string, unknown> = { ...valuesOf(properties)[0] };
  const said = Object.keys(properties).find(
    (each) => properties[each]!.role === "verdict",
  );
  if (said && need.verdict !== undefined)
    value[said] = [need.verdict].flat()[0];
  Object.assign(value, need.where ?? {});
  return `Done.\n\n\`\`\`nodrail-receipt\n${stringify(value)}\`\`\`\n`;
}

/** The step a saved query counts, as a requirement on its agent. */
const queryNeed = ({
  agent,
  where,
}: Record<string, any>): Record<string, any> => ({
  agent,
  verdict: where.verdict,
});

const gated = recipes.filter(([, recipe]) =>
  recipe.policy?.some((entry) => "gate" in entry),
);

test("the gated recipes are the ones the page shows", () => {
  expect(gated.map(([heading]) => heading)).toEqual([
    "A gate backed by evidence",
    "A gate on your own receipt fields",
    "A review gate across runs",
    "A gate on a fresh approval",
    "Receipts from Codex subagents",
  ]);
});

test.each(gated)(
  "%s: the hook denies the gated command until the gate is met, then allows it",
  async (heading, recipe) => {
    const runtime = recipe["nodrail.yaml"].runtimes[0]!;
    // Codex can't be set up on Windows yet; plan says so (codex.ts).
    if (runtime === "codex" && process.platform === "win32") return;
    const p = await applied(heading, recipe, runtime);
    const host = runtime === "codex" ? ["--host", "codex"] : [];
    const session = `recipe-${Date.now()}`;
    const event = (body: object) =>
      p.runWith(
        { stdin: JSON.stringify({ session_id: session, cwd: p.cwd, ...body }) },
        "policy",
        "hook",
        join(p.cwd, ".nodrail/effective.yaml"),
        ...host,
      );
    let calls = 0;
    // The decision, and why, so a failure says what held the command.
    const decide = async (command: string) => {
      const { out, err } = await event({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: `call_${++calls}`,
        tool_input: { command },
      });
      const answer = out ? JSON.parse(out).hookSpecificOutput : null;
      return {
        decision: answer?.permissionDecision ?? "allow",
        why: `${answer?.permissionDecisionReason ?? ""} ${err}`.trim(),
      };
    };
    const checked: string[] = [];
    for (const gate of recipe.policy!.filter((entry) => "gate" in entry)) {
      const command = gate.command.prefix as string;
      const before = await decide(command);
      expect(before.decision, `${command} before: ${before.why}`).toBe("deny");
      for (const asked of gate.requires as Record<string, any>[]) {
        // A saved query counts the steps of its agent that say what it asks.
        const need = asked.query
          ? queryNeed(recipe["nodrail.yaml"].queries![asked.query]!)
          : asked;
        if (need.evidence) {
          const server = await serverFor(["--allow-checks"], p.env, {
            cwd: p.cwd,
            home: p.home,
          });
          const client = new Client({ name: "recipes", version: "1" });
          const [mine, theirs] = InMemoryTransport.createLinkedPair();
          await server.connect(theirs);
          await client.connect(mine);
          const result = await client.callTool({
            name: "nodrail_run_check",
            arguments: { name: need.evidence },
          });
          await client.close();
          const [first] = result.content as { text: string }[];
          checked.push(first!.text);
          // The check ran and passed: its own exit code, with its output.
          expect(JSON.parse(first!.text), first!.text).toMatchObject({
            recorded: true,
            observed: { exit_code: 0 },
            validation: { state: "valid" },
          });
        } else {
          const child = { agent_id: `a-${++calls}`, agent_type: need.agent };
          await event({
            hook_event_name: "PreToolUse",
            tool_name: "Agent",
            tool_input: { subagent_type: need.agent, prompt: "Review." },
          });
          await event({ hook_event_name: "SubagentStart", ...child });
          await event({
            hook_event_name: "SubagentStop",
            ...child,
            last_assistant_message: receiptFor(recipe, need),
          });
        }
      }
      const after = await decide(command);
      expect(
        after.decision,
        `${command} after: ${after.why}\n${checked.join("\n")}`,
      ).toBe("allow");
    }
  },
);
