// Engine level 10: evidence about a key (`subject: key.<name>`), read by
// age (`max_age`) and by count (`count`), so "an approval for ENG-1 newer
// than 1h" and "two passing runs since the last change" are gates. Each
// deny names what produces the missing evidence.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readEvidence as releasedReadEvidence } from "./fixtures/released/evidence-0.16.1";
import { toRunContext } from "../src/case-runs";
import {
  readEvidence,
  recordEvidence,
  type EvidenceEvent,
} from "../src/evidence";
import { evidenceNeed, type EvidenceNeed } from "../src/accountable-document";
import { remoteAsks } from "../src/hook-evidence";
import { evidencePins } from "../src/evidence-pins";
import { evidenceShortfall, localOnly } from "../src/run-evidence";
import { simulate } from "../src/simulator";
import { compilePolicies } from "../src/yaml";

const RULES = `- required_engine_version: 10
- contracts:
    keys:
      issue: { from: ["branch:([A-Z][A-Z0-9]+-\\\\d+)"] }
    shapes:
      approval:
        properties:
          approved: { type: boolean }
    evidence:
      approval:
        shape: approval
        producers: [{ class: runtime-observed }]
        subject: key.issue
- sources:
    evidence: { approval: cli:evidence-run }
- rule: Push
  command: { prefix: git push }
  effect: allow
- gate: Approved before a push
  id: approved
  command: { prefix: git push }
  requires:
    - evidence: approval
      authority: runtime-observed
      subject: key.issue
      max_age: 1h
      where: { approved: true }
  otherwise: deny
`;

const compile = (text: string) =>
  compilePolicies([{ name: "rules.yaml", text }]);
const issues = (text: string) => {
  const result = compile(text);
  return result.ok ? [] : result.issues.map((issue) => issue.message);
};
const documentOf = (text: string) => {
  const result = compile(text);
  if (!result.ok)
    throw new Error(result.issues.map((i) => i.message).join("\n"));
  return result.document;
};
const needOf = (document: object): EvidenceNeed =>
  (document as { gates: { evidence: EvidenceNeed[] }[] }).gates[0]!
    .evidence[0]!;

const NOW = new Date("2026-12-11T12:00:00Z");
const ago = (minutes: number) =>
  new Date(NOW.getTime() - minutes * 60_000).toISOString();

function event(
  need: EvidenceNeed,
  {
    value = "ENG-1",
    at = ago(5),
    approved = true,
    producer = "cli:evidence-run",
  } = {},
): EvidenceEvent {
  return {
    type: "evidence.recorded",
    event: crypto.randomUUID(),
    evidence: need.evidence,
    contract: need.contract,
    projection: "sha256:" + "0".repeat(64),
    producer: { class: "runtime-observed", id: producer },
    subject: { kind: "key", key: "issue", value },
    observed: { exit_code: 0, started_at: at, finished_at: at },
    validation: { state: "valid", issues: [] },
    value: { approved },
  };
}

const push = {
  agentId: "main",
  installationId: "local",
  toolKey: "shell",
  operationKey: "command.run",
  resourceKind: "command",
  resourceId: "git push",
  params: {},
};

function decide(events: EvidenceEvent[], keys: Record<string, string>) {
  return simulate({
    document: documentOf(RULES),
    descriptor: push,
    now: NOW,
    run: toRunContext([], undefined, { keys }),
    // A requirement about a key never reads the work's revision.
    subject: Object.assign(
      () => {
        throw new Error("read the revision");
      },
      { problem: () => null },
    ),
    evidence: { local: () => events, remote: () => null },
  });
}

test("a gate on evidence about a key asks whether the key still holds", () => {
  const decided = (problem: string | null, resourceId = "git push") => {
    const asked: unknown[] = [];
    const { outcome, explanation } = simulate({
      document: documentOf(RULES),
      descriptor: { ...push, resourceId },
      now: NOW,
      run: toRunContext([], undefined, { keys: { issue: "ENG-1" } }),
      evidence: {
        local: () => [event(needOf(documentOf(RULES)))],
        remote: () => null,
      },
      keyProblem: (name, covered) => {
        asked.push([name, covered]);
        return problem;
      },
    });
    return { outcome, explanation, asked };
  };
  expect(decided(null)).toMatchObject({
    outcome: "allow",
    asked: [["issue", null]],
  });
  const held = decided("the branch gives ENG-2");
  expect(held.outcome).toBe("deny");
  expect(held.explanation).toContain("the branch gives ENG-2");
  // A call the gate doesn't cover asks nothing of the branch.
  expect(decided("the branch gives ENG-2", "ls").asked).toEqual([]);
});

describe("compiling evidence about a key", () => {
  test("carries the key subject, max_age and count into the gate", () => {
    const document = documentOf(
      RULES.replace("max_age: 1h", "max_age: 1h\n      count: 2"),
    );
    expect(needOf(document)).toMatchObject({
      evidence: "approval",
      subject: "key.issue",
      max_age: "1h",
      count: 2,
    });
    expect(localOnly(needOf(document))).toBe(true);
  });

  test("needs engine level 10 for a keyed evidence and for age or count", () => {
    const low = RULES.replace(
      "required_engine_version: 10",
      "required_engine_version: 9",
    );
    expect(issues(low)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Evidence about a key needs"),
        expect.stringContaining("Evidence by key, age or count needs"),
      ]),
    );
    const revision = `- required_engine_version: 9
- contracts:
    shapes: { run: { properties: { exit_code: { type: integer } } } }
    evidence:
      tests: { shape: run, producers: [{ class: runtime-observed }], subject: revision }
- gate: Tested
  command: { prefix: git push }
  requires:
    - { evidence: tests, authority: runtime-observed, subject: revision, count: 2 }
`;
    expect(issues(revision)).toEqual([
      expect.stringContaining("Evidence by key, age or count needs"),
    ]);
    expect(issues(revision.replace("version: 9", "version: 10"))).toEqual([]);
  });

  test("refuses a mismatched subject, an undeclared key and Cloud's authority", () => {
    expect(
      issues(
        RULES.replace(
          "      subject: key.issue\n      max_age",
          "      subject: revision\n      max_age",
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "approval is about key.issue; declare subject: revision on it, or require subject: key.issue",
        ),
      ]),
    );
    expect(issues(RULES.replaceAll("key.issue", "key.team"))).toEqual(
      expect.arrayContaining([expect.stringContaining("No key named team")]),
    );
    const verified = RULES.replace(
      "producers: [{ class: runtime-observed }]",
      "producers: [{ class: externally-verified, verifier: ci }]",
    ).replace("authority: runtime-observed", "authority: externally-verified");
    expect(issues(verified)).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "Evidence read by key, age or count is read from this machine's events",
        ),
      ]),
    );
  });

  test("never asks Cloud about evidence read by key, age or count", () => {
    expect(evidencePins(documentOf(RULES))).toBeUndefined();
  });

  test("refuses evidence about a key with no pinned producer", () => {
    expect(
      issues(
        RULES.replace(
          "- sources:\n    evidence: { approval: cli:evidence-run }\n",
          "",
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "Evidence about a key counts only from one pinned producer: declare a check named approval",
        ),
      ]),
    );
    expect(issues(RULES.replace("max_age: 1h", "max_age: 0m"))).not.toEqual([]);
  });

  test("a compiled document can't read externally verified evidence by key, age or count", () => {
    const need = needOf(documentOf(RULES));
    expect(
      evidenceNeed.safeParse({ ...need, authority: "externally-verified" })
        .success,
    ).toBe(false);
    expect(
      evidenceNeed.safeParse({
        ...need,
        subject: "revision",
        max_age: undefined,
        authority: "externally-verified",
      }).success,
    ).toBe(true);
  });

  test("refuses max_age and count on a receipt requirement", () => {
    const receipt = `- required_engine_version: 10
- gate: Reviewed
  command: { prefix: git push }
  requires:
    - { agent: reviewer, max_age: 1h }
`;
    expect(issues(receipt).join("\n")).toContain("max_age or count");
  });
});

describe("deciding on evidence about a key", () => {
  const need = needOf(documentOf(RULES));

  test("an approval for this run's issue, newer than max_age, opens the gate", () => {
    expect(decide([event(need)], { issue: "ENG-1" }).outcome).toBe("allow");
  });

  test("another issue's, a stale or a future-dated one doesn't; the deny names the producer", () => {
    for (const [events, words] of [
      [
        [event(need, { value: "ENG-2" })],
        "no approval for issue ENG-1 newer than 1h",
      ],
      [
        [event(need, { at: ago(61) })],
        "no approval for issue ENG-1 newer than 1h",
      ],
      [
        [
          event(need, {
            at: new Date(NOW.getTime() + 3_600_000).toISOString(),
          }),
        ],
        "no approval for issue ENG-1 newer than 1h",
      ],
      [[event(need, { approved: false })], "doesn't meet the where conditions"],
    ] as const) {
      const result = decide([...events], { issue: "ENG-1" });
      expect(result.outcome).toBe("deny");
      expect(result.explanation).toContain(words);
      expect(result.explanation).toContain(
        "run nodrail evidence run approval -- <its command>",
      );
    }
  });

  test("a run with no issue is refused, saying so", () => {
    const result = decide([event(need)], {});
    expect(result.outcome).toBe("deny");
    expect(result.explanation).toContain(
      "this run has no issue, so approval can't be read for one",
    );
  });

  test("the latest decides: a later refusal closes what an earlier approval opened", () => {
    const result = decide(
      [event(need, { at: ago(20) }), event(need, { approved: false })],
      { issue: "ENG-1" },
    );
    expect(result.outcome).toBe("deny");
  });
});

describe("count: this many passing results", () => {
  const need = { ...needOf(documentOf(RULES)), count: 2 };
  const reading = (events: EvidenceEvent[]) => ({
    subject: null,
    keys: { issue: "ENG-1" },
    now: NOW,
    evidence: { local: () => events, remote: () => null },
  });
  const where = { gate: "approved", index: 0 };

  test("each counted result passes on its own", () => {
    expect(
      evidenceShortfall(need, where, reading([event(need), event(need)])),
    ).toBeNull();
    expect(
      evidenceShortfall(
        need,
        where,
        reading([event(need, { approved: false, at: ago(9) }), event(need)]),
      ),
    ).toBe(
      "1 passing approval in a row for issue ENG-1 in the last 1h; this gate needs 2; run nodrail evidence run approval -- <its command>",
    );
  });

  test("count counts runs in a row: a failure resets it", () => {
    const at = (minutes: number, approved = true) =>
      event(need, { at: ago(minutes), approved });
    // pass, pass, fail, pass: one in a row.
    expect(
      evidenceShortfall(
        need,
        where,
        reading([at(30), at(20), at(10, false), at(5)]),
      ),
    ).toContain("1 passing approval in a row");
    expect(
      evidenceShortfall(
        need,
        where,
        reading([at(30), at(20, false), at(10), at(5)]),
      ),
    ).toBeNull();
  });

  test("the producer pin applies to each counted event", () => {
    const pinned = {
      producers: [
        {
          class: "runtime-observed" as const,
          id: "cli:evidence-run",
          verifier: null,
        },
      ],
    };
    const other = event(need, { producer: "runtime:check", at: ago(9) });
    expect(
      evidenceShortfall(need, where, {
        ...reading([other, event(need)]),
        contract: pinned,
      }),
    ).toContain("1 passing approval in a row");
  });

  test("a clock ahead by 4 minutes is read as now; by 6, never", () => {
    const ahead = (minutes: number) =>
      event(need, {
        at: new Date(NOW.getTime() + minutes * 60_000).toISOString(),
      });
    const once = { ...need, count: undefined };
    expect(evidenceShortfall(once, where, reading([ahead(4)]))).toBeNull();
    expect(evidenceShortfall(once, where, reading([ahead(6)]))).toContain(
      "no approval for issue ENG-1 newer than 1h",
    );
  });

  test("Cloud's met answer never meets a need read by key, age or count", () => {
    const met = {
      ...reading([]),
      evidence: {
        local: () => [],
        remote: () =>
          ({
            met: true,
            event_id: null,
            verifier: null,
            received_at: null,
          }) as never,
      },
    };
    expect(evidenceShortfall(need, where, met)).toContain(
      "no approval for issue ENG-1",
    );
  });

  test("the hook never asks Cloud about a need read by key, age or count", () => {
    const revision: EvidenceNeed = {
      ...need,
      subject: "revision",
      count: undefined,
      max_age: undefined,
    };
    expect(
      remoteAsks([
        {
          id: "approved",
          applies: true,
          evidence: [
            { index: 0, need },
            { index: 1, need: revision },
          ],
        },
      ]),
    ).toEqual([{ gate: "approved", index: 1 }]);
  });

  test("a check-pinned evidence names the check runner, never evidence run", () => {
    const pinned = {
      producers: [
        {
          class: "runtime-observed" as const,
          id: "runtime:check",
          verifier: null,
        },
      ],
    };
    const reason = evidenceShortfall(need, where, {
      ...reading([]),
      contract: pinned,
    });
    expect(reason).toBe(
      "no approval for issue ENG-1 newer than 1h; run check approval: call the MCP tool nodrail_run_check with name approval (a person enables it with nodrail mcp --allow-checks)",
    );
    expect(reason).not.toContain("evidence run");
  });

  test("a revision requirement with a count counts results about this revision", () => {
    const tests: EvidenceNeed = {
      evidence: "tests",
      contract: need.contract,
      where: [],
      authority: "runtime-observed",
      subject: "revision",
      count: 2,
    };
    const digest = "sha256:" + "d".repeat(64);
    const about = (d: string): EvidenceEvent => ({
      ...event(need),
      evidence: "tests",
      subject: { kind: "revision", digest: d },
      value: {},
    });
    const read = (events: EvidenceEvent[]) =>
      evidenceShortfall(tests, where, {
        subject: digest,
        now: NOW,
        evidence: { local: () => events, remote: () => null },
      });
    expect(read([about(digest), about(digest)])).toBeNull();
    // A result about an earlier revision doesn't count: the work changed since.
    expect(read([about("sha256:" + "e".repeat(64)), about(digest)])).toContain(
      "1 passing tests in a row for this revision; this gate needs 2",
    );
  });
});

describe("an older reader of the evidence ledger", () => {
  test("@nodrail/sdk 0.16.1 skips a line about a key and keeps reading the rest", () => {
    const need = needOf(documentOf(RULES));
    const ledger = mkdtempSync(join(tmpdir(), "nodrail-keyed-"));
    const keyed = event(need);
    const revision = {
      ...event(need),
      subject: {
        kind: "revision" as const,
        digest: "sha256:" + "d".repeat(64),
      },
    };
    recordEvidence(ledger, keyed);
    recordEvidence(ledger, revision);
    // This reader reads both; the released one only the line it knows.
    expect(readEvidence(ledger, "approval")).toHaveLength(2);
    expect(
      releasedReadEvidence(ledger, "approval").map((e) => e.event),
    ).toEqual([revision.event]);
  });
});
