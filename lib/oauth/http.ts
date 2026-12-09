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

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/g, (c) => `&#${c.charCodeAt(0)};`);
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

const PAGE_STYLE =
  "body{font-family:system-ui,sans-serif;background:#f6f8fa;color:#10223a;margin:0}" +
  "main{max-width:520px;margin:56px auto;padding:24px;background:#fff;border:1px solid #d8dee4;border-radius:8px}" +
  "h1{font-size:20px;margin-top:0}.big{font-size:18px;font-weight:600;word-break:break-all}" +
  ".muted{color:#57606a;font-size:14px}label{display:block;margin:16px 0 6px;font-weight:600}" +
  "select{width:100%;padding:8px;font-size:15px}.row{display:flex;gap:12px;margin-top:24px}" +
  "button{flex:1;padding:10px;font-size:15px;border-radius:6px;border:1px solid #8c959f;background:#f6f8fa;cursor:pointer}" +
  "button.primary{background:#1f6feb;color:#fff;border-color:#1f6feb}";

export type PageOptions = { status?: number; formAction?: readonly string[]; setCookie?: string };

export function htmlPage(title: string, body: string, options: PageOptions = {}): Response {
  const formAction = ["'self'", ...(options.formAction ?? [])].join(" ");
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    ...NO_STORE,
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  if (options.setCookie) headers.append("Set-Cookie", options.setCookie);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head><body><main>${body}</main></body></html>`;
  return new Response(html, { status: options.status ?? 200, headers });
}

export function errorPage(message: string, status = 400, setCookie?: string): Response {
  return htmlPage("Sign-in error", `<h1>Sign-in could not continue</h1><p>${escapeHtml(message)}</p><p class="muted">Close this window and start the connection again from your app.</p>`, { status, setCookie });
}

export function redirect(location: string, status: 302 | 303 = 302, setCookie?: string): Response {
  const headers = new Headers({ Location: location, ...NO_STORE, "Referrer-Policy": "no-referrer" });
  if (setCookie) headers.append("Set-Cookie", setCookie);
  return new Response(null, { status, headers });
}

export function internalError(): Response {
  return oauthError("server_error", "The server could not process the request.", 500);
}
