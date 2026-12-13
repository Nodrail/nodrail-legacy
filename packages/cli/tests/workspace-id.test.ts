// The workspace's id `apply` wrote, which a plan made signed out goes on
// with: only for the workspace and the server it was written for.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { CONNECT_FILE } from "../src/setup/connect.ts";
import {
  appliedWorkspaceId,
  workspaceIdFor,
} from "../src/setup/workspace-id.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const connect = {
  url: "https://nodrail.test",
  workspace: "acme",
  environment: "development",
  decide: "cloud",
  enforce: "on",
} as const;

const folders: string[] = [];
afterEach(() =>
  folders.splice(0).forEach((path) => rmSync(path, { recursive: true })),
);

/** A project whose connection file `apply` wrote for acme at nodrail.test. */
function applied(id: unknown = ID) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-workspace-id-"));
  folders.push(root);
  mkdirSync(join(root, ".nodrail"));
  writeFileSync(
    join(root, CONNECT_FILE),
    JSON.stringify({ ...connect, workspace_id: id }),
  );
  return root;
}

test("is kept for the same workspace on the same server", () => {
  expect(appliedWorkspaceId(applied(), connect)).toBe(ID);
});

test.each([
  ["another workspace", { workspace: "beta" }],
  ["another server", { url: "https://other.test" }],
  ["Nodrail Cloud", { url: undefined }],
])("is not kept for %s", (_where, over) => {
  expect(
    appliedWorkspaceId(applied(), { ...connect, ...over }),
  ).toBeUndefined();
});

test("is left out when it isn't an id", () => {
  expect(appliedWorkspaceId(applied("acme"), connect)).toBeUndefined();
});

const rules = (authority: string) => `- required_engine_version: 5
- contracts:
    shapes:
      result: { properties: { status: { values: [passed, failed] } } }
    evidence:
      tests:
        shape: result
        producers:
          - { class: runtime-observed }
          - { class: externally-verified, verifier: ci }
        subject: revision
- gate: Tested
  id: tested
  command: { prefix: git push }
  requires:
    - { evidence: tests, authority: ${authority}, subject: revision }
  otherwise: deny
`;

test("is wanted only where a gate needs a verifier's evidence", () => {
  const here = { root: applied(OTHER), workspaceId: ID };
  const wanted = (authority: string, over = {}) =>
    workspaceIdFor(
      here,
      { connect: { ...connect, ...over } },
      rules(authority),
    );
  expect(wanted("externally-verified")).toBe(ID);
  expect(wanted("runtime-observed")).toBeUndefined();
  expect(wanted("externally-verified", { decide: "local" })).toBeUndefined();
});
