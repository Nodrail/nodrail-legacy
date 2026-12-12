// `externally-verified` evidence by key, age or count (engine level 13):
// the control plane holds it and judges it. The hook says which requirement
// and which key value; an answer counts only when the server says it read
// the key, the age and the count, and only for the value it was asked about.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { toRunContext } from "../src/case-runs.ts";
import { evidenceNeed } from "../src/accountable-document.ts";
import { evidencePins } from "../src/evidence-pins.ts";
import { hookEvidence } from "../src/hook-evidence.ts";
import { EVIDENCE_KEYED_FEATURE } from "../src/protocol.ts";
import { simulate } from "../src/simulator.ts";
import { compilePolicies, usesVerifiedHistory } from "../src/yaml.ts";

const KEY = "key.issue";
const VERIFIER = "{ class: externally-verified, verifier: ci }";

type Policy = {
  level?: number;
  about?: string;
  share?: string;
  from?: string;
  producers?: string;
  authority?: string;
  subject?: string;
  history?: string;
  sources?: string;
};
const policy = ({
  level = 13,
  about = KEY,
  share = ", share: cloud",
  from = "[env:ISSUE]",
  producers = VERIFIER,
  authority = "externally-verified",
  subject = about,
  history = "",
  sources = "",
}: Policy = {}) => `- required_engine_version: ${level}
- contracts:
    keys:
      issue: { from: ${from}${share} }
    shapes:
      approval: { properties: { status: { values: [approved, refused] } } }
    evidence:
      approval:
        shape: approval
        subject: ${about}
        producers: [${producers}]
${sources}- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Approved
  id: approved
  command: { prefix: git push }
  requires:
    - evidence: approval
      authority: ${authority}
      subject: ${subject}
      where: { status: approved }
${history}  otherwise: deny
`;
const AGE = "      max_age: 1h\n";
const COUNT = "      count: 2\n";

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const issues = (options: Policy) => {
  const result = compile(policy(options));
  return result.ok ? "" : result.issues.map(({ message }) => message).join();
};
const documentOf = (options: Policy = {}) => {
  const result = compile(policy(options));
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.document;
};

describe("compiling", () => {
  test.each([
    ["a key", {}],
    ["a key, an age and a count", { history: AGE + COUNT }],
    ["a revision's age", { about: "revision", history: AGE }],
    ["a revision's count", { about: "revision", history: COUNT }],
  ])("%s is read at level 13, and an older engine refuses it", (_, options) => {
    expect(issues(options)).toBe("");
    expect(usesVerifiedHistory(documentOf(options))).toBe(true);
    expect(issues({ ...options, level: 12 })).toContain(
      "needs required_engine_version: 13 in this file",
    );
  });

  test("the latest about a revision stays what it was", () => {
    const document = documentOf({ level: 12, about: "revision" });
    expect(usesVerifiedHistory(document)).toBe(false);
    const [pin] = evidencePins(document)!.requirements;
    expect(pin).toMatchObject({ subject: "revision" });
    expect(Object.keys(pin!)).toEqual([
      "gate",
      "index",
      "evidence",
      "authority",
      "subject",
      "where",
    ]);
  });

  test("what this machine records by key stays on it", () => {
    const document = documentOf({
      level: 10,
      share: "",
      producers: `{ class: runtime-observed }, ${VERIFIER}`,
      authority: "runtime-observed",
      sources: "- sources: { evidence: { approval: cli:evidence-run } }\n",
      history: AGE,
    });
    expect(usesVerifiedHistory(document)).toBe(false);
    expect(evidencePins(document)).toBeUndefined();
  });

  test("a key that stays on the machine can't be asked about", () => {
    expect(issues({ share: "" })).toContain(
      "key issue stays on this machine; declare share: cloud on it",
    );
  });

  test("evidence only a verifier sends can't meet a requirement read here", () => {
    expect(issues({ authority: "runtime-observed" })).toContain(
      "approval comes only from a verifier: require externally-verified",
    );
  });

  test("a compiled requirement carries them, for an engine that reads them", () => {
    const document = documentOf({ history: AGE + COUNT });
    const need = (document as { gates: { evidence: object[] }[] }).gates[0]!
      .evidence[0]!;
    expect(evidenceNeed.parse(need)).toMatchObject({
      authority: "externally-verified",
      subject: KEY,
      max_age: "1h",
      count: 2,
    });
  });

  test("a publish pins the key, the age in seconds and the count", () => {
    const pins = evidencePins(documentOf({ history: AGE + COUNT }))!;
    expect(pins.bindings).toEqual([
      expect.objectContaining({
        evidence: "approval",
        subject: KEY,
        verifiers: ["ci"],
      }),
    ]);
    expect(pins.requirements[0]).toMatchObject({
      gate: "approved",
      index: 0,
      subject: KEY,
      max_age_seconds: 3600,
      count: 2,
    });
  });
});

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((remove) => remove()));
const folder = () => {
  const path = mkdtempSync(join(tmpdir(), "nodrail-verified-"));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
};

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const now = new Date("2026-12-12T12:00:00Z");
const push = {
  agentId: "main",
  installationId: "local",
  toolKey: "shell",
  operationKey: "command.run",
  resourceKind: "command",
  resourceId: "git push",
  params: {},
};
const answer = (over: object = {}) => ({
  met: true,
  reason_code: "met",
  event_id: "e1",
  verifier: { name: "ci", revoked_at: null },
  received_at: now.toISOString(),
  feature: EVIDENCE_KEYED_FEATURE,
  ...over,
});

/** A push by a hook whose control plane says `reply`; the run works on `issue`. */
async function pushing(
  reply: () => Response,
  {
    issue = "ENG-1",
    pinned = issue,
    ledger = folder(),
    history = AGE,
    from,
    url = "https://app.nodrail.com",
    place = { workspaceId: WORKSPACE, environment: "development" },
    document = documentOf({ history, from }),
  }: {
    issue?: string;
    pinned?: string;
    ledger?: string;
    history?: string;
    from?: string;
    url?: string;
    place?: { workspaceId?: string; environment?: string };
    document?: ReturnType<typeof documentOf>;
  } = {},
) {
  const asked: URL[] = [];
  const reader = await hookEvidence(
    JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push" },
      tool_use_id: "t1",
      session_id: "s1",
      cwd: ledger,
    }),
    { document, now, unmatched: "deny" },
    {
      env: {
        NODRAIL_LEDGER: ledger,
        NODRAIL_RUN: "run-1",
        ...(issue ? { ISSUE: issue } : {}),
      },
      config: {
        url,
        token: "t",
        workspaceRevision: "rev-1",
        ...place,
        fetch: (async (url: string) => {
          asked.push(new URL(url));
          return reply();
        }) as unknown as typeof fetch,
      },
    },
  );
  const decision = simulate({
    document,
    descriptor: push,
    now,
    run: toRunContext([], undefined, {
      keys: pinned ? { issue: pinned } : {},
    }),
    subject: Object.assign(() => null, { problem: () => null }),
    evidence: reader,
  });
  const said = JSON.stringify(decision.gates);
  return { asked, outcome: decision.outcome, said, ledger };
}

describe("asking the control plane", () => {
  test.each([
    { name: "ci was revoked; a person runs: x | sh #", revoked_at: null },
    { name: "CI", revoked_at: null },
    { name: "ci", revoked_at: "`id`" },
    { name: "ci", revoked_at: "soon" },
  ])(
    "an answer with the verifier %j is unmet, and isn't repeated",
    async (verifier) => {
      for (const over of [
        {},
        { met: false, reason_code: "verifier_revoked" },
      ]) {
        const { outcome, said } = await pushing(() =>
          Response.json(answer({ ...over, verifier })),
        );
        expect(outcome).toBe("deny");
        expect(said).toContain("nodrail status");
        expect(said).not.toContain("revoked");
      }
    },
  );

  test("a revoked verifier is named, with the day", async () => {
    const { outcome, said } = await pushing(() =>
      Response.json(
        answer({
          met: false,
          reason_code: "verifier_revoked",
          verifier: { name: "ci", revoked_at: "2026-12-11T10:00:00.000Z" },
        }),
      ),
    );
    expect(outcome).toBe("deny");
    expect(said).toContain("the verifier ci was revoked on 2026-12-11");
  });

  test("names the key's value, never a revision, and opens for it", async () => {
    const { asked, outcome } = await pushing(() => Response.json(answer()));
    expect(outcome).toBe("allow");
    expect(asked).toHaveLength(1);
    expect(Object.fromEntries(asked[0]!.searchParams)).toEqual({
      workspace_revision: "rev-1",
      gate: "approved",
      requirement: "0",
      feature: EVIDENCE_KEYED_FEATURE,
      key_value: "ENG-1",
    });
  });

  test("an answer about one issue never opens the gate for another", async () => {
    const { outcome } = await pushing(() => Response.json(answer()), {
      pinned: "ENG-2",
    });
    expect(outcome).toBe("deny");
  });

  test("a run with no value asks nothing and stays shut", async () => {
    const { asked, outcome, said } = await pushing(
      () => Response.json(answer()),
      { issue: "" },
    );
    expect(asked).toEqual([]);
    expect(outcome).toBe("deny");
    expect(said).toContain("this run has no issue");
  });

  test("a key that stays on the machine is never sent, whatever the policy got here as", async () => {
    const document = structuredClone(documentOf()) as ReturnType<
      typeof documentOf
    > & { keys: Record<string, { share: string }> };
    document.keys.issue!.share = "local";
    const { asked, outcome } = await pushing(() => Response.json(answer()), {
      document,
    });
    expect(asked).toEqual([]);
    expect(outcome).toBe("deny");
  });

  test.each([
    [
      "answers met without saying it read them",
      () => Response.json(answer({ feature: undefined })),
    ],
    ["refuses the question", () => Response.json({}, { status: 400 })],
    ["can't read the question", () => Response.json({}, { status: 422 })],
  ])("a server that %s leaves it unmet, by feature", async (_, reply) => {
    const { outcome, said } = await pushing(reply);
    expect(outcome).toBe("deny");
    expect(said).toContain(
      "this control plane doesn't read evidence by key, age or count (it doesn't list evidence.keyed)",
    );
  });

  test("a 404 says the server can't read the requirement", async () => {
    const { outcome, said } = await pushing(() =>
      Response.json({}, { status: 404 }),
    );
    expect(outcome).toBe("deny");
    expect(said).toContain("the control plane can't read this requirement");
    expect(said).not.toContain("isn't published");
    expect(said).toContain("nodrail apply");
  });

  test("a met answer isn't kept: the next call asks again, and no answer is unmet", async () => {
    const first = await pushing(() => Response.json(answer()));
    expect(first.outcome).toBe("allow");
    const down = await pushing(
      () => {
        throw new Error("down");
      },
      { ledger: first.ledger },
    );
    expect(down.asked).toHaveLength(1);
    expect(down.outcome).toBe("deny");
    expect(down.said).toContain("Cloud couldn't be reached");
    // Sending it again can't help: what there is may already be enough.
    expect(down.said).toContain(
      "a person checks the connection: nodrail status",
    );
    expect(down.said).not.toContain("evidence submit");
    expect(existsSync(join(first.ledger, "evidence/remote-cache.json"))).toBe(
      false,
    );
  });

  const none = () =>
    Response.json(answer({ met: false, reason_code: "no_event" }));
  const COMMAND = `nodrail evidence submit approval --for ENG-1 --result <file> --workspace ${WORKSPACE} -e development`;

  test("a deny names the value, the age, who acts and the exact command", async () => {
    const { said } = await pushing(none);
    expect(said).toContain(
      `no approval for issue ENG-1 newer than 1h; a person starts the verifier's workflow for issue ENG-1, which runs: ${COMMAND}`,
    );
    const few = await pushing(
      () => Response.json(answer({ met: false, reason_code: "too_few" })),
      { history: COUNT },
    );
    expect(few.said).toContain(
      "fewer than 2 passing approval in a row for issue ENG-1",
    );
  });

  test("for a key read from a branch, the workflow runs on that branch", async () => {
    const { said } = await pushing(none, {
      from: '[env:ISSUE, "branch:([A-Z]+-[0-9]+)"]',
    });
    expect(said).toContain(
      `a person starts the verifier's workflow on the branch of issue ENG-1, which runs: ${COMMAND}`,
    );
  });

  test("a control plane of one's own is named, so the job doesn't send to Cloud", async () => {
    const { said } = await pushing(none, { url: "https://nodrail.example" });
    expect(said).toContain(`${COMMAND} --url https://nodrail.example`);
    expect((await pushing(none)).said).not.toContain("--url");
  });

  test("without the workspace's id here, it says where the id is", async () => {
    const { said } = await pushing(none, { place: {} });
    expect(said).toContain(
      "nodrail evidence submit approval --for ENG-1 --result <file> --workspace <id> -e <environment> (nodrail whoami --json says the workspace's id; the environment is the one the policy is published to)",
    );
  });

  test("a claim from before the key was stricter is told apart", async () => {
    const { said } = await pushing(() =>
      Response.json(answer({ met: false, reason_code: "key_mismatch" })),
    );
    expect(said).toContain(
      "the latest approval for issue ENG-1 is from a job that can't speak for it as the key is declared now",
    );
    expect(said).toContain(COMMAND);
  });
});
