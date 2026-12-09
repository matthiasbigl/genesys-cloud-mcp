import { createHash, randomBytes } from "node:crypto";
import { vi } from "vitest";
import { resetConfigCache } from "@/lib/config";
import { clearMetadataDocumentCache } from "@/lib/oauth/clients";
import { clearReplayStore } from "@/lib/oauth/replay";
import { GET as authorizeGet, POST as authorizePost } from "@/app/oauth/authorize/route";
import { GET as callbackGet } from "@/app/oauth/callback/route";
import { POST as registerPost } from "@/app/oauth/register/route";
import { POST as tokenPost } from "@/app/oauth/token/route";

export const PUBLIC_URL = "https://mcp.example.com";
export const REDIRECT = "http://localhost:43123/callback";
export const ALLOWED_EMAIL = "admin@example.com";

export function setEnv(overrides: Record<string, string | undefined> = {}): void {
  const env: Record<string, string | undefined> = {
    PUBLIC_URL,
    GENESYS_CLIENT_ID: "genesys-client-id",
    GENESYS_CLIENT_SECRET: "genesys-client-secret",
    SEAL_KEY: process.env.TEST_SEAL_KEY ??= randomBytes(32).toString("base64url"),
    ALLOWED_EMAILS: ALLOWED_EMAIL,
    ALLOWED_ORG_IDS: "org-1",
    ALLOWED_REGIONS: undefined,
    DEFAULT_REGION: undefined,
    ALLOWED_REDIRECT_URIS: undefined,
    TRUSTED_ORGS: undefined,
    ...overrides,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetConfigCache();
}

export function resetState(): void {
  clearReplayStore();
  clearMetadataDocumentCache();
}

export type GenesysUser = { id: string; email: string; orgId: string; orgName: string };

/** A fake Genesys Cloud: records calls, issues tokens, answers users/me and organizations/me. */
export class FakeGenesys {
  user: GenesysUser = { id: "user-1", email: ALLOWED_EMAIL, orgId: "org-1", orgName: "Org One" };
  calls: { method: string; url: string; auth: string | null; body: string }[] = [];
  tokenLifetime = 86400;
  validRefresh = new Set<string>();
  revoked: string[] = [];
  refuseRefresh = false;
  private n = 0;
  extra?: (url: URL, init: RequestInit | undefined) => Response | undefined;

  install(): void {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => this.handle(input, init)));
  }

  private issue(): Response {
    this.n += 1;
    const refresh = `grt-${this.n}`;
    this.validRefresh.add(refresh);
    return Response.json({ access_token: `gat-${this.n}`, token_type: "bearer", expires_in: this.tokenLifetime, refresh_token: refresh });
  }

  async handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : "";
    const method = init?.method ?? "GET";
    this.calls.push({ method, url: url.href, auth: headers.get("authorization"), body });
    const custom = this.extra?.(url, init);
    if (custom) return custom;

    if (url.hostname.startsWith("login.") && url.pathname === "/oauth/token") {
      const expected = `Basic ${Buffer.from("genesys-client-id:genesys-client-secret").toString("base64")}`;
      if (headers.get("authorization") !== expected) return Response.json({ error: "invalid_client" }, { status: 401 });
      const form = new URLSearchParams(body);
      if (form.get("grant_type") === "authorization_code") {
        const code = form.get("code") ?? "";
        if (code !== "genesys-code") return Response.json({ error: "invalid_grant", secret: "leak" }, { status: 400 });
        if (form.get("redirect_uri") !== `${PUBLIC_URL}/oauth/callback`) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return this.issue();
      }
      if (form.get("grant_type") === "refresh_token") {
        const rt = form.get("refresh_token") ?? "";
        if (this.refuseRefresh || !this.validRefresh.delete(rt)) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return this.issue();
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    }
    if (url.hostname.startsWith("api.")) {
      const auth = headers.get("authorization") ?? "";
      if (!auth.startsWith("Bearer gat-")) return Response.json({ message: "unauthorized" }, { status: 401 });
      if (url.pathname === "/api/v2/users/me") return Response.json({ id: this.user.id, email: this.user.email, state: "active" });
      if (url.pathname === "/api/v2/organizations/me") return Response.json({ id: this.user.orgId, name: this.user.orgName });
      if (url.pathname === "/api/v2/tokens/me" && method === "DELETE") {
        this.revoked.push(auth.slice("Bearer ".length));
        return new Response(null, { status: 202 });
      }
    }
    return new Response("not found", { status: 404 });
  }
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function form(data: Record<string, string>): string {
  return new URLSearchParams(data).toString();
}

export async function register(body: unknown): Promise<Response> {
  return registerPost(
    new Request(`${PUBLIC_URL}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  );
}

export async function registerClientId(redirectUris = [REDIRECT]): Promise<string> {
  const res = await register({ client_name: "Test App", redirect_uris: redirectUris, token_endpoint_auth_method: "none" });
  if (res.status !== 201) throw new Error(`register failed ${res.status}`);
  return ((await res.json()) as { client_id: string }).client_id;
}

export function authorizeUrl(params: Record<string, string>): string {
  return `${PUBLIC_URL}/oauth/authorize?${new URLSearchParams(params).toString()}`;
}

export async function authorize(params: Record<string, string>): Promise<Response> {
  return authorizeGet(new Request(authorizeUrl(params)));
}

export function cookieFrom(res: Response): string | undefined {
  const raw = res.headers.get("set-cookie");
  const m = raw && /__Host-gcm_csrf=([^;]*)/.exec(raw);
  return m ? m[1] : undefined;
}

export function hiddenState(html: string): string {
  const m = /name="state" value="([^"]+)"/.exec(html);
  if (!m) throw new Error("no state in consent page");
  return m[1]!;
}

export async function consent(state: string, nonce: string | undefined, fields: Record<string, string> = {}, headers: Record<string, string> = {}): Promise<Response> {
  return authorizePost(
    new Request(`${PUBLIC_URL}/oauth/authorize`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "sec-fetch-site": "same-origin",
        ...(nonce !== undefined ? { cookie: `__Host-gcm_csrf=${nonce}` } : {}),
        ...headers,
      },
      body: form({ state, action: "allow", region: "mypurecloud.de", ...fields }),
    }),
  );
}

export async function callback(params: Record<string, string>, nonce: string | undefined): Promise<Response> {
  return callbackGet(
    new Request(`${PUBLIC_URL}/oauth/callback?${new URLSearchParams(params).toString()}`, {
      headers: nonce !== undefined ? { cookie: `__Host-gcm_csrf=${nonce}` } : {},
    }),
  );
}

export async function token(data: Record<string, string>): Promise<Response> {
  return tokenPost(
    new Request(`${PUBLIC_URL}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form(data),
    }),
  );
}

/** Runs register → authorize → consent → callback and returns what the client holds. */
export async function signIn(opts: { clientId?: string; redirectUri?: string } = {}) {
  const clientId = opts.clientId ?? (await registerClientId());
  const redirectUri = opts.redirectUri ?? REDIRECT;
  const { verifier, challenge } = pkcePair();
  const page = await authorize({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "client-state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${PUBLIC_URL}/mcp`,
  });
  if (page.status !== 200) throw new Error(`authorize failed ${page.status}`);
  const html = await page.text();
  const nonce = cookieFrom(page)!;
  const toGenesys = await consent(hiddenState(html), nonce);
  const genesysUrl = new URL(toGenesys.headers.get("location")!);
  const back = await callback({ code: "genesys-code", state: genesysUrl.searchParams.get("state")! }, nonce);
  const location = back.headers.get("location");
  if (back.status !== 302 || !location) throw new Error(`callback failed ${back.status}`);
  const code = new URL(location).searchParams.get("code")!;
  return { clientId, redirectUri, verifier, challenge, code, html, nonce, genesysUrl, back };
}
