// The address of a remote MCP server, and what a host that connects to one
// itself may be given. The address is reviewed by eye, so what is accepted
// is only what reads as what it is, and what is kept is what was checked.
import { z } from "zod";
import type { SecretRef } from "./connections.ts";
import { redact } from "./redact.ts";

const asUrl = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

/** A host with a label in `xn--` form; one ending in a digit may be an IP. */
const XN_HOST = /^(?:[a-z0-9-]+\.)*[a-z][a-z0-9-]*$/;
/** One that names nothing: it ends in `-`, as `xn--` alone does. */
const XN_EMPTY = /(?:^|\.)xn--(?:[a-z0-9-]*-)?(?:\.|$)/;
const STAND_IN = "stand-in.invalid";

/**
 * The URL, and the address it stands for, the same on every Node. Which
 * `xn--` names exist depends on the Unicode tables each Node carries (22
 * refuses `xn--a-ecp`, 24 takes it), and a lock made on one machine has to
 * read the same on another. So such a host is checked by its letters alone,
 * and the rest is parsed beside a plain name. A `%` in a host, or an `@`
 * before the path, could hide one, so each is refused.
 */
function parsedUrl(value: string) {
  const [, scheme, host, rest] =
    /^([a-z]+:\/\/)([^/?#:]*)(.*)$/s.exec(value) ?? [];
  if (host === undefined || host.includes("%")) return null;
  if (/^[^/?#]*@/.test(value.slice(scheme!.length))) return null;
  const name = host.toLowerCase();
  const named = /(?:^|\.)xn--/.test(name);
  if (named && (!XN_HOST.test(name) || XN_EMPTY.test(name))) return null;
  const url = asUrl(named ? scheme + STAND_IN + rest : value);
  if (url === null) return null;
  // Node 24 encodes a path's `^`, and 22 leaves it.
  const href = url.href.replace(/^[^?]*/, (path) =>
    path.replaceAll("^", "%5E"),
  );
  return { url, href: named ? href.replace(STAND_IN, name) : href };
}

/** This machine's own names, where a host may use plain http. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export const isHttps = (value: string) =>
  parsedUrl(value)?.url.protocol === "https:";
const isLoopback = (value: string) => {
  const url = parsedUrl(value)?.url;
  return url?.protocol === "http:" && LOOPBACK.has(url.hostname);
};

export const URL_RULE =
  "An https:// URL, with no user, password or # in it; put a secret in headers";
const PLAIN_RULE =
  "Write the URL in full, https:// first, in printable ASCII with no space or \\: a host in other letters in its xn-- form, anything else percent-encoded";

/**
 * Printable ASCII, the scheme and its two slashes written out, and no `\`,
 * which a URL parser reads as `/`: nothing a terminal would act on or a
 * reviewer would read as another address.
 */
const PLAIN = /^[a-z]+:\/\/(?![/\\])[\x21-\x5b\x5d-\x7e]+$/;

function addressProblem(value: string) {
  if (!PLAIN.test(value)) {
    const host = asUrl(value)?.hostname ?? "";
    return /(?:^|\.)xn--/.test(host)
      ? `${PLAIN_RULE}. This host is ${host}`
      : PLAIN_RULE;
  }
  const url = parsedUrl(value)?.url;
  return url !== undefined &&
    (isHttps(value) || isLoopback(value)) &&
    url.username === "" &&
    url.password === "" &&
    !value.includes("#")
    ? null
    : URL_RULE;
}

/**
 * The address as a URL parser reads it, which is the one checked and the
 * one called: `https://Example.com:443/a/../b` is `https://example.com/b`.
 * Only a bare host keeps its missing last slash, which changes nothing.
 * Text that is no address comes back as it is.
 */
export function remoteAddress(value: string) {
  const href = parsedUrl(value)?.href;
  return addressProblem(value) !== null ||
    href === undefined ||
    href === `${value}/`
    ? value
    : href;
}

/**
 * A remote server's address, with no user or password in it (a secret goes
 * in `headers`, by reference) and no `#` part. https only, or plain http on
 * this machine when the host connects (the connection checks that).
 */
export const remoteUrl = z
  .string()
  .max(2000)
  .superRefine((value, context) => {
    const problem = addressProblem(value);
    if (problem !== null)
      context.addIssue({ code: "custom", message: problem });
  })
  .transform(remoteAddress);

/**
 * A header or query parameter whose name says its value is a secret. Wider
 * than what `redact` looks for in any text: here a person names one field,
 * and can give it by `fromEnv` instead. `author` is no `auth`.
 */
const SECRET_NAME =
  /token|secret|passw(?:or)?d|passphrase|pwd|credential|auth(?!or(?!i[sz]))|session|cookie|bearer|jwt|signature|(?:api|access|private)[_-]?key|[_-]keys?$|^(?:keys?|sig|code|pass)$/i;

/** Whether a value sent under this name is a secret, by either's look. */
const looksSecret = (name: string, value: string, text: string) =>
  (value !== "" && SECRET_NAME.test(name)) || redact(text) !== text;

/** Whether part of the URL is one: its query as the server decodes it. */
const secretInUrl = (url: string) =>
  redact(url) !== url ||
  [...(parsedUrl(url)?.url.searchParams ?? [])].some(([name, value]) =>
    looksSecret(name, value, `${name}=${value}`),
  );

/**
 * Why the host can't be given this connection to run, or null. Its own file
 * then holds the URL and the headers as they are written here, so neither
 * may hold a secret, nor a `${NAME}` the host would replace with a value
 * nobody reviewed. No message repeats a value.
 */
export function hostRunProblem(spec: {
  url?: string | undefined;
  headers: Record<string, string | SecretRef>;
  bearer?: SecretRef | undefined;
}): string | null {
  if (spec.url === undefined)
    return "sign_in is only for a remote server (url)";
  if (
    spec.bearer !== undefined ||
    Object.keys(spec.headers).some((name) => /^authorization$/i.test(name))
  )
    return "With sign_in: host, the host signs in: take out bearer and any Authorization header";
  // A path's `{` is percent-encoded by now.
  if (/\$(?:\{|%7b)/i.test(spec.url))
    return "With sign_in: host, the host would expand ${…} in the URL: write the address whole";
  if (secretInUrl(spec.url))
    return "Part of the URL looks like a secret, and the host's file would hold it: send it as a header, by fromEnv";
  for (const [name, value] of Object.entries(spec.headers)) {
    const problem = headerProblem(name, value);
    if (problem !== null) return `Header ${name}: ${problem}`;
  }
  return null;
}

function headerProblem(name: string, value: string | SecretRef) {
  if (typeof value !== "string")
    return "fromEnv" in value
      ? null
      : "the host reads a secret only from a variable: use fromEnv";
  if (/[\r\n]/.test(value)) return "a value is one line";
  if (value.includes("${"))
    return "the host would expand ${…} in it: use fromEnv";
  return looksSecret(name, value, `${name}: ${value}`)
    ? "its value looks like a secret, and the host's file would hold it: use fromEnv"
    : null;
}
