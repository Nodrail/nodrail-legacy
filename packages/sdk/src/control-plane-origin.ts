const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
/** A name, an IPv4 or a bracketed IPv6 address; container names have a `_`. */
const PLAIN_HOST = /^(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])$/;

/** Canonical origin for sending control-plane credentials and binding local state. */
export function canonicalOrigin(value: string): string {
  let url: URL;
  try {
    if (!/^https?:\/\//i.test(value)) throw new Error();
    url = new URL(value);
  } catch {
    throw new Error(`"${value}" is not a URL.`);
  }
  if (!PLAIN_HOST.test(url.hostname))
    throw new Error(
      "The control plane's address must be a plain host name: letters, numbers, dots, hyphens and underscores.",
    );
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      `Use a Nodrail origin without a path or sign-in details (${url.origin}).`,
    );
  if (url.protocol === "http:" && !loopback.has(url.hostname))
    throw new Error(
      `Nodrail must be reached over https (${url.origin}); only localhost may use http.`,
    );
  return url.origin;
}
