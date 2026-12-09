import { config } from "@/lib/config";
import { escapeHtml, renderPage } from "@/lib/ui/page";

export { escapeHtml };
export const NO_STORE: Record<string, string> = { "Cache-Control": "no-store", Pragma: "no-cache" };

export const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, MCP-Protocol-Version",
  "Access-Control-Max-Age": "600",
};

export function corsPreflight(methods: string): Response {
  return new Response(null, { status: 204, headers: { ...CORS, "Access-Control-Allow-Methods": methods } });
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...NO_STORE, ...headers },
  });
}

export function oauthError(error: string, description: string, status = 400, headers: Record<string, string> = {}): Response {
  return json({ error, error_description: description }, status, headers);
}

/** Reads a body of at most maxBytes; null when larger or unreadable. */
async function readCapped(request: Request, maxBytes: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  try {
    const text = await request.text();
    return new TextEncoder().encode(text).length > maxBytes ? null : text;
  } catch {
    return null;
  }
}

function mediaType(request: Request): string {
  return (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
}

export async function readForm(request: Request, maxBytes = 16 * 1024): Promise<URLSearchParams | null> {
  if (mediaType(request) !== "application/x-www-form-urlencoded") return null;
  const text = await readCapped(request, maxBytes);
  return text === null ? null : new URLSearchParams(text);
}

export async function readJson(request: Request, maxBytes = 16 * 1024): Promise<unknown | undefined> {
  if (mediaType(request) !== "application/json") return undefined;
  const text = await readCapped(request, maxBytes);
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * RFC 6749 3.1: a parameter must not appear more than once. Returns null when
 * any of the named parameters is repeated, so callers fail closed.
 */
export function singleParams<K extends string>(params: URLSearchParams, names: readonly K[]): Record<K, string | undefined> | null {
  const out = {} as Record<K, string | undefined>;
  for (const name of names) {
    const all = params.getAll(name);
    if (all.length > 1) return null;
    out[name] = all[0];
  }
  return out;
}


export const CSRF_COOKIE = "__Host-gcm_csrf";

export function csrfCookie(nonce: string, maxAgeSeconds: number): string {
  return `${CSRF_COOKIE}=${nonce}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

export const CLEAR_CSRF_COOKIE = `${CSRF_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  let found: string | undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    if (found !== undefined) return undefined;
    found = part.slice(eq + 1).trim();
  }
  return found;
}

export type PageOptions = { status?: number; formAction?: readonly string[]; setCookie?: string | string[] };

export function htmlPage(title: string, body: string, options: PageOptions = {}): Response {
  return renderPage(title, body, { ...options, host: publicHost() });
}

function publicHost(): string | undefined {
  try {
    return new URL(config().publicUrl).host;
  } catch {
    return undefined;
  }
}

export function errorPage(message: string, status = 400, setCookie?: string | string[]): Response {
  return htmlPage(
    "Sign-in error",
    `<h1>Sign-in could not continue</h1><p class="error">${escapeHtml(message)}</p><p class="muted">Close this window and start the connection again from your app.</p>`,
    { status, setCookie },
  );
}

export function redirect(location: string, status: 302 | 303 = 302, setCookie?: string | string[]): Response {
  const headers = new Headers({ Location: location, ...NO_STORE, "Referrer-Policy": "no-referrer" });
  for (const c of typeof setCookie === "string" ? [setCookie] : (setCookie ?? [])) headers.append("Set-Cookie", c);
  return new Response(null, { status, headers });
}

export function internalError(): Response {
  return oauthError("server_error", "The server could not process the request.", 500);
}
