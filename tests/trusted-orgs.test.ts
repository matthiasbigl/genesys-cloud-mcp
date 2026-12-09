import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as mcpPost } from "@/app/mcp/route";
import { GET as callbackGet } from "@/app/oauth/callback/route";
import { actIn } from "@/lib/mcp/orgs";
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

function trusteeFake(): void {
  genesys.extra = (url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (url.hostname.startsWith("login.") && url.pathname === "/oauth/token") {
      const f = new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      const code = f.get("code") ?? "";
      const rt = f.get("refresh_token") ?? "";
      const org = code.startsWith("code-for-") ? code.slice(9) : rt.startsWith("grt-t-") ? rt.slice(6).split(":")[0] : null;
      if (!org) return undefined;
      n += 1;
      return Response.json({ access_token: `gat-t-${org}:${n}`, token_type: "bearer", expires_in: 86400, refresh_token: `grt-t-${org}:${n}` });
    }
    if (!url.hostname.startsWith("api.")) return undefined;
    const tok = auth.slice("Bearer ".length);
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
  genesys = new FakeGenesys();
  trusteeFake();
  genesys.install();
});

afterEach(() => vi.unstubAllGlobals());

describe("orgs that trust the home org", () => {
  it("collects a token for each at sign-in, one Genesys redirect per org, and clears its cookies", async () => {
    const s = await partnerSignIn();
    expect(s.targets).toEqual(TRUSTORS.map((o) => o.id));
    expect([...s.jar.keys()]).toEqual([]);
    const listed = await call(s.access_token, "orgs", {});
    for (const o of TRUSTORS) expect(listed.text).toContain(`${o.name} (${o.id})`);
    expect(listed.text).toContain("Org One (org-1) — home org");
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
