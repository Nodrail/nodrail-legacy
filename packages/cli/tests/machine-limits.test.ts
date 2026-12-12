// Run limits across this machine (engine level 12) in the CLI: `leases
// --machine` reads and releases this machine's leases for the repository,
// and a connected project can't use such a limit yet.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { machineLeaseDirectory } from "@nodrail/sdk/ledger";
import { admitLeases } from "../../sdk/src/lease-store.ts";
import { accountablePlan } from "../src/setup/accountable.ts";
import { projectFolder } from "./support/project-folder.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const remove of cleanup.splice(0)) remove();
});

const MACHINE = `- required_engine_version: 12
- run_limit: Two sessions on this machine
  id: two-here
  max_active_runs: 2
  count: sessions
  across: machine
`;

describe("a run limit across this machine", () => {
  test("nodrail leases --machine lists and releases this machine's leases for the repository", async () => {
    // The machine's leases are kept under HOME: a home of the test's own.
    const home = mkdtempSync(join(tmpdir(), "nodrail-machine-home-"));
    const p = projectFolder({}, { HOME: home });
    cleanup.push(() => {
      rmSync(p.cwd, { recursive: true, force: true });
      rmSync(p.home, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });
    execFileSync("git", ["init", "--quiet"], { cwd: p.cwd });
    const directory = machineLeaseDirectory(p.cwd, { HOME: home })!;
    admitLeases(directory, {
      session: "one",
      run: "acme/app/one",
      now: new Date(),
      claims: [
        { limit: { id: "two-here", max: 2, count: "sessions" }, value: "" },
      ],
      counted: [],
    });
    const listed = await p.run("leases", "list", "--machine", "--json");
    expect(listed.code, listed.err).toBe(0);
    expect(JSON.parse(listed.out).leases).toMatchObject([
      { holds: "session", limit: "two-here" },
    ]);
    // This clone's own store holds none of them.
    expect((await p.run("leases", "list")).out).toContain(
      "No run limit leases are held in this clone.",
    );
    const released = await p.run(
      "leases",
      "release",
      "one",
      "--confirm-ended",
      "--machine",
      "--json",
    );
    expect(JSON.parse(released.out)).toEqual({ released: 1 });
    expect((await p.run("leases", "list", "--machine")).out).toContain(
      "No run limit leases are held on this machine for this repository.",
    );
  });

  test("plan takes it locally, and in a project connected with decide: cloud", () => {
    const problems = (connected?: "cloud" | "local") =>
      accountablePlan({
        effective: MACHINE,
        guard: { active: true, detail: "" },
        cloud: false,
        connected,
      }).problems;
    expect(problems()).toEqual([]);
    expect(problems("cloud")).toEqual([]);
  });
});
