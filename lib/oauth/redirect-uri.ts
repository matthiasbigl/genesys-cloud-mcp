const LOOPBACK_PREFIX = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):$/;
const LOOPBACK_REST = /^([0-9]{1,5})(\/[^#]*)?$/;
const FORBIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Z}\\<>"'`{}|^#]/u;

function matchesPrefix(uri: string, url: URL, prefix: string): boolean {
  if (!uri.startsWith(prefix)) return false;
  const rest = uri.slice(prefix.length);

  const loopback = LOOPBACK_PREFIX.exec(prefix);
  if (loopback) {
    const m = LOOPBACK_REST.exec(rest);
    if (!m) return false;
    const port = Number(m[1]);
    return url.protocol === "http:" && url.hostname === loopback[1] && port >= 1 && port <= 65535 && url.port === String(port);
  }

  let base: URL;
  try {
    base = new URL(prefix);
  } catch {
    return false;
  }
  if (!base.host || url.protocol !== base.protocol || url.host !== base.host) return false;
  return prefix.endsWith("/") || rest === "" || rest.startsWith("/") || rest.startsWith("?");
}

/**
 * A redirect URI is accepted only when it is in canonical form (what the URL
 * parser would print, so no dot segments or encodings that normalise away), has
 * no userinfo or fragment, and starts with one of the configured prefixes on the
 * same scheme and host. A loopback prefix such as "http://localhost:" must be
 * followed by a port and an optional path.
 */
export function isAllowedRedirectUri(uri: unknown, allowed: readonly string[]): uri is string {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > 512) return false;
  if (FORBIDDEN_CHARS.test(uri)) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  const canonical = url.href === uri || (url.pathname === "/" && !url.search && url.href === `${uri}/`);
  if (!canonical) return false;
  if (url.protocol === "javascript:" || url.protocol === "data:" || url.protocol === "file:" || url.protocol === "vbscript:") return false;
  if (isPortlessLoopback(url)) {
    // A native app registers its loopback address without a port and picks one at sign-in (RFC 8252, 7.3).
    const probe = `http://${url.host}:1${uri.slice(`http://${url.host}`.length)}`;
    return allowed.some((prefix) => matchesPrefix(probe, new URL(probe), prefix));
  }
  return allowed.some((prefix) => matchesPrefix(uri, url, prefix));
}

function isPortlessLoopback(url: URL): boolean {
  return url.protocol === "http:" && url.port === "" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
}

/**
 * Whether a requested redirect URI is one the client registered: the same
 * string, or, for a loopback address registered without a port, that address
 * on any port (RFC 8252, 7.3).
 */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let url: URL;
  try {
    url = new URL(requested);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" || url.port === "") return false;
  url.port = "";
  if (!isPortlessLoopback(url)) return false;
  if (registered.includes(url.href)) return true;
  return url.pathname === "/" && !url.search && registered.includes(url.href.slice(0, -1));
}

/** The CSP form-action source that lets a form submission redirect to this URI. */
export function formActionSource(uri: string): string {
  const url = new URL(uri);
  if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
  return url.protocol;
}

/** What the consent page shows as the destination of the sign-in. */
export function describeRedirect(uri: string): string {
  const url = new URL(uri);
  if (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")) {
    return `${url.host} (an app on this computer)`;
  }
  if (url.protocol === "http:" || url.protocol === "https:") return url.host;
  return `${url.protocol}//${url.host} (a desktop app)`;
}

export function withParams(uri: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) url.searchParams.set(k, v);
  return url.href;
}
