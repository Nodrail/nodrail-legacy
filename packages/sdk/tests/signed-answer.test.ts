// The control plane's signed word on a run: only a pinned key's counts, and
// only for the very call it was made for.
import { describe, expect, test } from "vitest";
import {
  hostRef,
  provenAnswer,
  signAnswer,
  signedRunRef,
  signingKeyId,
  STOP_GRACE_MS,
  type AnswerAbout,
} from "../src/signed-answer.ts";
import { keyPair } from "./support/signing-key.ts";

const ABOUT: AnswerAbout = {
  workspace: "example",
  environment: "dev",
  project: "5f3a2f5e-6f0c-4a52-9b8e-0a2f2f6f1a11",
  host: hostRef("ndr_token"),
  run: signedRunRef("feat/a"),
  session: "a".repeat(32),
  agent: "main",
  policy: "b".repeat(64),
  revision: "c".repeat(64),
};
const at = new Date("2026-12-12T10:00:00.250Z");
const key = keyPair();
const token = signAnswer({ ...ABOUT, answer: "clear", at }, key);

describe("a signed answer", () => {
  test("is read by the key pinned for it, with its times", () => {
    expect(
      provenAnswer(token, [keyPair().publicKey, key.publicKey], ABOUT),
    ).toEqual({
      ...ABOUT,
      answer: "clear",
      iat: at.getTime() / 1000,
      exp: (at.getTime() + STOP_GRACE_MS) / 1000,
    });
  });

  test("is a standard JWS, and holds no credential or run name", () => {
    const [head, body] = token.split(".");
    const read = (part: string) =>
      Buffer.from(part, "base64url").toString("utf8");
    expect(JSON.parse(read(head!))).toEqual({
      alg: "EdDSA",
      typ: "nodrail-access+jwt",
      kid: signingKeyId(key.publicKey),
    });
    expect(read(body!)).not.toMatch(/ndr_|feat\/a/);
  });

  test("by a key nobody pinned says which", () => {
    expect(provenAnswer(token, [keyPair().publicKey], ABOUT)).toEqual({
      unproven: "unpinned",
      key: signingKeyId(key.publicKey),
    });
  });

  test.each(Object.keys(ABOUT))(
    "for another %s is no answer to this call",
    (part) => {
      const other = { ...ABOUT, [part]: part === "project" ? null : "other" };
      const wrong = signAnswer({ ...other, answer: "clear", at }, key);
      expect(provenAnswer(wrong, [key.publicKey], ABOUT)).toEqual({
        unproven: "invalid",
      });
    },
  );

  test("changed in any part, or signed otherwise, is none", () => {
    const [head, body, signature] = token.split(".") as [
      string,
      string,
      string,
    ];
    const encoded = (value: unknown) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const said = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    const kid = signingKeyId(key.publicKey);
    const typ = "nodrail-access+jwt";
    for (const forged of [
      [head, encoded({ ...said, exp: said.exp + 600 }), signature],
      [encoded({ alg: "none", typ, kid }), body, ""],
      [encoded({ alg: "none", typ, kid }), body, signature],
      [encoded({ alg: "HS256", typ, kid }), body, signature],
      [head, body, signature.slice(0, -4)],
      [head, body],
      [head, body, signature, signature],
      ["", "", ""],
      [head, "x".repeat(9_000), signature],
    ])
      expect(provenAnswer(forged.join("."), [key.publicKey], ABOUT)).toEqual({
        unproven: "invalid",
      });
    // Signed by another key, under the pinned one's name.
    const other = signAnswer({ ...ABOUT, answer: "clear", at }, keyPair());
    const [, , wrong] = other.split(".");
    expect(
      provenAnswer([head, body, wrong].join("."), [key.publicKey], ABOUT),
    ).toEqual({ unproven: "invalid" });
  });
});
