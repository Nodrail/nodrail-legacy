// `.nodrail/connect.json` as the hook reads it: the workspace's id is there
// to name in a deny, so a missing or odd one never stops the hook.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { readHookConnection } from "../src/hook-connection.ts";
import { writeHookConnection } from "./support/hook-connection.ts";

const folders: string[] = [];
afterEach(() =>
  folders.splice(0).forEach((path) => rmSync(path, { recursive: true })),
);

/** The connection read back with `workspace_id` as given. */
function read(id: unknown) {
  const root = mkdtempSync(join(tmpdir(), "nodrail-connection-"));
  folders.push(root);
  const file = writeHookConnection(root, "- rule: x\n", "on");
  const settings = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...settings, workspace_id: id }));
  return readHookConnection(file);
}

describe("the workspace's id in the connection", () => {
  const id = "11111111-1111-4111-8111-111111111111";

  test("is read when apply wrote it", () => {
    expect(read(id)).toMatchObject({ decide: "cloud", workspace_id: id });
  });

  test.each([undefined, "", 7, "acme; rm -rf", null])(
    "%j is left out, and the connection still reads",
    (odd) => {
      const settings = read(odd);
      expect(settings).toMatchObject({ decide: "cloud", workspace: "example" });
      expect(
        (settings as { workspace_id?: string }).workspace_id,
      ).toBeUndefined();
    },
  );
});
