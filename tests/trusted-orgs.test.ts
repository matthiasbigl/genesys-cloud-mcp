import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as mcpPost } from "@/app/mcp/route";
import { GET as callbackGet } from "@/app/oauth/callback/route";
import { config } from "@/lib/config";
import { actIn } from "@/lib/mcp/orgs";
import { readRefreshToken } from "@/lib/oauth/verify";
import { seal } from "@/lib/seal";
import type { AccessClaims } from "@/lib/session";
import {
  authorize,
  consent,
  cookieFrom,
  FakeGenesys,
  hiddenState,
  pkcePair,
  PUBLIC_URL,
  REDIRECT,
  registerClientId,
  resetState,
  setEnv,
  token,
} from "./oauth-helpers";

const TRUSTORS = [
  { id: "org-bawag", name: "BAWAG Group" },
  { id: "org-bawag-dev", name: "Bawaggroup-DEV" },
  { id: "org-a1-dev", name: "A1TelekomAustriaDEV" },
  { id: "org-a1-prod", name: "A1TelekomAustriaPROD" },
  { id: "org-tgw", name: "TGW Logistics Group" },
];

let genesys: FakeGenesys;
/** API calls a test makes into an org, as "<token> <path>". */
const apiCalls: string[] = [];
/** Orgs whose Genesys login fails during the sign-in chain. */
let refusedOrgs: Set<string>;
let n = 0;
/** The home org Genesys reports for a token that acts in a customer org. */
let homeOrgOfTrustees = "org-1";
/** Orgs whose sign-in gives no Genesys refresh token. */
let noRefreshToken: Set<string>;
/** Orgs whose Genesys refresh answers this status. */
let refreshStatus: Map<string, number>;
/** Orgs whose Genesys refresh hands back a token for another org. */
let refreshLandsIn: Map<string, string>;
/** Genesys token lifetime per org at sign-in, in seconds; 86400 otherwise. */
let lifetime: Map<string, number>;
/** Orgs whose token Genesys answers with 401 bad.credentials, as after an expiry or a revoke. */
let rejectedOrgs: Set<string>;
/** Orgs whose token check (GET /api/v2/tokens/me) answers 500. */
let uncheckedOrgs: Set<string>;

function trusteeFake(): void {
  genesys.extra = (url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (url.hostname.startsWith("login.") && url.pathname === "/oauth/token") {
      const f = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const code = f.get("code") ?? "";
      const rt = f.get("refresh_token") ?? "";
      const asked = code.startsWith("code-for-") ? code.slice(9) : rt.startsWith("grt-t-") ? rt.slice(6).split(":")[0] : null;
      if (!asked) return undefined;
      const status = rt ? refreshStatus.get(asked) : undefined;
      if (status) return Response.json({ error: "invalid_grant" }, { status });
      const org = (rt && refreshLandsIn.get(asked)) || asked;
      n += 1;
      return Response.json({
        access_token: `gat-t-${org}:${n}`,
        token_type: "bearer",
        expires_in: (code && lifetime.get(org)) || 86400,
        ...(code && noRefreshToken.has(org) ? {} : { refresh_token: `grt-t-${org}:${n}` }),
      });
    }
    if (url.hostname.startsWith("apps.") && url.pathname.startsWith("/uploads/v2/")) {
      return Response.json({ message: "You are not allowed to upload", code: "upload.permissions", status: 403 }, { status: 403 });
    }
    if (!url.hostname.startsWith("api.")) return undefined;
    const tok = auth.slice("Bearer ".length);
    const tokenOrg = tok.startsWith("gat-t-") ? tok.slice(6).split(":")[0]! : "org-1";
    if (rejectedOrgs.has(tokenOrg)) return Response.json({ message: "bad credentials", code: "bad.credentials", status: 401 }, { status: 401 });
    if (uncheckedOrgs.has(tokenOrg) && url.pathname === "/api/v2/tokens/me") return Response.json({ message: "oops" }, { status: 500 });
    if (url.pathname === "/api/v2/users/me" && url.searchParams.get("expand") === "trustors" && !tok.startsWith("gat-t-")) {
      return Response.json({ id: genesys.user.id, trustors: TRUSTORS.map((o) => ({ id: o.id, enabled: true, organization: o })) });
    }
    if (tok.startsWith("gat-t-")) {
      const org = tok.slice(6).split(":")[0]!;
      if (url.pathname === "/api/v2/organizations/me") return Response.json({ id: org, name: TRUSTORS.find((o) => o.id === org)?.name });
      if (url.pathname === "/api/v2/tokens/me" && (init?.method ?? "GET") === "GET") {
        return Response.json({ organization: { id: org }, homeOrganization: { id: homeOrgOfTrustees, name: "Org One" } });
      }
      if (url.pathname === "/api/v2/tokens/me") return new Response(null, { status: 202 });
    }
    if (url.pathname.startsWith("/api/v2/routing")) {
      apiCalls.push(`${tok.split(":")[0]} ${url.pathname}`);
      return Response.json({ entities: [] });
    }
    return undefined;
  };
}

/** A browser cookie jar, enough for the sign-in: name → value, cleared on Max-Age=0. */
function absorb(jar: Map<string, string>, res: Response): void {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const eq = pair!.indexOf("=");
    const name = pair!.slice(0, eq);
    if (/Max-Age=0/.test(c)) jar.delete(name);
    else jar.set(name, pair!.slice(eq + 1));
  }
}

async function back(params: Record<string, string>, jar: Map<string, string>): Promise<Response> {
  const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const res = await callbackGet(new Request(`${PUBLIC_URL}/oauth/callback?${new URLSearchParams(params).toString()}`, { headers: { cookie } }));
  absorb(jar, res);
  return res;
}

/** Signs in through every Genesys redirect, as a browser with a live Genesys session would. */
async function partnerSignIn(opts: { sessionIn?: string } = {}) {
  const clientId = await registerClientId();
  const { verifier, challenge } = pkcePair();
  const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "cs", code_challenge: challenge, code_challenge_method: "S256" });
  const jar = new Map<string, string>([["__Host-gcm_csrf", cookieFrom(page)!]]);
  const toGenesys = await consent(hiddenState(await page.text()), jar.get("__Host-gcm_csrf"));
  let loc = new URL(toGenesys.headers.get("location")!);
  expect(loc.searchParams.get("target")).toBeNull();
  const firstCode = opts.sessionIn ? `code-for-${opts.sessionIn}` : "genesys-code";
  let res = await back({ code: firstCode, state: loc.searchParams.get("state")! }, jar);
  if (opts.sessionIn) {
    loc = new URL(res.headers.get("location")!);
    expect(loc.searchParams.get("target")).toBe("org-1");
    res = await back({ code: "genesys-code", state: loc.searchParams.get("state")! }, jar);
  }
  const targets: string[] = [];
  for (let hops = 0; hops < 10; hops += 1) {
    loc = new URL(res.headers.get("location")!);
    if (!loc.hostname.startsWith("login.")) break;
    const target = loc.searchParams.get("target")!;
    targets.push(target);
    expect(loc.searchParams.get("redirect_uri")).toBe(`${PUBLIC_URL}/oauth/callback`);
    const params: Record<string, string> = refusedOrgs.has(target) ? { error: "access_denied" } : { code: `code-for-${target}` };
    res = await back({ ...params, state: loc.searchParams.get("state")! }, jar);
  }
  expect(res.status).toBe(302);
  expect(loc.origin + loc.pathname).toBe(REDIRECT);
  const tokens = await token({ grant_type: "authorization_code", code: loc.searchParams.get("code")!, client_id: clientId, redirect_uri: REDIRECT, code_verifier: verifier });
  expect(tokens.status).toBe(200);
  const body = (await tokens.json()) as { access_token: string; refresh_token: string };
  return { ...body, clientId, targets, jar };
}

async function call(bearer: string, name: string, args: unknown) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", authorization: `Bearer ${bearer}` };
  const rpc = async (method: string, params: unknown) => {
    const res = await mcpPost(new Request(`${PUBLIC_URL}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
    const raw = await res.text();
    return JSON.parse(raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  const r = await rpc("tools/call", { name, arguments: args });
  return { text: r.result.content[0].text as string, isError: r.result.isError === true };
}

beforeEach(() => {
  setEnv();
  resetState();
  apiCalls.length = 0;
  refusedOrgs = new Set();
  homeOrgOfTrustees = "org-1";
  noRefreshToken = new Set();
  refreshStatus = new Map();
  refreshLandsIn = new Map();
  lifetime = new Map();
  rejectedOrgs = new Set();
  uncheckedOrgs = new Set();
  genesys = new FakeGenesys();
  trusteeFake();
  genesys.install();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function refresh(refreshToken: string, clientId: string) {
  const res = await token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
}

/** The structured log lines written while fn runs. */
async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; raw: string[]; lines: Record<string, unknown>[] }> {
  const raw: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void raw.push(args.map(String).join(" ")));
  try {
    const result = await fn();
    return { result, raw, lines: raw.flatMap((l) => (l.startsWith("{") ? [JSON.parse(l) as Record<string, unknown>] : [])) };
  } finally {
    spy.mockRestore();
  }
}

const outcome = (lines: Record<string, unknown>[], org: string) => lines.find((l) => l.event === "trusted_org_refresh" && l.org === org);
const QUEUES = "await genesys.request({ method: 'GET', path: '/api/v2/routing/queues' }); return 1;";

describe("trusted orgs across a token refresh", () => {
  it("keeps an org that has no Genesys refresh token, with its token from sign-in", async () => {
    noRefreshToken = new Set(["org-bawag"]);
    const s = await partnerSignIn();
    const { result, lines } = await logged(() => refresh(s.refresh_token, s.clientId));
    expect(outcome(lines, "org-bawag")).toMatchObject({ user: "user-1", home_org: "org-1", outcome: "kept_old_token", reason: "no_refresh_token" });
    expect(outcome(lines, "org-tgw")).toMatchObject({ outcome: "refreshed" });
    const r = await call(result.access_token, "execute", { code: QUEUES, org: "BAWAG Group" });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^Org: BAWAG Group \(org-bawag\)/);
    expect(apiCalls).toEqual(["gat-t-org-bawag /api/v2/routing/queues"]);
  });

  it("keeps an org whose Genesys refresh is refused, and says the status", async () => {
    refreshStatus = new Map([["org-a1-prod", 400]]);
    const s = await partnerSignIn();
    const { result, lines } = await logged(() => refresh(s.refresh_token, s.clientId));
    expect(outcome(lines, "org-a1-prod")).toMatchObject({ outcome: "kept_old_token", reason: "genesys_status_400" });
    const r = await call(result.access_token, "whoami", { org: "A1TelekomAustriaPROD" });
    expect(r.isError).toBe(false);
    for (const o of TRUSTORS) expect((await call(result.access_token, "orgs", {})).text).toContain(o.id);
  });

  it("keeps the old token when the refresh lands in another org, and revokes the stray token", async () => {
    refreshLandsIn = new Map([["org-bawag-dev", "org-bawag"]]);
    const s = await partnerSignIn();
    const { result, lines } = await logged(() => refresh(s.refresh_token, s.clientId));
    expect(outcome(lines, "org-bawag-dev")).toMatchObject({ outcome: "kept_old_token", reason: "org_mismatch" });
    expect(genesys.calls.some((c) => c.method === "DELETE" && c.auth?.startsWith("Bearer gat-t-org-bawag:"))).toBe(true);
    const r = await call(result.access_token, "execute", { code: QUEUES, org: "Bawaggroup-DEV" });
    expect(r.text).toMatch(/^Org: Bawaggroup-DEV \(org-bawag-dev\)/);
    expect(apiCalls).toEqual(["gat-t-org-bawag-dev /api/v2/routing/queues"]);
  });

  it("drops an org whose old token is near expiry, without shortening the others", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    noRefreshToken = new Set(["org-a1-dev"]);
    lifetime = new Map([["org-a1-dev", 1200]]);
    const s = await partnerSignIn();
    vi.setSystemTime(Date.now() + 700 * 1000);
    const { result, lines } = await logged(() => refresh(s.refresh_token, s.clientId));
    expect(outcome(lines, "org-a1-dev")).toMatchObject({ outcome: "dropped", reason: "expired", refresh_error: "no_refresh_token" });
    expect(result.expires_in).toBeGreaterThan(3000);
    const r = await call(result.access_token, "whoami", { org: "org-a1-dev" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("dropped out at the last token refresh");
    expect(r.text).toContain("reconnect the connector");
  });

  it("caps the MCP token at an old token that still lasts long enough", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    noRefreshToken = new Set(["org-a1-dev"]);
    lifetime = new Map([["org-a1-dev", 2400]]);
    const s = await partnerSignIn();
    vi.setSystemTime(Date.now() + 600 * 1000);
    const result = await refresh(s.refresh_token, s.clientId);
    expect(result.expires_in).toBeLessThanOrEqual(2400 - 600 - 60);
    expect(result.expires_in).toBeGreaterThanOrEqual(600);
    expect((await call(result.access_token, "whoami", { org: "org-a1-dev" })).isError).toBe(false);
  });

  it("still keeps the org at the second refresh", async () => {
    noRefreshToken = new Set(["org-bawag"]);
    refreshStatus = new Map([["org-a1-prod", 400]]);
    const s = await partnerSignIn();
    const first = await refresh(s.refresh_token, s.clientId);
    const { result, lines } = await logged(() => refresh(first.refresh_token, s.clientId));
    expect(outcome(lines, "org-bawag")).toMatchObject({ outcome: "kept_old_token", reason: "no_refresh_token" });
    expect(outcome(lines, "org-a1-prod")).toMatchObject({ outcome: "kept_old_token", reason: "no_refresh_token" });
    expect(outcome(lines, "org-tgw")).toMatchObject({ outcome: "refreshed" });
    const listed = (await call(result.access_token, "orgs", {})).text;
    for (const o of TRUSTORS) expect(listed).toContain(o.id);
  });

  it("logs ids and outcomes at sign-in and refresh, never a token", async () => {
    noRefreshToken = new Set(["org-bawag"]);
    refreshStatus = new Map([["org-a1-prod", 400]]);
    refusedOrgs = new Set(["org-a1-dev"]);
    const { result: s, raw: atSignIn, lines: signInLines } = await logged(() => partnerSignIn());
    expect(signInLines.find((l) => l.event === "sign_in_orgs")).toMatchObject({
      user: "user-1",
      home_org: "org-1",
      orgs_asked: 5,
      orgs_collected: 4,
      not_collected: ["org-a1-dev"],
      no_refresh_token: ["org-bawag"],
    });
    const { raw: atRefresh, lines } = await logged(() => refresh(s.refresh_token, s.clientId));
    expect(lines.filter((l) => l.event === "trusted_org_refresh")).toHaveLength(4);
    for (const line of [...atSignIn, ...atRefresh]) expect(line).not.toMatch(/gat-|grt-|ey[A-Za-z0-9_-]{20}/);
  });
});

describe("orgs that trust the home org", () => {
  it("collects a token for each at sign-in, one Genesys redirect per org, and clears its cookies", async () => {
    const s = await partnerSignIn();
    expect(s.targets).toEqual(TRUSTORS.map((o) => o.id));
    expect([...s.jar.keys()]).toEqual([]);
    const listed = await call(s.access_token, "orgs", {});
    for (const o of TRUSTORS) expect(listed.text).toContain(`${o.name} (${o.id})`);
    expect(listed.text).toContain("Org One (org-1): home org");
  });

  it("acts in the org a call names, and in the home org without one", async () => {
    const s = await partnerSignIn();
    const code = "await genesys.request({ method: 'GET', path: '/api/v2/routing/queues' }); return 1;";
    const inBawag = await call(s.access_token, "execute", { code, org: "BAWAG Group" });
    expect(inBawag.text).toMatch(/^Org: BAWAG Group \(org-bawag\)/);
    const home = await call(s.access_token, "execute", { code });
    expect(home.text).toMatch(/^Org: Org One \(org-1\)/);
    const tgw = await call(s.access_token, "whoami", { org: "tgw" });
    expect(tgw.text).toMatch(/^Org: TGW Logistics Group/);
    expect(apiCalls).toEqual(["gat-t-org-bawag /api/v2/routing/queues", expect.stringMatching(/^gat-\d+ \/api\/v2\/routing\/queues$/)]);
  });

  it("says which orgs there are when a name is unknown or matches several", async () => {
    const s = await partnerSignIn();
    const ambiguous = await call(s.access_token, "execute", { code: "return 1", org: "a1" });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("matches more than one org");
    const unknown = await call(s.access_token, "execute", { code: "return 1", org: "Raiffeisen" });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("TGW Logistics Group (org-tgw)");
    expect(apiCalls).toEqual([]);
  });

  it("signs in to the home org when the Genesys session is in a customer org, and revokes that token", async () => {
    const s = await partnerSignIn({ sessionIn: "org-bawag" });
    expect(s.targets).toEqual(TRUSTORS.map((o) => o.id));
    const home = await call(s.access_token, "whoami", {});
    expect(home.text).toMatch(/^Org: Org One \(org-1\)/);
    expect(genesys.calls.some((c) => c.method === "DELETE" && c.auth?.startsWith("Bearer gat-t-org-bawag"))).toBe(true);
  });

  it("refuses when the session's home org is not allowed, naming the home org", async () => {
    homeOrgOfTrustees = "org-elsewhere";
    const clientId = await registerClientId();
    const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
    const jar = new Map<string, string>([["__Host-gcm_csrf", cookieFrom(page)!]]);
    const toGenesys = await consent(hiddenState(await page.text()), jar.get("__Host-gcm_csrf"));
    const res = await back({ code: "code-for-org-bawag", state: new URL(toGenesys.headers.get("location")!).searchParams.get("state")! }, jar);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("org-elsewhere");
  });

  it("leaves out an org whose Genesys login fails, and keeps the rest", async () => {
    refusedOrgs = new Set(["org-a1-prod"]);
    const s = await partnerSignIn();
    const listed = await call(s.access_token, "orgs", {});
    expect(listed.text).not.toContain("org-a1-prod");
    expect(listed.text).toContain("org-tgw");
  });

  it("keeps the orgs through a refresh", async () => {
    const s = await partnerSignIn();
    const res = await token({ grant_type: "refresh_token", refresh_token: s.refresh_token, client_id: s.clientId });
    expect(res.status).toBe(200);
    const { access_token } = (await res.json()) as { access_token: string };
    const tgw = await call(access_token, "whoami", { org: "TGW Logistics Group" });
    expect(tgw.isError).toBe(false);
    expect(tgw.text).toMatch(/^Org: TGW Logistics Group/);
  });

  it("says so when Genesys rejects an org's sign-in, in orgs, whoami and execute", async () => {
    const s = await partnerSignIn();
    rejectedOrgs = new Set(["org-tgw"]);
    uncheckedOrgs = new Set(["org-a1-dev"]);
    const rejected = "Genesys rejected the sign-in for org TGW Logistics Group (expired or revoked). Reconnect the connector to sign in again.";
    const listed = await call(s.access_token, "orgs", {});
    expect(listed.isError).toBe(false);
    expect(listed.text).toContain("- TGW Logistics Group (org-tgw): sign-in rejected");
    expect(listed.text).toContain("- BAWAG Group (org-bawag)\n");
    expect(listed.text).toContain("- A1TelekomAustriaDEV (org-a1-dev): sign-in not checked");
    expect(listed.text.endsWith(`\n\nCould not check whether Genesys still accepts the sign-in for org A1TelekomAustriaDEV: it did not answer in time, or answered with a server error.\n${rejected}`)).toBe(true);
    expect(genesys.calls.filter((c) => c.method === "GET" && c.url.includes("/api/v2/tokens/me?preserveIdleTTL=true"))).toHaveLength(TRUSTORS.length + 1);
    const unchecked = await call(s.access_token, "whoami", { org: "org-a1-dev" });
    expect(unchecked.isError).toBe(false);
    expect(unchecked.text).toContain("Could not check whether Genesys still accepts the sign-in for org A1TelekomAustriaDEV");
    const who = await call(s.access_token, "whoami", { org: "tgw" });
    expect(who.isError).toBe(true);
    expect(who.text).toBe(`Org: TGW Logistics Group (org-tgw), region EU (Frankfurt), signed in as admin@example.com\n\n${rejected}`);
    expect((await call(s.access_token, "whoami", { org: "BAWAG Group" })).text).not.toContain("rejected");
    const run = await call(s.access_token, "execute", { code: "const r = await genesys.request({ method: 'GET', path: '/api/v2/routing/queues' }); return r.status;", org: "tgw" });
    expect(run.isError).toBe(false);
    expect(run.text).toContain("GET /api/v2/routing/queues → 401");
    expect(run.text).toContain(`Note: ${rejected}`);
    expect(run.text).toContain("Result:\n401");
    expect((await call(s.access_token, "execute", { code: "return 1", org: "tgw" })).text).not.toContain("Note:");
    const link = await call(s.access_token, "ui_link", { kind: "flow", id: "f1", org: "tgw" });
    expect(link).toEqual({ isError: true, text: rejected });
  });

  it("hints at user-level permissions when an upload is refused with upload.permissions in a customer org", async () => {
    const s = await partnerSignIn();
    const code = `const r = await genesys.request({ method: "POST", path: "/uploads/v2/scripter", form: { file: { filename: "s.json", contentType: "application/json", text: "{}" }, fields: { scriptName: "S" } } });
                  return r.body.code;`;
    const inBawag = await call(s.access_token, "execute_write", { code, org: "BAWAG Group" });
    expect(inBawag.text).toContain("POST /uploads/v2/scripter → 403");
    expect(inBawag.text).toContain(
      "Note: Through org trust you may only have group-level access; uploads need user-level permissions in the customer org. Ask the customer org's admin to grant them to the trustee user.",
    );
    const atHome = await call(s.access_token, "execute_write", { code });
    expect(atHome.text).toContain('Result:\n"upload.permissions"');
    expect(atHome.text).not.toContain("Note:");
  });

  it("collects none when TRUSTED_ORGS is off", async () => {
    setEnv({ TRUSTED_ORGS: "off" });
    const s = await partnerSignIn();
    expect(s.targets).toEqual([]);
    expect((await call(s.access_token, "orgs", {})).text).toContain("No other org trusts your home org");
  });

  it("refuses to finish when the home grant cookie is missing", async () => {
    const clientId = await registerClientId();
    const page = await authorize({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
    const jar = new Map<string, string>([["__Host-gcm_csrf", cookieFrom(page)!]]);
    const toGenesys = await consent(hiddenState(await page.text()), jar.get("__Host-gcm_csrf"));
    let res = await back({ code: "genesys-code", state: new URL(toGenesys.headers.get("location")!).searchParams.get("state")! }, jar);
    jar.delete("__Host-gcm_g0");
    for (;;) {
      const loc = new URL(res.headers.get("location") ?? `${PUBLIC_URL}/`);
      if (!loc.hostname.startsWith("login.")) break;
      res = await back({ code: `code-for-${loc.searchParams.get("target")}`, state: loc.searchParams.get("state")! }, jar);
    }
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("the orgs in a refresh token", () => {
  const base = { sub: "user-1", email: "admin@example.com", orgId: "org-1", orgName: "Org One", region: "mypurecloud.de", clientId: "c", grt: "g", sat: 1 };
  const read = async (orgs: unknown[]) => readRefreshToken(config(), await seal(config().sealKeys, "refresh", { ...base, orgs }, 600));

  it("reads a token sealed before access tokens were carried, and one with an access token and no refresh token", async () => {
    expect((await read([{ id: "a", name: "A", grt: "r" }]))?.orgs).toEqual([{ id: "a", name: "A", grt: "r" }]);
    expect((await read([{ id: "a", name: "A", gat: "t", gatExp: 5 }]))?.orgs).toEqual([{ id: "a", name: "A", gat: "t", gatExp: 5 }]);
  });

  it("refuses an org with neither token, or an access token without its expiry", async () => {
    expect(await read([{ id: "a", name: "A" }])).toBeNull();
    expect(await read([{ id: "a", name: "A", gat: "t", grt: "r" }])).toBeNull();
    expect(await read([{ id: "a", name: "A", gat: "", gatExp: 5 }])).toBeNull();
  });
});

describe("picking an org by name", () => {
  const s = {
    sub: "u", email: "e", orgId: "home", orgName: "Tietoevry Austria", region: "mypurecloud.de", clientId: "c", gat: "g0",
    orgs: [{ id: "b1", name: "BAWAG Group", gat: "g1" }, { id: "b2", name: "Bawaggroup-DEV", gat: "g2" }],
  } satisfies AccessClaims;
  it("prefers an equal name over a partial one, ignoring case and punctuation", () => {
    const r = actIn(s, "bawaggroup");
    expect(r.ok && r.session.orgId).toBe("b1");
    const dev = actIn(s, "BAWAGGROUP dev");
    expect(dev.ok && dev.session.gat).toBe("g2");
  });
  it("never carries the other orgs' tokens into the picked session", () => {
    const r = actIn(s, "b2");
    expect(r.ok && r.session.orgs).toBeUndefined();
  });
});
