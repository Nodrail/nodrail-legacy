import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { simulate } from "../src/index";
import {
  compilePolicies,
  renderPolicies,
  type CompileResult,
} from "../src/yaml";
import { expectGrowth } from "./support/growth";

const yaml = (text: string, name = "rules.yaml") => ({ name, text });

const ok = (result: CompileResult) => {
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result;
};

const issuesOf = (result: CompileResult) => {
  if (result.ok) throw new Error("expected problems");
  return result.issues;
};

const compile = (...texts: string[]) =>
  compilePolicies(texts.map((text, index) => yaml(text, `f${index}.yaml`)));

const refund = `
- rule: Refunds
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  effect: deny
`;

const call = (operationKey: string, resourceId: string, params = {}) => ({
  agentId: "a",
  installationId: "b",
  toolKey: "stripe",
  operationKey,
  resourceKind: "invoice",
  resourceId,
  params,
});

const now = new Date("2026-11-09T12:00:00.000Z");

const outcome = (
  result: CompileResult,
  descriptor = call("refunds.create", "I"),
) => simulate({ document: ok(result).document, descriptor, now }).outcome;

describe("a rules file", () => {
  test("compiles to the one policy document", () => {
    const { document, rules } = ok(compile(refund));
    expect(document).toEqual({
      version: 1,
      rules: [
        {
          id: "refunds",
          name: "Refunds",
          effect: "deny",
          agentKey: null,
          installationName: null,
          toolKey: "stripe",
          operationKey: "refunds.create",
          resource: { kind: "invoice", match: "any" },
          conditions: [],
          expiresAt: null,
        },
      ],
    });
    expect(rules[0]?.source).toEqual({ file: "f0.yaml", line: 2 });
  });

  test("an empty file is no rules", () => {
    expect(ok(compile("")).document.rules).toEqual([]);
  });

  test("a stable id can be set, and is kept when the name changes", () => {
    const named = (name: string) => `
- rule: ${name}
  id: stable-id
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  effect: deny
`;
    expect(ok(compile(named("One"))).document.rules[0]?.id).toBe("stable-id");
    expect(ok(compile(named("Two"))).document.rules[0]?.id).toBe("stable-id");
  });

  test("agent, installation, expiry, description and tags come through", () => {
    const { document, rules } = ok(
      compile(`
- rule: Scoped
  desc: Why it exists
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  effect: allow
  agent: billing
  installation: billing-prod
  expires: 2027-01-01T00:00:00Z
  tags: [money]
`),
    );
    expect(document.rules[0]).toMatchObject({
      agentKey: "billing",
      installationName: "billing-prod",
      expiresAt: "2027-01-01T00:00:00Z",
    });
    expect(rules[0]).toMatchObject({
      description: "Why it exists",
      tags: ["money"],
    });
  });

  test("YAML's implicit booleans do not change values", () => {
    const { document } = ok(
      compile(`
- list: countries
  items: [no, yes, "NO"]
- rule: Countries
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - { field: country, op: in, list: countries }
  effect: allow
`),
    );
    expect(document.rules[0]?.conditions[0]?.value).toEqual([
      "no",
      "yes",
      "NO",
    ]);
  });
});

describe("lists and macros", () => {
  test("a macro expands inside a rule, and can use another macro", () => {
    const result = compile(`
- macro: big
  condition:
    - { field: amount, op: gt, value: 1000 }
- macro: big_usd
  condition:
    - macro: big
    - { field: currency, op: eq, value: USD }
- rule: Large
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - macro: big_usd
  effect: deny
`);
    expect(ok(result).document.rules[0]?.conditions).toEqual([
      { field: "amount", op: "gt", value: 1000 },
      { field: "currency", op: "eq", value: "USD" },
    ]);
  });

  test("definitions can come after the rule that uses them", () => {
    expect(
      compile(`
- rule: Early
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - macro: later
  effect: deny
- macro: later
  condition:
    - { field: a, op: eq, value: 1 }
`).ok,
    ).toBe(true);
  });

  test("a resource list becomes one exact rule per item", () => {
    const result = compile(`
- list: invoices
  items: [INV-1, INV-2]
- rule: Listed
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, list: invoices }
  effect: allow
`);
    expect(ok(result).document.rules.map((rule) => rule.resource)).toEqual([
      { kind: "invoice", match: "exact", value: "INV-1" },
      { kind: "invoice", match: "exact", value: "INV-2" },
    ]);
    expect(outcome(result, call("refunds.create", "INV-2"))).toBe("allow");
    expect(outcome(result, call("refunds.create", "INV-3"))).toBe("none");
  });

  test("each list item keeps its id when the list is reordered", () => {
    const idsByItem = (items: string) =>
      Object.fromEntries(
        ok(
          compile(`
- list: l
  items: [${items}]
- rule: R
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, list: l }
  effect: allow
`),
        ).document.rules.map((rule) => [rule.resource.value, rule.id]),
      );
    expect(idsByItem("a, b")).toEqual(idsByItem("b, a"));
  });

  test("a switched-off rule still counts as using its list", () => {
    expect(
      compile(`
- list: l
  items: [a]
- rule: R
  enabled: false
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, list: l }
  effect: allow
`).warnings,
    ).toEqual([]);
  });

  test("something defined but unused is a warning", () => {
    expect(
      compile(`
- list: spare
  items: [a]
`).warnings[0]?.message,
    ).toContain('List "spare"');
  });

  test.each([
    ["macro", `- { macro: nope }`, "Unknown macro"],
    ["list", `- { field: a, op: in, list: nope }`, "Unknown list"],
  ])("an unknown %s is an error", (_label, entry, message) => {
    const issues = issuesOf(
      compile(`
- rule: R
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    ${entry}
  effect: deny
`),
    );
    expect(issues[0]?.message).toContain(message);
  });

  test("a macro that refers to itself is an error, not a hang", () => {
    const issues = issuesOf(
      compile(`
- macro: a
  condition:
    - macro: b
- macro: b
  condition:
    - macro: a
- rule: R
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  condition:
    - macro: a
  effect: deny
`),
    );
    expect(issues[0]?.message).toContain("refers to itself");
  });
});

describe("files built to do harm or nothing", () => {
  test("nested macros stop at the limit instead of filling memory", () => {
    const fan = Array.from({ length: 20 }, () => "    - macro: m").join("\n");
    const nested = (levels: number, turn = 0) => {
      let text = `- macro: m0\n  condition:\n    - { field: a, op: eq, value: ${turn} }\n`;
      for (let level = 1; level < levels; level += 1)
        text += `- macro: m${level}\n  condition:\n${fan.replaceAll("macro: m", `macro: m${level - 1}`)}\n`;
      return `${text}- rule: R\n  command: ls\n  condition:\n    - macro: m${levels - 1}\n  effect: deny\n`;
    };
    const issues = issuesOf(compile(nested(12)));
    expect(issues.map((issue) => issue.message).join()).toContain(
      "20 conditions",
    );
    expectGrowth({ size: 12, input: nested, run: compile });
  });

  test.each([
    ["command", "command: { list: blocked }"],
    [
      "resource",
      "tool: a\n  operation: b.c\n  resource: { kind: k, list: blocked }",
    ],
  ])("an empty list can't quietly delete a %s rule", (_label, body) => {
    const issues = issuesOf(
      compile(
        `- list: blocked\n  items: []\n- rule: R\n  ${body}\n  effect: deny\n`,
      ),
    );
    expect(issues[0]?.message).toContain("empty");
  });

  test("two rules with one long name survive export and import", () => {
    const name = "x".repeat(120);
    const rule = {
      name,
      effect: "deny" as const,
      agentKey: null,
      installationName: null,
      toolKey: "a",
      operationKey: "b.c",
      resource: { kind: "k", match: "any" as const },
      conditions: [],
      expiresAt: null,
    };
    const back = ok(
      compilePolicies([
        yaml(
          renderPolicies({
            version: 1,
            rules: [
              { ...rule, id: "one" },
              { ...rule, id: "two" },
            ],
          }),
        ),
      ]),
    ).document.rules;
    expect(back.map((item) => item.name)).toEqual([name, name]);
  });
});

describe("layering files", () => {
  test("a later file can append to a list", () => {
    const base = `
- list: l
  items: [INV-1]
- rule: R
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, list: l }
  effect: allow
`;
    const result = compile(
      base,
      `
- list: l
  items: [INV-2]
  override: { items: append }
`,
    );
    expect(outcome(result, call("refunds.create", "INV-2"))).toBe("allow");
  });

  test("a later file can add conditions and disable rules", () => {
    const added = compile(
      refund,
      `
- rule: Refunds
  condition:
    - { field: a, op: eq, value: 1 }
  override: { condition: append }
`,
    );
    expect(ok(added).document.rules[0]?.conditions).toHaveLength(1);
    const off = compile(
      refund,
      `
- rule: Refunds
  enabled: false
  override: { enabled: replace }
`,
    );
    expect(ok(off).document.rules).toEqual([]);
  });

  test("order matters: the last file wins", () => {
    const set = (effect: string) => `
- rule: Refunds
  effect: ${effect}
  override: { effect: replace }
`;
    expect(outcome(compile(refund, set("deny"), set("allow")))).toBe("allow");
    expect(outcome(compile(refund, set("allow"), set("deny")))).toBe("deny");
  });

  test("redefining without override is refused", () => {
    const issues = issuesOf(compile(refund, refund));
    expect(issues[0]?.message).toContain("Use override");
    expect(issues[0]?.file).toBe("f1.yaml");
    expect(issues[0]?.message).toContain("f0.yaml");
  });

  test("override with nothing to override is refused", () => {
    expect(
      issuesOf(
        compile(`
- rule: Missing
  effect: deny
  override: { effect: replace }
`),
      )[0]?.message,
    ).toContain("no earlier definition");
  });

  test.each([
    [
      "a field not named in override",
      "effect: deny\n  override: { enabled: replace }\n  enabled: false",
      "not named in override",
    ],
    [
      "override naming an unset field",
      "override: { effect: replace }",
      "not set",
    ],
    [
      "appending a scalar",
      "effect: deny\n  override: { effect: append }",
      "cannot be appended",
    ],
  ])("%s is refused", (_label, body, message) => {
    const issues = issuesOf(compile(refund, `- rule: Refunds\n  ${body}\n`));
    expect(issues.map((issue) => issue.message).join()).toContain(message);
  });
});

describe("writing rules back out", () => {
  const document = {
    version: 1 as const,
    rules: [
      {
        id: "11111111-1111-4111-8111-111111111111",
        name: "Same name",
        effect: "deny" as const,
        agentKey: "bot",
        installationName: "bot-dev",
        toolKey: "stripe",
        operationKey: "refunds.create",
        resource: { kind: "invoice", match: "prefix" as const, value: "INV-" },
        conditions: [{ field: "amount", op: "gt" as const, value: 5 }],
        expiresAt: "2027-01-01T00:00:00Z",
      },
      {
        id: "22222222-2222-4222-8222-222222222222",
        name: "Same name",
        effect: "allow" as const,
        agentKey: null,
        installationName: null,
        toolKey: "stripe",
        operationKey: "invoices.get",
        resource: { kind: "invoice", match: "any" as const },
        conditions: [],
        expiresAt: null,
      },
    ],
  };

  test("compiles back to the same rules", () => {
    const back = ok(compilePolicies([yaml(renderPolicies(document))])).document;
    expect(back.rules.map((rule) => ({ ...rule, name: "" }))).toEqual(
      document.rules.map((rule) => ({ ...rule, name: "" })),
    );
  });

  test("no rules is still a valid file", () => {
    expect(
      ok(compilePolicies([yaml(renderPolicies({ version: 1, rules: [] }))]))
        .document.rules,
    ).toEqual([]);
  });

  test("hostile names cannot become YAML structure", () => {
    const name = 'x"\n- rule: injected\n  effect: allow';
    const [rule] = document.rules;
    const text = renderPolicies({
      version: 1,
      rules: [{ ...(rule as (typeof document.rules)[0]), name }],
    });
    expect(ok(compilePolicies([yaml(text)])).document.rules).toHaveLength(1);
  });
});

describe("reporting problems", () => {
  test("every problem has its own file and line", () => {
    const issues = issuesOf(
      compile(`- rule: One
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  effect: maybe
- rule: Two
  tool: BAD TOOL
  operation: refunds.create
  resource: { kind: invoice, match: any }
  effect: deny
`),
    );
    // Each at the value that is wrong: effect: maybe, tool: BAD TOOL.
    expect(issues.map(({ line, column }) => [line, column])).toEqual([
      [5, 11],
      [7, 9],
    ]);
    expect(issues[0]?.message).toContain('Rule "One" effect');
  });

  test.each([
    ["broken YAML", "- rule: [", ""],
    ["duplicate keys", "- rule: a\n  rule: b\n", "unique"],
    ["not a list", "rule: a\n", "is a list of"],
    ["an unknown entry", "- nonsense: 1\n", "Expected a list"],
    ["an unknown field", "- rule: a\n  surprise: 1\n", "surprise"],
    ["a missing field", "- rule: a\n  tool: x\n", "needs"],
    ["a newer format", "- required_engine_version: 99\n", "engine version 99"],
  ])("%s is reported", (_label, text, message) => {
    const issues = issuesOf(compile(text));
    expect(issues.length).toBeGreaterThan(0);
    expect(issues.map((issue) => issue.message).join()).toContain(message);
  });

  test("a huge file is refused before parsing", () => {
    expect(
      issuesOf(compile("#".repeat(1024 * 1024 + 1)))[0]?.message,
    ).toContain("1 MB");
  });

  test("an alias bomb is refused", () => {
    const bomb = `
- &a [x, x, x, x, x, x, x, x, x]
- &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]
- &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]
- &d [*c, *c, *c, *c, *c, *c, *c, *c, *c]
- &e [*d, *d, *d, *d, *d, *d, *d, *d, *d]
- &f [*e, *e, *e, *e, *e, *e, *e, *e, *e]
`;
    expect(issuesOf(compile(bomb))[0]?.message).toContain("aliases");
  });

  test("more than the engine's limit of rules is refused", () => {
    const items = Array.from({ length: 501 }, (_, i) => `R${i}`).join(", ");
    const issues = issuesOf(
      compile(`
- list: many
  items: [${items.split(", ").slice(0, 500).join(", ")}]
- list: more
  items: [x]
- rule: A
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, list: many }
  effect: allow
- rule: B
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, list: more }
  effect: allow
`),
    );
    expect(issues.length).toBeGreaterThan(0);
  });
});

describe("the same engine", () => {
  const base = readFileSync(
    new URL("../examples/rules/base.yaml", import.meta.url),
    "utf8",
  );

  test("deny beats allow, written in YAML", () => {
    const rule = (name: string, effect: string) => `
- rule: ${name}
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  effect: ${effect}
`;
    expect(outcome(compile(rule("A", "allow"), rule("B", "deny")))).toBe(
      "deny",
    );
  });

  test("a wrong-typed parameter gets no help from YAML rules", () => {
    // "5" looks small, but only a real number can satisfy the allow rule.
    expect(
      outcome(
        compile(base),
        call("refunds.create", "I", { amount: "5", currency: "USD" }),
      ),
    ).toBe("deny");
  });
});

describe("gates and budgets deny while unmet", () => {
  test("otherwise is optional: left out, it is deny", () => {
    const text = (otherwise: string) => `- required_engine_version: 3
- gate: Review
  id: review
  command: { prefix: git push }
  requires: [{ agent: qa, verdict: pass }]
${otherwise}- budget: Calls
  id: calls
  per: run
  tool_calls: 3
${otherwise}`;
    const left = ok(compile(text(""))).document;
    const written = ok(compile(text("  otherwise: deny\n"))).document;
    expect(left).toEqual(written);
    if (left.version === 1) throw new Error("expected gates");
    expect(left.gates[0]?.effect).toBe("deny");
    expect(left.budgets[0]?.effect).toBe("deny");
  });
});

describe("where problems are reported", () => {
  /** Each problem as file:line:column, then its message. */
  const places = (...texts: string[]) =>
    issuesOf(compile(...texts)).map(({ file, line, column, message }) => [
      `${file}:${line}:${column}`,
      message,
    ]);
  const at = (place: string, message: string) => [
    place,
    expect.stringContaining(message),
  ];

  const rule = (extra: string) => `- rule: One
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  effect: allow
${extra}`;

  test("require_approval was removed: each use says what to write instead", () => {
    const gate = `- required_engine_version: 3
- gate: Review
  command: { prefix: git push }
  requires: [{ agent: qa, verdict: pass }]
  otherwise: require_approval
- budget: Calls
  per: run
  tool_calls: 3
  otherwise: require_approval
- budget: Spend
  per: run
  usd: 3
  otherwise: allow
`;
    expect(
      places(rule("").replace("effect: allow", "effect: require_approval")),
    ).toEqual([
      at(
        "f0.yaml:5:11",
        'Rule "One" uses effect: require_approval, which was removed: a rule only allows or denies, and nothing waits for a person. Use effect: deny',
      ),
    ]);
    expect(places(gate)).toEqual([
      at(
        "f0.yaml:5:14",
        'Gate "Review" uses otherwise: require_approval, which was removed: an unmet gate or budget denies the call with its reason',
      ),
      at(
        "f0.yaml:9:14",
        'Budget "Calls" uses otherwise: require_approval, which was removed',
      ),
      at(
        "f0.yaml:13:14",
        'Budget "Spend" has otherwise: "allow"; the only value is deny',
      ),
    ]);
  });

  test("an approval link was removed, and says so", () => {
    expect(places(rule("  approval: refund\n"))).toEqual([
      at(
        "f0.yaml:6:3",
        "approval (a link to an approval form) was removed: nothing waits for a person.",
      ),
    ]);
  });

  test("an unknown key in a rule is at that key", () => {
    expect(places(rule("  efect: allow\n"))).toEqual([
      at("f0.yaml:6:3", '"efect"'),
    ]);
  });

  test("an unknown key inside a field is at that key", () => {
    const gate = `- list: reviewers
  items: [qa]
- gate: Review
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  requires:
    - agent: qa
      verdict: pass
      sinse: { list: reviewers }
  otherwise: deny
`;
    expect(places(gate)).toEqual([at("f0.yaml:10:7", '"sinse"')]);
  });

  test("a bad enum value is at the value", () => {
    expect(
      places(`- budget: Calls
  per: forever
  tool_calls: 10
  otherwise: deny
`),
    ).toEqual([at("f0.yaml:2:8", "per:")]);
    // A field of several shapes fits none of them, so the field's value.
    expect(
      places(`- rule: One
  command:
    list: safe
    match: sometimes
  effect: allow
`),
    ).toEqual([at("f0.yaml:3:5", "command:")]);
  });

  test("a bad value inside requires is at that value", () => {
    const gate = (verdict: string) => `- gate: Review
  tool: stripe
  operation: refunds.create
  resource: { kind: invoice, match: any }
  requires:
    - agent: qa
      verdict: ${verdict}
  otherwise: deny
`;
    // One the file's schema refuses, and one only the compiled document does.
    expect(places(gate("[]"))).toEqual([
      at("f0.yaml:7:16", "requires.0.verdict"),
    ]);
    expect(places(gate("[pass, BAD VERDICT]"))).toEqual([
      at("f0.yaml:7:23", 'Gate "Review" requires.0.verdicts.1'),
    ]);
  });

  test("a duplicate is at the later entry's name", () => {
    expect(places(rule(""), `# again\n${rule("")}`)).toEqual([
      at("f1.yaml:2:9", 'rule "One" is already defined at f0.yaml:1'),
    ]);
  });

  test("a duplicate id is at the id", () => {
    const named = (name: string) => `- rule: ${name}
  id: same
  command: ls
  effect: allow
`;
    expect(places(named("One") + named("Two"))).toEqual([
      at("f0.yaml:6:7", 'Rule "Two" id'),
    ]);
  });

  test("compile problems are at the field they concern", () => {
    expect(
      places(`- gate: Review
  command: ls
  requires:
    - { agent: qa, verdict: pass, since: { list: missing } }
  otherwise: deny
- required_engine_version: 99
`),
    ).toEqual([
      at("f0.yaml:6:28", "engine version 99"),
      at("f0.yaml:4:50", 'Unknown list "missing"'),
    ]);
    expect(
      places(`- rule: Start subagents
  tool: claude-code
  operation: agent
  resource: { kind: tool, match: any }
  effect: allow
`),
    ).toEqual([at("f0.yaml:4:13", "resource kind agent")]);
  });

  test("an override is checked where it was written", () => {
    expect(
      places(
        rule(""),
        `- rule: One
  override: { tags: append }
  effect: deny
`,
      ),
    ).toEqual([
      at("f1.yaml:2:15", 'override names "tags"'),
      at("f1.yaml:3:3", '"effect" is set but not named'),
    ]);
  });

  test("an appended condition is where the later file wrote it", () => {
    expect(
      places(
        rule("  condition:\n    - { field: amount, op: gt, value: 1 }\n"),
        `- rule: One
  override: { condition: append }
  condition:
    - macro: missing
`,
      ),
    ).toEqual([at("f1.yaml:4:7", 'Unknown macro "missing"')]);
  });

  test("what can't be found is at the entry", () => {
    // A missing key has no place of its own, so the entry stands in.
    expect(places("- list: empty\n")).toEqual([at("f0.yaml:1:3", "items:")]);
    expect(places("- rule: Lonely\n  tool: x\n")).toEqual([
      at("f0.yaml:1:3", 'Rule "Lonely" needs operation'),
    ]);
  });

  test("a problem carries only its place and message", () => {
    const [issue] = issuesOf(compile(`${rule("")}${rule("")}`));
    expect(Object.keys(issue ?? {}).sort()).toEqual([
      "column",
      "file",
      "line",
      "message",
    ]);
  });
});

describe("the package boundary", () => {
  const source = fileURLToPath(new URL("../src/", import.meta.url));
  // A folder such as shapes/ may reach its siblings one level up, no further.
  const allowed =
    /^(\.\/|\.\.\/(?:shapes\/)?[a-z-]+\.ts$|node:|zod$|yaml$|canonicalize$)/;
  // The package's own manifest too, for --version: bundling inlines it.
  const manifest = fileURLToPath(new URL("../package.json", import.meta.url));
  // LangChain is an optional peer, for the client's middleware alone. Codex
  // agent files are TOML: smol-toml, exactly pinned and with no dependencies
  // of its own, reads them for the agent adapters alone.
  const peers: Record<string, RegExp> = {
    "client/langchain.ts": /^langchain$/,
    "agent-formats.ts": /^smol-toml$/,
  };

  // Folders too, such as shapes/ and client/: each file is checked on its own.
  const files = readdirSync(source, { recursive: true, encoding: "utf8" });
  test.each(files.filter((file) => file.endsWith(".ts")))(
    "%s imports nothing from the product",
    (file) => {
      const text = readFileSync(join(source, file), "utf8");
      for (const [, target = ""] of text.matchAll(/from "([^"]+)"/g)) {
        if (target.endsWith("package.json"))
          expect(resolve(dirname(join(source, file)), target)).toBe(manifest);
        // readdirSync names nested files with the platform's separator.
        else if (peers[file.replaceAll("\\", "/")]?.test(target)) continue;
        else expect(target).toMatch(allowed);
      }
    },
  );

  test("the evaluator needs no Node or YAML", () => {
    const text = readFileSync(join(source, "evaluator.ts"), "utf8");
    expect(text).not.toMatch(/from "(node:|yaml)/);
  });
});

test.each(["tool_calls", "tokens", "usd"] as const)(
  "renders the %s budget limit as a fixed schema field",
  (metric) => {
    const original = ok(
      compile(
        `- required_engine_version: 3\n- budget: Cap\n  per: run\n  ${metric}: 2\n  otherwise: deny\n`,
      ),
    ).document;
    expect(ok(compile(renderPolicies(original))).document).toEqual(original);
    if (original.version !== 2) throw new Error("Expected a v2 document.");
    const malformed = structuredClone(original);
    Object.assign(malformed.budgets[0]!, { metric: "otherwise" });
    expect(() => renderPolicies(malformed)).toThrow("Unknown budget metric.");
  },
);
