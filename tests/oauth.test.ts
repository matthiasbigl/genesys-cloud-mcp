import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { seal } from "@/lib/seal";
import { readRefreshToken, verifyAccessToken } from "@/lib/oauth/verify";
import { GET as asMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as prMetadata } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as prMetadataMcp } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import {
  ALLOWED_EMAIL,
  FakeGenesys,
  PUBLIC_URL,
  REDIRECT,
  authorize,
  callback,
  consent,
  cookieFrom,
  hiddenState,
  pkcePair,
  register,
  registerClientId,
  resetState,
  setEnv,
  signIn,
  token,
} from "./oauth-helpers";

let genesys: FakeGenesys;

beforeEach(() => {
  setEnv();
  resetState();
  genesys = new FakeGenesys();
  genesys.install();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function exchange(s: Awaited<ReturnType<typeof signIn>>, overrides: Record<string, string> = {}) {
  return token({
    grant_type: "authorization_code",
    code: s.code,
    redirect_uri: s.redirectUri,
    client_id: s.clientId,
    code_verifier: s.verifier,
    ...overrides,
  });
}

type TokenBody = { access_token: string; refresh_token?: string; token_type: string; expires_in: number; error?: string };

describe("metadata", () => {
  it("serves protected resource and authorization server metadata", async () => {
    for (const handler of [prMetadata, prMetadataMcp]) {
      const res = handler();
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res.json()).toMatchObject({ resource: `${PUBLIC_URL}/mcp`, authorization_servers: [PUBLIC_URL] });
    }
    const as = (await asMetadata().json()) as Record<string, unknown>;
    expect(as).toMatchObject({
      issuer: PUBLIC_URL,
      authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
      token_endpoint: `${PUBLIC_URL}/oauth/token`,
      registration_endpoint: `${PUBLIC_URL}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
    });
  });
});

describe("happy path", () => {
  it("registers, consents, signs in at Genesys, issues, refreshes and verifies", async () => {
    const s = await signIn();

    expect(s.html).toContain("Test App");
    expect(s.html).toContain("localhost:43123");
    expect(s.html).toMatch(/<option value="mypurecloud.de" selected>/);
    expect(s.genesysUrl.origin).toBe("https://login.mypurecloud.de");
    expect(s.genesysUrl.searchParams.get("client_id")).toBe("genesys-client-id");
    expect(s.genesysUrl.searchParams.get("redirect_uri")).toBe(`${PUBLIC_URL}/oauth/callback`);
    expect(s.back.headers.get("set-cookie")).toContain("Max-Age=0");
    const backUrl = new URL(s.back.headers.get("location")!);
    expect(backUrl.origin + backUrl.pathname).toBe(REDIRECT);
    expect(backUrl.searchParams.get("state")).toBe("client-state-123");
    expect(backUrl.searchParams.get("iss")).toBe(PUBLIC_URL);

    const tokenCall = genesys.calls.find((c) => c.url === "https://login.mypurecloud.de/oauth/token")!;
    expect(tokenCall.auth).toMatch(/^Basic /);

    const res = await exchange(s);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    const body = (await res.json()) as TokenBody;
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(3600);
    expect(body.refresh_token).toBeTruthy();
    expect(JSON.stringify(body)).not.toContain("gat-1");

    const claims = await verifyAccessToken(body.access_token);
    expect(claims).toMatchObject({ sub: "user-1", email: ALLOWED_EMAIL, orgId: "org-1", orgName: "Org One", region: "mypurecloud.de", gat: "gat-1" });

    const refreshed = await token({ grant_type: "refresh_token", refresh_token: body.refresh_token!, client_id: s.clientId });
    expect(refreshed.status).toBe(200);
    const body2 = (await refreshed.json()) as TokenBody;
    expect((await verifyAccessToken(body2.access_token))?.gat).toBe("gat-2");

    // Refreshing never extends the sign-in: the session start stays where it was.
    const first = await readRefreshToken(config(), body.refresh_token!);
    const second = await readRefreshToken(config(), body2.refresh_token!);
    expect(second?.sat).toBe(first?.sat);

    // Genesys refresh tokens rotate: the old refresh token is spent.
    const again = await token({ grant_type: "refresh_token", refresh_token: body.refresh_token!, client_id: s.clientId });
    expect(again.status).toBe(400);
    expect(((await again.json()) as TokenBody).error).toBe("invalid_grant");
  });

  it("sends the user back with access_denied on Deny", async () => {
    const clientId = await registerClientId();
    const { challenge } = pkcePair();
    const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "xyz", code_challenge: challenge, code_challenge_method: "S256" });
    const res = await consent(hiddenState(await page.text()), cookieFrom(page), { action: "deny" });
    expect(res.status).toBe(303);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("xyz");
  });

  it("puts a strict CSP and the CSRF cookie on the consent page", async () => {
    const clientId = await registerClientId();
    const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    const cookie = page.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^__Host-gcm_csrf=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax/);
  });
});

describe("registration", () => {
  it("rejects redirect URIs that are not allowlisted or malformed", async () => {
    for (const uri of [
      "https://evil.example/callback",
      "https://claude.ai.evil.com/api/mcp/auth_callback",
      "https://claude.ai@evil.com/api/mcp/auth_callback",
      "http://localhost:evil.com/callback",
      "http://localhost:/callback",
      "http://localhost:99999/callback",
      "http://localhost:3000/callback#frag",
      "http://user:pw@localhost:3000/callback",
      "https://claude.ai/api/mcp/auth_callback/../../evil",
      "https://claude.ai/api/mcp/auth_callbackevil",
      "javascript:alert(1)",
      "http://localhost:3000/‮callback",
    ]) {
      const res = await register({ redirect_uris: [uri] });
      expect(res.status, uri).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    }
  });

  it("accepts the default client callbacks and caps the list", async () => {
    const ok = await register({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:5555/cb", "cursor://anysphere.cursor-mcp/oauth/callback"] });
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body).not.toHaveProperty("client_secret");

    const tooMany = await register({ redirect_uris: Array.from({ length: 6 }, (_, i) => `http://localhost:${3000 + i}/cb`) });
    expect(tooMany.status).toBe(400);
  });

  it("cleans and caps the client name", async () => {
    const res = await register({ client_name: "Claude‮\u0000\n<b>x</b>".padEnd(300, "a"), redirect_uris: [REDIRECT] });
    const body = (await res.json()) as { client_name: string };
    expect(body.client_name.startsWith("Claude<b>x</b>")).toBe(true);
    expect(Array.from(body.client_name).length).toBeLessThanOrEqual(80);

    const page = await authorize({ response_type: "code", client_id: ((await (await register({ client_name: "<script>x</script>", redirect_uris: [REDIRECT] })).json()) as { client_id: string }).client_id, redirect_uri: REDIRECT, code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
    const html = await page.text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#60;script&#62;");
  });

  it("rejects unsupported grant types and non-JSON bodies", async () => {
    expect((await register({ redirect_uris: [REDIRECT], grant_types: ["client_credentials"] })).status).toBe(400);
    const { POST } = await import("@/app/oauth/register/route");
    const res = await POST(new Request(`${PUBLIC_URL}/oauth/register`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" }));
    expect(res.status).toBe(400);
  });
});

describe("authorize", () => {
  it("shows an error page, never a redirect, for an unknown client or unregistered redirect_uri", async () => {
    const clientId = await registerClientId();
    const base = { response_type: "code", code_challenge: pkcePair().challenge, code_challenge_method: "S256" };
    for (const params of [
      { ...base, client_id: "garbage", redirect_uri: REDIRECT },
      { ...base, client_id: clientId, redirect_uri: "http://localhost:43124/callback" },
      { ...base, client_id: clientId, redirect_uri: "https://evil.example/cb" },
    ]) {
      const res = await authorize(params);
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("refuses plain PKCE, a missing challenge and a foreign resource", async () => {
    const clientId = await registerClientId();
    const { challenge, verifier } = pkcePair();
    const cases = [
      { code_challenge: verifier, code_challenge_method: "plain" },
      { code_challenge: challenge },
      {},
      { code_challenge: challenge, code_challenge_method: "S256", resource: "https://other.example/mcp" },
    ];
    for (const extra of cases) {
      const res = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, ...extra } as Record<string, string>);
      expect(res.status).toBe(302);
      expect(new URL(res.headers.get("location")!).searchParams.get("error")).toMatch(/invalid_request|invalid_target/);
      expect(cookieFrom(res)).toBeUndefined();
    }
  });

  it("refuses repeated parameters", async () => {
    const clientId = await registerClientId();
    const res = await (await import("@/app/oauth/authorize/route")).GET(
      new Request(`${PUBLIC_URL}/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(REDIRECT)}&redirect_uri=x`),
    );
    expect(res.status).toBe(400);
  });

  it("refuses a consent without the matching cookie, cross-site, or with an unknown region", async () => {
    const clientId = await registerClientId();
    const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
    const state = hiddenState(await page.text());
    const nonce = cookieFrom(page)!;

    expect((await consent(state, undefined)).status).toBe(400);
    expect((await consent(state, "x".repeat(43))).status).toBe(400);
    expect((await consent(state, nonce, {}, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await consent(state, nonce, {}, { origin: "https://evil.example" })).status).toBe(403);
    expect((await consent(state, nonce, { region: "evil.example" })).status).toBe(400);
    expect((await consent(state + "x", nonce)).status).toBe(400);
    expect((await consent(state, nonce)).status).toBe(303);
  });

  it("refuses a region the configuration leaves out", async () => {
    setEnv({ ALLOWED_REGIONS: "mypurecloud.de" });
    const clientId = await registerClientId();
    const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
    const res = await consent(hiddenState(await page.text()), cookieFrom(page), { region: "mypurecloud.com" });
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("callback", () => {
  async function toGenesys() {
    const clientId = await registerClientId();
    const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "s1", code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
    const nonce = cookieFrom(page)!;
    const res = await consent(hiddenState(await page.text()), nonce);
    return { state: new URL(res.headers.get("location")!).searchParams.get("state")!, nonce };
  }

  it("refuses a state without the browser's cookie, and a consent-stage state", async () => {
    const { state, nonce } = await toGenesys();
    expect((await callback({ code: "genesys-code", state }, undefined)).status).toBe(400);
    expect((await callback({ code: "genesys-code", state }, "y".repeat(43))).status).toBe(400);
    expect(genesys.calls.some((c) => c.url.includes("/oauth/token"))).toBe(false);
    expect((await callback({ code: "genesys-code", state }, nonce)).status).toBe(302);
  });

  it("issues nothing for an email that is not allowed, and revokes the Genesys token", async () => {
    genesys.user.email = "someone@else.com";
    const { state, nonce } = await toGenesys();
    const res = await callback({ code: "genesys-code", state }, nonce);
    expect(res.status).toBe(403);
    expect(res.headers.get("location")).toBeNull();
    const html = await res.text();
    expect(html).not.toContain(ALLOWED_EMAIL);
    expect(html).not.toContain("someone@else.com");
    expect(genesys.revoked).toEqual(["gat-1"]);
  });

  it("issues nothing for an org outside ALLOWED_ORG_IDS", async () => {
    setEnv({ ALLOWED_ORG_IDS: "org-2" });
    const { state, nonce } = await toGenesys();
    expect((await callback({ code: "genesys-code", state }, nonce)).status).toBe(403);
  });

  it("sends a generic error when Genesys refuses the code, without echoing its body", async () => {
    const { state, nonce } = await toGenesys();
    const res = await callback({ code: "wrong-code", state }, nonce);
    expect(res.status).toBe(302);
    const loc = res.headers.get("location")!;
    expect(new URL(loc).searchParams.get("error")).toBe("server_error");
    expect(loc).not.toContain("leak");
  });

  it("passes a Genesys login error back as access_denied", async () => {
    const { state, nonce } = await toGenesys();
    const res = await callback({ error: "access_denied", state }, nonce);
    expect(new URL(res.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  });
});

describe("token", () => {
  it("refuses a redirect_uri other than the one in the code", async () => {
    const clientId = await registerClientId([REDIRECT, "http://localhost:43124/callback"]);
    const s = await signIn({ clientId });
    const res = await exchange(s, { redirect_uri: "http://localhost:43124/callback" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as TokenBody).error).toBe("invalid_grant");
  });

  it("refuses a wrong PKCE verifier and the challenge itself as verifier", async () => {
    const s = await signIn();
    expect((await exchange(s, { code_verifier: pkcePair().verifier })).status).toBe(400);
    expect((await exchange(s, { code_verifier: s.challenge })).status).toBe(400);
    expect((await exchange(s)).status).toBe(200);
  });

  it("refuses another client's code", async () => {
    const s = await signIn();
    const other = await registerClientId();
    expect((await exchange(s, { client_id: other })).status).toBe(400);
  });

  it("refuses an expired code", async () => {
    const s = await signIn();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 61_000);
    const res = await exchange(s);
    expect(res.status).toBe(400);
    expect(((await res.json()) as TokenBody).error).toBe("invalid_grant");
  });

  it("refuses a replayed code", async () => {
    const s = await signIn();
    expect((await exchange(s)).status).toBe(200);
    const again = await exchange(s);
    expect(again.status).toBe(400);
    expect(((await again.json()) as TokenBody).error).toBe("invalid_grant");
  });

  it("refuses a tampered code and a wrong content type", async () => {
    const s = await signIn();
    const tampered = s.code.slice(0, -4) + (s.code.endsWith("AAAA") ? "BBBB" : "AAAA");
    expect((await exchange(s, { code: tampered })).status).toBe(400);
    const { POST } = await import("@/app/oauth/token/route");
    const res = await POST(new Request(`${PUBLIC_URL}/oauth/token`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("refuses unsupported grant types", async () => {
    const res = await token({ grant_type: "client_credentials" });
    expect(((await res.json()) as TokenBody).error).toBe("unsupported_grant_type");
  });
});

describe("access token verification", () => {
  async function tokens() {
    const s = await signIn();
    const body = (await (await exchange(s)).json()) as TokenBody;
    return { s, body };
  }

  it("refuses blobs sealed for another purpose", async () => {
    const { s, body } = await tokens();
    expect(await verifyAccessToken(body.access_token)).not.toBeNull();
    expect(await verifyAccessToken(body.refresh_token!)).toBeNull();
    expect(await verifyAccessToken(s.code)).toBeNull();
    expect(await verifyAccessToken(s.clientId)).toBeNull();
    const cfg = config();
    const forged = await seal(cfg.sealKeys, "refresh", { sub: "u", email: ALLOWED_EMAIL, orgId: "o", orgName: "", region: "mypurecloud.de", clientId: "c", gat: "x" }, 600);
    expect(await verifyAccessToken(forged)).toBeNull();
    // An access token is not a refresh token either.
    const r = await token({ grant_type: "refresh_token", refresh_token: body.access_token, client_id: s.clientId });
    expect(r.status).toBe(400);
  });

  it("refuses tampered and foreign-key tokens", async () => {
    const { body } = await tokens();
    const parts = body.access_token.split(".");
    parts[3] = parts[3]!.slice(0, -2) + (parts[3]!.endsWith("AA") ? "BB" : "AA");
    expect(await verifyAccessToken(parts.join("."))).toBeNull();
    expect(await verifyAccessToken("")).toBeNull();
    expect(await verifyAccessToken("a.b.c.d.e")).toBeNull();
    const otherKey = new Uint8Array(32).fill(7);
    const foreign = await seal([otherKey], "access", { sub: "u", email: ALLOWED_EMAIL, orgId: "o", orgName: "", region: "mypurecloud.de", clientId: "c", gat: "x" }, 600);
    expect(await verifyAccessToken(foreign)).toBeNull();
  });

  it("locks a person out at once when their email leaves the allowlist", async () => {
    const { s, body } = await tokens();
    setEnv({ ALLOWED_EMAILS: "other@example.com" });
    expect(await verifyAccessToken(body.access_token)).toBeNull();
    const r = await token({ grant_type: "refresh_token", refresh_token: body.refresh_token!, client_id: s.clientId });
    expect(r.status).toBe(400);
    expect(((await r.json()) as TokenBody).error).toBe("invalid_grant");
    expect(genesys.calls.filter((c) => c.body.includes("grant_type=refresh_token"))).toHaveLength(0);
  });

  it("refuses a refresh when Genesys refuses, or when the Genesys email changed", async () => {
    const { s, body } = await tokens();
    genesys.refuseRefresh = true;
    expect((await token({ grant_type: "refresh_token", refresh_token: body.refresh_token!, client_id: s.clientId })).status).toBe(400);

    const second = await tokens();
    genesys.refuseRefresh = false;
    genesys.user.email = "renamed@example.com";
    const r = await token({ grant_type: "refresh_token", refresh_token: second.body.refresh_token!, client_id: second.s.clientId });
    expect(r.status).toBe(400);
    expect(genesys.revoked.length).toBe(1);
  });

  it("refuses a refresh token presented by another client", async () => {
    const { body } = await tokens();
    const other = await registerClientId();
    expect((await token({ grant_type: "refresh_token", refresh_token: body.refresh_token!, client_id: other })).status).toBe(400);
  });

  it("limits the access token to the Genesys token lifetime", async () => {
    genesys.tokenLifetime = 600;
    const s = await signIn();
    const body = (await (await exchange(s)).json()) as TokenBody;
    expect(body.expires_in).toBeGreaterThan(530);
    expect(body.expires_in).toBeLessThanOrEqual(540);
  });
});
