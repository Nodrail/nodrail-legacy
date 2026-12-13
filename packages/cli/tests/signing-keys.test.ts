// The workspace's signing keys in a connected project: apply pins what the
// control plane signs with, plan shows it, and a key that changed is said
// plainly, so nobody pins another's without seeing it.
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readHookConnection } from "@nodrail/sdk/command-line";
import { signingKeyId } from "@nodrail/sdk";
import type { ProjectApply } from "../src/api.ts";
import type { SigningKeys } from "../src/api-types.ts";
import { locked, RESOURCES } from "./support/setup-project.ts";

const ORIGIN = "http://localhost:3100";
const ID = "6f1c2a8e-5b7d-4e0f-9a6c-1d2e3f405162";
const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const FILE = ".nodrail/connect.json";

const publicKey = () =>
  generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!;
const key = (
  public_key: string,
  state: "signing" | "next" = "signing",
): SigningKeys["keys"][number] => ({
  id: crypto.randomUUID(),
  fingerprint: signingKeyId(public_key),
  public_key,
  state,
});

const ALLOWED = `- run_limit: Two runs
  id: two-runs
  max_active_runs: 2
  across: environment
  unreachable: allow
`;

/** A gate on a verifier's evidence, whose deny names the workspace's id. */
const VERIFIED = `- contracts:
    shapes:
      result: { properties: { status: { values: [passed, failed] } } }
    evidence:
      tests:
        shape: result
        producers: [{ class: externally-verified, verifier: ci }]
        subject: revision
- gate: Tested
  id: tested
  command: { prefix: git push }
  requires:
    - { evidence: tests, authority: externally-verified, subject: revision }
  otherwise: deny
`;

/** A project connected to a control plane that answers `signing`. */
async function connected(limits = ALLOWED) {
  const state = {
    signing: null as SigningKeys | 404 | 500 | null,
    managed: null as ProjectApply["intended"] | null,
    credential: "",
  };
  const answers: Record<string, (body: ProjectApply) => unknown> = {
    "/me": () => ({
      workspace: { id: WORKSPACE, slug: "acme", name: "Acme" },
      person: { name: "Test" },
      token: { name: "t", prefix: "t", scopes: ["read"], expires_at: null },
      environments: [{ slug: "development", default: true }],
      can: { rules_write: true },
      effective_scopes: ["read", "rules:write"],
    }),
    "/rules/live": () => ({
      policy_revision: 1,
      managed: state.managed,
      source_digest: state.managed?.policy_revision ?? null,
    }),
    "/rules/preview": () => ({
      issues: [],
      added: [],
      changed: [],
      removed: [],
      catalog_removed: [],
      takeover: null,
      policy_revision: 1,
      file_digest: "preview",
    }),
    "/workspace-revisions": () => ({ revision: state.managed }),
    "/projects/enrollment": (body) => ({
      valid: !!state.credential && body.machine?.credential !== null,
      fresh: true,
      installation_id: "86e4d609-e814-484e-adb5-5e0de4761784",
      current_credential: state.credential.split("_")[1] ?? null,
    }),
    "/projects/apply": (body) => {
      state.managed = body.intended;
      state.credential = `ndr_000000000001_${"X".repeat(43)}`;
      return {
        published: { policy_revision: 1 },
        enrollment: {
          credential: state.credential,
          installation_id: "86e4d609-e814-484e-adb5-5e0de4761784",
        },
      };
    },
    "/runtime/inventory": () => ({ recorded: true }),
  };
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.slice("/api/v1".length);
    if (path === "/signing-keys") {
      const { signing } = state;
      return typeof signing === "number"
        ? Response.json({ error: { code: "NOPE" } }, { status: signing })
        : Response.json(signing);
    }
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    return Response.json(answers[path]!(body));
  };
  const policy = limits
    ? `- required_engine_version: 11\n${RESOURCES["policies/base.yaml"]}${limits}`
    : RESOURCES["policies/base.yaml"]!;
  const p = await locked(
    {
      ...RESOURCES,
      "policies/base.yaml": policy,
      "nodrail.yaml": `${RESOURCES["nodrail.yaml"]}id: ${ID}
connect: { url: "${ORIGIN}", workspace: acme, environment: development, decide: cloud }
`,
    },
    undefined,
    fetcher,
  );
  Object.assign(p.env, { NODRAIL_URL: ORIGIN, NODRAIL_TOKEN: "ndp_person" });
  const pins = () => JSON.parse(p.read(FILE)).signing_keys as unknown;
  const apply = async () => {
    const done = await p.run("apply", "--yes");
    expect(done.code, done.err).toBe(0);
    return done.out;
  };
  const plan = async () => (await p.run("plan")).out;
  return { p, state, pins, apply, plan };
}

const listed = (...keys: SigningKeys["keys"]): SigningKeys => ({
  configured: true,
  keys,
});

describe("the workspace's signing keys in a connected project", () => {
  test("plan shows the key, apply pins it, and the hook reads it", async () => {
    const { p, state, pins, apply, plan } = await connected();
    const a = publicKey();
    state.signing = listed(key(a));
    expect(await plan()).toContain(
      `Apply pins: ${ORIGIN} signs its answers with ${signingKeyId(a)} (signs now)`,
    );
    await apply();
    expect(pins()).toEqual([a]);
    expect(readHookConnection(join(p.cwd, FILE))).toMatchObject({
      signing_keys: [a],
    });
    const after = await plan();
    expect(after).toContain(`Pinned: ${ORIGIN}`);
    expect(after).toContain("Nothing to change");
  });

  test("the pins and the workspace's id are written together", async () => {
    const { p, state, pins, apply, plan } = await connected(ALLOWED + VERIFIED);
    const a = publicKey();
    state.signing = listed(key(a));
    expect(await plan()).toContain("Apply pins:");
    await apply();
    expect(pins()).toEqual([a]);
    expect(JSON.parse(p.read(FILE)).workspace_id).toBe(WORKSPACE);
    expect(await plan()).toContain("0 setup changes on this machine");
  });

  test("a key that takes over next is pinned beside the first, then alone", async () => {
    const { state, pins, apply, plan } = await connected();
    const [a, b] = [publicKey(), publicKey()];
    state.signing = listed(key(a));
    await apply();
    state.signing = listed(key(a), key(b, "next"));
    const next = await plan();
    expect(next).toContain(`${signingKeyId(b)} (signs next)`);
    expect(next).not.toContain("KEY CHANGED");
    await apply();
    expect(pins()).toEqual([a, b]);
    state.signing = listed(key(b));
    expect(await plan()).not.toContain("KEY CHANGED");
    await apply();
    expect(pins()).toEqual([b]);
  });

  test("a signing key never pinned before is said plainly", async () => {
    const { state, apply, plan } = await connected();
    const [a, b] = [publicKey(), publicKey()];
    state.signing = listed(key(a));
    await apply();
    state.signing = listed(key(b));
    const changed = await plan();
    expect(changed).toContain("? KEY CHANGED");
    expect(changed).toContain(`It pins ${signingKeyId(a)}`);
    expect(changed).toContain(signingKeyId(b));
  });

  test.each([
    ["an older server", 404 as const],
    ["one without SIGNING_SECRETS_KEY", { configured: false, keys: [] }],
  ])(
    "%s: nothing is pinned, and a key pinned before stays",
    async (_label, none) => {
      const { state, pins, apply, plan } = await connected();
      state.signing = none;
      expect(await plan()).toContain("signs nothing: it is older");
      await apply();
      expect(pins()).toBeUndefined();
      const a = publicKey();
      state.signing = listed(key(a));
      await apply();
      state.signing = none;
      expect(await plan()).toContain(`The pinned ${signingKeyId(a)} stays`);
      await apply();
      expect(pins()).toEqual([a]);
    },
  );

  test("keys that can't be read stop apply", async () => {
    const { p, state } = await connected();
    state.signing = 500;
    const refused = await p.run("apply", "--yes");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("signing keys couldn't be read");
  });

  test("a pin something else changed on this machine stops apply, and is never taken for the applied one", async () => {
    const { p, state, apply } = await connected();
    const a = publicKey();
    state.signing = listed(key(a));
    await apply();
    const mine = publicKey();
    p.write(FILE, p.read(FILE).replace(a, mine));
    // Whether or not the control plane can say which key is its own.
    for (const signing of [state.signing, 404 as const]) {
      state.signing = signing;
      const refused = await p.run("apply", "--yes");
      expect(refused.code).toBe(1);
      expect(refused.out).toContain(`! ${FILE}`);
    }
    state.signing = listed(key(a));
    expect((await p.run("plan")).out).toContain(
      `It pins ${signingKeyId(mine)}`,
    );
  });

  test("a policy that holds every call in an outage pins nothing, and asks for no key", async () => {
    const { state, pins, apply, plan } = await connected("");
    state.signing = 500;
    expect(await plan()).not.toContain("signing keys");
    await apply();
    expect(pins()).toBeUndefined();
  });
});
