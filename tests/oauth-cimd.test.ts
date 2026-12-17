import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ answers: new Map<string, string[]>() }));
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => {
    const addrs = dns.answers.get(host);
    if (!addrs) throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }),
}));

import { isPublicAddress, parseMetadataDocumentUrl } from "@/lib/oauth/clients";
import { verifyAccessToken } from "@/lib/oauth/verify";
import { FakeGenesys, REDIRECT, authorize, cookieFrom, hiddenState, pkcePair, resetState, setEnv, signIn, token } from "./oauth-helpers";

const CLIENT_ID = "https://client.example.com/oauth/metadata.json";

let genesys: FakeGenesys;
let doc: unknown;
let docFetches: number;
let docHeaders: Record<string, string>;

beforeEach(() => {
  setEnv();
  resetState();
  dns.answers.clear();
  dns.answers.set("client.example.com", ["93.184.216.34"]);
  doc = { client_id: CLIENT_ID, client_name: "Example Client", redirect_uris: [REDIRECT, "https://evil.example/cb"], token_endpoint_auth_method: "none" };
  docFetches = 0;
  docHeaders = { "content-type": "application/json" };
  genesys = new FakeGenesys();
  genesys.extra = (url, init) => {
    if (url.hostname !== "client.example.com") return undefined;
    docFetches += 1;
    expect(init?.redirect).toBe("error");
    return new Response(typeof doc === "string" ? doc : JSON.stringify(doc), { status: 200, headers: docHeaders });
  };
  genesys.install();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function authorizeWith(clientId: string, redirectUri = REDIRECT) {
  return authorize({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, code_challenge: pkcePair().challenge, code_challenge_method: "S256" });
}

describe("client ID metadata documents", () => {
  it("signs in a client named by its metadata URL and shows its host", async () => {
    const page = await authorizeWith(CLIENT_ID);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Example Client");
    expect(html).toContain("client.example.com");
    expect(cookieFrom(page)).toBeTruthy();
    expect(hiddenState(html)).toBeTruthy();

    const s = await signIn({ clientId: CLIENT_ID });
    const res = await token({ grant_type: "authorization_code", code: s.code, redirect_uri: REDIRECT, client_id: CLIENT_ID, code_verifier: s.verifier });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string };
    expect(await verifyAccessToken(body.access_token)).not.toBeNull();
    expect(docFetches).toBe(1);
  });

  it("accepts a native app's loopback address registered without a port, on any port", async () => {
    doc = { client_id: CLIENT_ID, client_name: "Native", redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"], token_endpoint_auth_method: "none" };
    const redirect = "http://127.0.0.1:59105/callback";
    expect((await authorizeWith(CLIENT_ID, redirect)).status).toBe(200);
    const s = await signIn({ clientId: CLIENT_ID, redirectUri: redirect });
    const res = await token({ grant_type: "authorization_code", code: s.code, redirect_uri: redirect, client_id: CLIENT_ID, code_verifier: s.verifier });
    expect(res.status).toBe(200);
    expect((await authorizeWith(CLIENT_ID, "http://127.0.0.1:59105/other")).status).toBe(400);
    expect((await authorizeWith(CLIENT_ID, "http://192.168.1.5:59105/callback")).status).toBe(400);
  });

  it("applies the redirect allowlist to the document's redirect URIs", async () => {
    const res = await authorizeWith(CLIENT_ID, "https://evil.example/cb");
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
  });

  it("refuses a document whose client_id does not match the URL", async () => {
    doc = { client_id: "https://client.example.com/other.json", redirect_uris: [REDIRECT] };
    expect((await authorizeWith(CLIENT_ID)).status).toBe(400);
  });

  it("refuses documents that are not JSON, too large, or ask for a client secret", async () => {
    docHeaders = { "content-type": "text/html" };
    expect((await authorizeWith(CLIENT_ID)).status).toBe(400);

    resetState();
    docHeaders = { "content-type": "application/json" };
    doc = JSON.stringify({ client_id: CLIENT_ID, redirect_uris: [REDIRECT], pad: "x".repeat(70 * 1024) });
    expect((await authorizeWith(CLIENT_ID)).status).toBe(400);

    resetState();
    doc = { client_id: CLIENT_ID, redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" };
    expect((await authorizeWith(CLIENT_ID)).status).toBe(400);
  });

  it("never fetches from private, loopback or link-local addresses", async () => {
    for (const [host, addr] of [
      ["private.example.com", "10.0.0.5"],
      ["loop.example.com", "127.0.0.1"],
      ["meta.example.com", "169.254.169.254"],
      ["v6.example.com", "fd00::1"],
      ["mapped.example.com", "::ffff:192.168.1.1"],
    ] as const) {
      dns.answers.set(host, [addr]);
      const id = `https://${host}/client.json`;
      expect((await authorizeWith(id)).status, host).toBe(400);
    }
    dns.answers.set("mixed.example.com", ["93.184.216.34", "192.168.0.1"]);
    expect((await authorizeWith("https://mixed.example.com/client.json")).status).toBe(400);
    expect(genesys.calls.filter((c) => !c.url.startsWith("https://client.example.com"))).toHaveLength(0);
  });

  it("refuses URLs that are not plain https DNS names on 443", () => {
    for (const bad of [
      "https://10.0.0.5/client.json",
      "https://[::1]/client.json",
      "https://localhost/client.json",
      "https://printer.local/client.json",
      "https://svc.internal/client.json",
      "https://client.example.com:8443/client.json",
      "https://client.example.com/",
      "https://user@client.example.com/client.json",
      "https://client.example.com/client.json#x",
      "http://client.example.com/client.json",
      "https://2130706433/client.json",
    ]) {
      expect(parseMetadataDocumentUrl(bad), bad).toBeNull();
    }
    expect(parseMetadataDocumentUrl(CLIENT_ID)).not.toBeNull();
  });

  it("classifies addresses", () => {
    expect(isPublicAddress("93.184.216.34")).toBe(true);
    expect(isPublicAddress("2606:2800:220:1:248:1893:25c8:1946")).toBe(true);
    for (const a of ["10.1.1.1", "172.16.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1", "::ffff:10.0.0.1", "not-an-ip"]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
  });

  it("caches a fetched document", async () => {
    await authorizeWith(CLIENT_ID);
    await authorizeWith(CLIENT_ID);
    expect(docFetches).toBe(1);
  });
});
