// Where a run limit's waits are shown: `runs audit`, `leases list` and their
// JSON say how many calls waited, how it ended, and how long the calls under
// the limit take, so a reader can tell whether 10 s is long enough.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  ledgerDirectory,
  MAX_WAITS,
  record,
  runFile,
} from "@nodrail/sdk/ledger";
import { admitLeases, releaseLeases } from "../../sdk/src/lease-store.ts";
import { projectFolder } from "./support/project-folder.ts";

const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString();

const waited = (
  outcome: "admitted" | "denied" | "unanswered",
  seconds: number,
  wait = 10,
  at = ago(5),
) => ({
  type: "run.waited" as const,
  step: null,
  agent: "main",
  at,
  limits: ["heavy"],
  waited_ms: seconds * 1000,
  wait,
  outcome,
});

function folder() {
  const p = projectFolder({});
  execFileSync("git", ["init", "--quiet"], { cwd: p.cwd });
  const ledger = ledgerDirectory(p.cwd, {});
  const store = join(p.cwd, ".git", "nodrail");
  mkdirSync(store, { recursive: true });
  return {
    ...p,
    store,
    waits: (...events: ReturnType<typeof waited>[]) => {
      for (const event of events) record(ledger, "feat/x", event);
    },
    /** Calls that each took this many seconds. */
    took: (seconds: number[], at = ago(5)) =>
      writeFileSync(
        join(store, "durations.json"),
        JSON.stringify({
          calls: seconds.map((each) => ({
            limit: "heavy",
            ms: each * 1000,
            at,
          })),
        }),
      ),
  };
}

const HEAVY = {
  limit: "heavy",
  waited: 4,
  admitted: 1,
  denied: 3,
  denied_at_longest_wait: 2,
  typical_wait_ms: 7500,
  longest_wait_ms: 10_000,
  calls: { count: 3, typical_ms: 240_000, longest_ms: 300_000 },
};

describe("the waits of a run limit", () => {
  const p = folder();
  p.waits(
    waited("admitted", 3),
    waited("denied", 10),
    waited("denied", 10),
    waited("denied", 5, 5),
    // Outside the week, and inside the month.
    waited("denied", 10, 10, ago(60 * 24 * 10)),
  );
  p.took([60, 240, 300]);

  test("runs audit shows them, and says whether the longest wait was enough", async () => {
    const json = await p.run("runs", "audit", "--json");
    expect(JSON.parse(json.out)).toMatchObject({
      total: 0,
      waits: { total: 4, limits: [HEAVY] },
    });
    const { out } = await p.run("runs", "audit");
    expect(out).toContain("4 calls waited for a run limit's slot");
    expect(out).toMatch(
      /heavy +4 +1 +3 +7\.5 s +10 s +4 min, at most 5 min \(last 3\)/,
    );
    expect(out).toContain(
      "heavy: 3 of 4 waits ended in a denial, 2 after 10 s, the longest a call may wait.",
    );
    // The hook enforces: what audit mode would have denied says nothing.
    expect(out).not.toContain("would have been denied");
    const month = await p.run("runs", "audit", "--since", "30d", "--json");
    expect(JSON.parse(month.out)).toMatchObject({ waits: { total: 5 } });
  });

  test("leases list shows them below the leases", async () => {
    const json = await p.run("leases", "list", "--json");
    expect(JSON.parse(json.out)).toEqual({
      leases: [],
      waits: { since: "7d", total: 4, limits: [HEAVY] },
      notes: [],
    });
    const { out } = await p.run("leases", "list");
    expect(out).toContain("No run limit leases are held in this clone.");
    expect(out).toContain("Waits for a slot in this clone, last 7d");
    expect(out).toContain("3 of 4 waits ended in a denial");
  });
});

test("leases list still lists the leases when the run ledger can't be read", async () => {
  const p = folder();
  // A file where the ledger's folder would be.
  writeFileSync(join(p.store, "runs"), "");
  const { code, out } = await p.run("leases", "list");
  expect(code).toBe(0);
  expect(out).toContain("No run limit leases are held in this clone.");
  expect(out).toContain("The waits for a slot can't be read:");
  const json = await p.run("leases", "list", "--json");
  expect(JSON.parse(json.out)).toMatchObject({
    leases: [],
    waits: { since: "7d", total: 0, limits: [] },
    notes: [expect.stringContaining("The waits for a slot can't be read:")],
  });
});

test("a run that keeps no more waits is noted, as later ones are missing", async () => {
  const p = folder();
  const line = (run: string) =>
    `${JSON.stringify({ run, event: waited("denied", 10) })}\n`;
  const directory = ledgerDirectory(p.cwd, {});
  mkdirSync(directory, { recursive: true });
  const write = (run: string, count: number) =>
    writeFileSync(runFile(directory, run), line(run).repeat(count));
  write("feat/full", MAX_WAITS);
  write("feat/almost", MAX_WAITS - 1);
  const note =
    "Run feat/full has 1000 waits, the most a run keeps: any later ones aren't counted.";
  for (const args of [
    ["runs", "audit"],
    ["leases", "list"],
  ]) {
    expect((await p.run(...args)).out).toContain(note);
    const json = await p.run(...args, "--json");
    expect(JSON.parse(json.out)).toMatchObject({ notes: [note] });
  }
});

test("a wait shorter than the longest is said to be one that can grow", async () => {
  const p = folder();
  p.waits(waited("denied", 2, 2));
  const { out } = await p.run("runs", "audit");
  expect(out).toContain("1 call waited for a run limit's slot");
  expect(out).toContain(
    "heavy: 1 of 1 waits ended in a denial, none after the longest wait: `wait` can go up to 10.",
  );
  expect(out).toContain("not known yet");
});

test("every wait that got in is said so", async () => {
  const p = folder();
  p.waits(waited("admitted", 0.4));
  const { out } = await p.run("leases", "list");
  expect(out).toContain("heavy: every call that waited got a slot.");
  expect(out).toContain("400 ms");
});

test("a wait the control plane stopped answering is said to have got nothing", async () => {
  const p = folder();
  p.waits(waited("admitted", 0.4), waited("unanswered", 2));
  const { out } = await p.run("runs", "audit");
  expect(out).not.toContain("every call that waited got a slot");
  expect(out).toContain(
    "heavy: 1 of 2 waits ended without an answer from the control plane.",
  );
});

test("with no waits, neither says anything of them", async () => {
  const p = folder();
  expect((await p.run("runs", "audit")).out).not.toContain("waited");
  expect((await p.run("leases", "list")).out.trim()).toBe(
    "No run limit leases are held in this clone.",
  );
});

test("a call under a limit that ended shows how long it took", async () => {
  const p = folder();
  const call = { session: "one", call: "t-1" };
  admitLeases(p.store, {
    session: call.session,
    run: "acme/app/one",
    now: new Date(Date.now() - 42_000),
    claims: [
      {
        limit: { id: "heavy", max: 1, count: "calls" },
        value: "",
        call: call.call,
      },
    ],
    counted: [],
  });
  releaseLeases(p.store, call);
  const { out } = await p.run("leases", "list");
  expect(out).toMatch(/heavy +0 +0 +0 +- +- +42 s, at most 42 s \(last 1\)/);
});
