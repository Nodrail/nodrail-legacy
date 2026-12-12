// A gate on a saved query (engine level 10) is counted by the control plane
// in a connected project (feature gate.query). One that doesn't list it is
// never given such a gate, and neither is any when the query reads a key or
// a field that stays on each machine.
import { describe, expect, test } from "vitest";
import { queriesSource } from "../src/contracts/sources.ts";
import { unservedFeature } from "../src/setup/connect-features.ts";
import { locked, RESOURCES } from "./support/setup-project.ts";

const GATED = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: [env:NODRAIL_ISSUE], share: cloud }
- queries:
    shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Shipped
  command: { prefix: git push }
  requires:
    - { query: shipped, per: key.issue }
`;

const PLAIN = `- required_engine_version: 3
- rule: Push
  command: { prefix: git push }
  effect: allow
`;

describe("publishing a gate on a saved query", () => {
  test("is refused by a control plane without gate.query, naming it", async () => {
    const said = await unservedFeature(GATED, async () => ({
      features: ["run.keys"],
    }));
    expect(said).toContain("gate.query");
    expect(said).toContain("requires[].query");
  });

  test("goes ahead with one that lists it", async () => {
    expect(
      await unservedFeature(GATED, async () => ({
        features: ["gate.query", "step.keys"],
      })),
    ).toBeNull();
  });

  test("per key is refused by one that counts steps by their run's key", async () => {
    const old = async () => ({ features: ["gate.query"] });
    expect(await unservedFeature(GATED, old)).toContain("step.keys");
    const whole = GATED.replace(", per: key.issue", "");
    expect(await unservedFeature(whole, old)).toBeNull();
  });

  const lists = async () => ({ features: ["gate.query", "step.keys"] });

  test("is refused when its key stays on each machine, naming the key", async () => {
    const said = await unservedFeature(
      GATED.replace(", share: cloud", ""),
      lists,
    );
    expect(said).toContain("Gate Shipped reads query shipped by key issue");
    expect(said).toContain("share: cloud");
  });

  test("is refused when the query filters on a key that stays", async () => {
    const said = await unservedFeature(
      GATED.replace(
        "issue: { from: [env:NODRAIL_ISSUE], share: cloud }",
        "issue: { from: [env:NODRAIL_ISSUE], share: cloud }\n      team: { from: [env:TEAM] }",
      ).replace("since: 7d", "since: 7d, keys: { team: core }"),
      lists,
    );
    expect(said).toContain("by key team");
  });

  const withField = (field: string) =>
    GATED.replace(
      "- queries:",
      `    shapes:
      review: { properties: { verdict: { values: [ship, hold], role: verdict }, area: ${field} } }
    receipts: { reviewer: { shape: review } }
- queries:`,
    ).replace("verdict: ship", "value.area: api");

  test("is refused when it filters on a field that stays, naming it", async () => {
    const said = await unservedFeature(
      withField("{ type: string, max: 50 }"),
      lists,
    );
    expect(said).toContain("by value.area");
    expect(
      await unservedFeature(
        withField("{ type: string, max: 50, share: cloud }"),
        lists,
      ),
    ).toBeNull();
  });

  test("never asks the server about a policy that doesn't need it", async () => {
    let asked = false;
    expect(
      await unservedFeature(PLAIN, async () => {
        asked = true;
        return {};
      }),
    ).toBeNull();
    expect(asked).toBe(false);
  });
});

describe("a hook from before the control plane counted", () => {
  const CONNECTED = `id: 0b8e0a53-7a3e-4a53-9d0b-5a6f6f3f1f10
connect:
  decide: cloud
  url: https://example.test
  workspace: example
  environment: development
`;
  const noted = async (policy: string, connect: string) => {
    const p = await locked({
      ...RESOURCES,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}${connect}`,
      "policies/base.yaml": policy,
    });
    return p.plan().notes.filter((note) => note.includes("version: 13"));
  };

  test("plan says which gate it would decide itself, and how to stop it", async () => {
    const [note, ...more] = await noted(GATED, CONNECTED);
    expect(more).toEqual([]);
    expect(note).toContain("Gate Shipped");
    expect(note).toContain("from its own machine's runs");
    expect(note).toContain("blocks every call");
  });

  test.each([
    ["the file asks for level 13", GATED.replace("10", "13"), CONNECTED],
    ["no gate reads a query", PLAIN, CONNECTED],
    ["the project isn't connected", GATED, ""],
  ])("plan says nothing when %s", async (_name, policy, connect) => {
    expect(await noted(policy, connect)).toEqual([]);
  });
});

describe("the queries plan carries to the hook", () => {
  const manifest = `kind: nodrail.project/v1
queries:
  shipped: { agent: reviewer, where: { verdict: ship }, since: 7d }
  scorecard: { group_by: agent, since: 30d }
`;
  const gate = `- gate: Shipped
  command: { prefix: git push }
  requires: [{ query: shipped }]
`;

  test("are only those a gate names, at engine level 10", () => {
    const source = queriesSource(manifest, [{ text: gate }]);
    expect(source?.text).toContain("required_engine_version: 10");
    expect(source?.text).toContain("shipped:");
    expect(source?.text).not.toContain("scorecard");
  });

  test("are none when no gate names one, so the level stays", () => {
    expect(queriesSource(manifest, [{ text: PLAIN }])).toBeNull();
  });

  test("leave a query a rule file declares itself to it", () => {
    const own = `${gate}- queries:\n    shipped: { agent: qa }\n`;
    expect(queriesSource(manifest, [{ text: own }])).toBeNull();
  });
});
