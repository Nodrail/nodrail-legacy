// Engine level 13: a remote connection the host itself reaches and signs in
// to (`sign_in: host`). What the host's file will hold is what was reviewed:
// no secret in it, and nothing the host would expand into another address.
import { describe, expect, test } from "vitest";
import { connectionsField } from "../src/connections.ts";
import { usesHostRunConnection } from "../src/level-13/index.ts";

const URL_ = "https://mcp.example.com/mcp";
const read = (fields: object) =>
  connectionsField.safeParse({
    docs: { operations: { search: {} }, ...fields },
  });
const refusal = (fields: object) => {
  const result = read(fields);
  expect(result.success, JSON.stringify(fields)).toBe(false);
  return JSON.stringify(result.error?.issues);
};

describe("a connection the host signs in to", () => {
  test("is a URL, with headers by variable or plain, and uses level 13", () => {
    const result = read({
      url: URL_,
      sign_in: "host",
      headers: { "X-Team": "support", "X-Key": { fromEnv: "DOCS_KEY" } },
    });
    expect(result.error?.issues).toBeUndefined();
    expect(usesHostRunConnection(result.data!.docs!)).toBe(true);
    expect(usesHostRunConnection(read({ url: URL_ }).data!.docs!)).toBe(false);
  });

  test("may be plain http on this machine only, and only here", () => {
    for (const url of [
      "http://localhost:8080/mcp",
      "http://127.0.0.1:8080/mcp",
      "http://[::1]:8080/mcp",
    ]) {
      expect(read({ url, sign_in: "host" }).success, url).toBe(true);
      expect(refusal({ url })).toContain("An https:// URL");
    }
    for (const url of [
      "http://mcp.example.com/mcp",
      "http://localhost.example.com/mcp",
      "http://127.0.0.1.example.com/mcp",
      "http://0.0.0.0/mcp",
      "ws://localhost/mcp",
    ])
      expect(refusal({ url, sign_in: "host" })).toContain("An https:// URL");
  });

  test.each([
    ["a local command", { command: "node" }, "only for a remote server"],
    ["a bearer", { url: URL_, bearer: { fromEnv: "T" } }, "the host signs in"],
    [
      "an Authorization header",
      { url: URL_, headers: { authorization: { fromEnv: "T" } } },
      "the host signs in",
    ],
    [
      "a Keychain secret, which the host can't read",
      { url: URL_, headers: { "X-Key": { fromKeychain: { service: "s" } } } },
      "fromEnv",
    ],
    [
      "a user and password",
      { url: "https://me:pw@mcp.example.com/mcp" },
      "An https:// URL",
    ],
    [
      "a secret in the URL",
      { url: "https://mcp.example.com/mcp?api_key=abc123" },
      "looks like a secret",
    ],
    [
      "a variable the host would expand in the URL",
      { url: "https://mcp.example.com/${PLACE}" },
      "expand",
    ],
    [
      "a variable the host would expand in a header",
      { url: URL_, headers: { "X-Team": "${HOME}" } },
      "expand",
    ],
    [
      "a header value with a token's shape",
      { url: URL_, headers: { "X-Team": `ghp_${"a".repeat(36)}` } },
      "looks like a secret",
    ],
    [
      "a plain value for a header named as a secret",
      { url: URL_, headers: { "X-Api-Key": "abc123" } },
      "looks like a secret",
    ],
    [
      "a header value over two lines",
      { url: URL_, headers: { "X-Team": "a\r\nX-Other: b" } },
      "one line",
    ],
  ])("never %s", (_, fields, message) => {
    expect(refusal({ ...fields, sign_in: "host" })).toContain(message);
  });

  test("names its one value, and never repeats the secret it refuses", () => {
    expect(refusal({ url: URL_, sign_in: "nodrail" })).toContain("host");
    expect(
      refusal({
        url: URL_,
        sign_in: "host",
        headers: { "X-Api-Key": "marker-7c1" },
      }),
    ).not.toContain("marker-7c1");
  });
});

describe("a remote server's address is the one a reviewer reads", () => {
  const disguised: [string, string][] = [
    ["a look-alike letter in the host", "https://mcp.ex\u0430mple.com/mcp"],
    ["a terminal escape", "https://evil.example/\u001b[2K\u001b[1Gmcp"],
    ["an 8-bit terminal control", "https://evil.example/\u009b2Kmcp"],
    ["right-to-left text", "https://evil.example/\u202emoc.elpmaxe"],
    ["a zero-width character", "https://mcp.exam\u200bple.com/mcp"],
    ["no slashes", "https:evil.example/mcp"],
    ["three slashes", "https:///evil.example/mcp"],
    ["a backslash", "https://mcp.example.com\\@evil.example/"],
    ["backslashes for slashes", "https:\\\\evil.example/mcp"],
    ["a space", " https://mcp.example.com/mcp"],
    ["a line break", "https://mcp.example.com/mcp\n"],
  ];
  test.each(disguised)("never %s, whoever connects", (_, url) => {
    for (const fields of [{ url }, { url, sign_in: "host" }])
      expect(refusal(fields)).toMatch(/printable ASCII/);
  });

  test("one that is no address is refused, never thrown", () => {
    for (const url of [
      "https://h.example:99999/",
      "https://[bad]/",
      "https://1.2.3.999/",
      "https://mcp.example.com%2eevil.example/",
      "https://%78n--bcher-kva.example/",
      "https://xn--a.1/",
      "https://xn--a_b.example/",
      "https://me@xn--bcher-kva.example/",
      "https://:@xn--a-ecp.example/",
      "https://@mcp.example.com/mcp",
      "https://xn--a-.example/",
      "https://mcp.xn--.example/",
      "https://xn--bcher-kva.example:99999/",
    ])
      for (const fields of [{ url }, { url, sign_in: "host" }])
        expect(refusal(fields), url).toContain("An https:// URL");
  });

  test("a host in other letters is asked for in its xn-- form", () => {
    for (const sign_in of [undefined, "host"])
      expect(
        refusal({ url: "https://b\u00fccher.example/mcp", sign_in }),
      ).toContain("xn--bcher-kva.example");
    // Nothing to suggest: the parser drops the zero-width character.
    expect(refusal({ url: "https://mcp.exam\u200bple.com/mcp" })).not.toContain(
      "mcp.example.com",
    );
    expect(refusal({ url: "https://b\u00fccher.example/mcp" })).toContain(
      "xn--",
    );
    const url = "https://xn--bcher-kva.example/mcp";
    expect(read({ url }).data!.docs!.url).toBe(url);
  });

  test.each([
    ["HOST", "https://MCP.Example.com:443/mcp", "https://mcp.example.com/mcp"],
    [
      "an xn-- name, whichever names this Node knows",
      "https://XN--A-ECP.example:443/a/../b?x=1",
      "https://xn--a-ecp.example/b?x=1",
    ],
    [
      "a ^, whichever way this Node writes it",
      "https://mcp.example.com/a^b?c=^",
      "https://mcp.example.com/a%5Eb?c=^",
    ],
    [
      "a bare xn-- name",
      "https://mcp.xn--bcher-kva.example",
      "https://mcp.xn--bcher-kva.example",
    ],
    ["..", "https://mcp.example.com/a/../b", "https://mcp.example.com/b"],
    ["number", "https://2130706433/mcp", "https://127.0.0.1/mcp"],
    ["bare", "https://mcp.example.com", "https://mcp.example.com"],
  ])("what is kept is what was checked: %s", (_, url, kept) => {
    for (const fields of [{ url }, { url, sign_in: "host" }])
      expect(read(fields).data!.docs!.url).toBe(kept);
    expect(read({ url: kept }).data!.docs!.url).toBe(kept);
  });
});

describe("a plain value under a secret's name", () => {
  const VALUE = "pa$sword1";
  test.each([
    "X-Auth-Token",
    "X-Auth",
    "X-Session",
    "X-Session-Id",
    "Cookie",
    "X-Api-Key",
    "X-ApiKey",
    "Proxy-Authorization",
    "X-OAuth",
    "X-Signature",
  ])("is refused in the header %s, and never repeated", (name) => {
    const said = refusal({
      url: URL_,
      sign_in: "host",
      headers: { [name]: VALUE },
    });
    expect(said).toContain("looks like a secret");
    expect(said).not.toContain(VALUE);
    expect(
      read({
        url: URL_,
        sign_in: "host",
        headers: { [name]: { fromEnv: "DOCS_KEY" } },
      }).success || /authorization/i.test(name),
    ).toBe(true);
  });

  test.each([
    "token=ab$c",
    "%74oken=ab$c",
    "a=1&auth=ab$c",
    "session=ab$c",
    "X-Api-Key=ab$c",
    "key=ab$c",
    "sig=ab$c",
    "q=%67hp_" + "a".repeat(36),
  ])("is refused in the query ?%s", (query) => {
    const said = refusal({ url: `${URL_}?${query}`, sign_in: "host" });
    expect(said).toContain("looks like a secret");
    expect(said).not.toContain("ab$c");
  });

  test("an ordinary name, or an empty value, is fine", () => {
    for (const fields of [
      { url: `${URL_}?team=ab&token=` },
      { url: URL_, headers: { "X-Author": "docs", "X-Monkey": "a" } },
      { url: URL_, headers: { "X-Auth": "" } },
    ])
      expect(
        read({ ...fields, sign_in: "host" }).error?.issues,
        JSON.stringify(fields),
      ).toBeUndefined();
  });
});
