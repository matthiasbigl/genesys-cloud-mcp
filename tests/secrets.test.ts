import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig, type Config } from "@/lib/config";
import { seal } from "@/lib/seal";
import type { AccessClaims } from "@/lib/session";
import { createSecretRequest } from "@/lib/secrets/elicit";
import { handleEnterGet, handleEnterPost } from "@/lib/secrets/page";
import { openSecretRef, REF_PREFIX, sealSecretRef } from "@/lib/secrets/ref";
import { redactSecrets, resolveSecretRefs } from "@/lib/secrets/resolve";
import { inspectSecretRefTool, requestSecretTool } from "@/lib/secrets/tools";

const env = {
  PUBLIC_URL: "https://mcp.example.com",
  GENESYS_CLIENT_ID: "cid",
  GENESYS_CLIENT_SECRET: "csecret",
  SEAL_KEY: Buffer.alloc(32, 7).toString("base64url"),
  ALLOWED_EMAILS: "ada@example.com",
  ALLOWED_ORG_IDS: "org-1,org-2",
};
const cfg: Config = loadConfig(env);

const ada: AccessClaims = {
  sub: "user-ada",
  email: "ada@example.com",
  orgId: "org-1",
  orgName: "Acme <Contact> Center",
  region: "mypurecloud.de",
  clientId: "client",
  gat: "genesys-access-token",
};
const bob: AccessClaims = { ...ada, sub: "user-bob", email: "bob@example.com" };
const adaOtherOrg: AccessClaims = { ...ada, orgId: "org-2", orgName: "Other" };

const SECRET = 'sk_live/"quoted"\\back\u00e9\u2603 &<tag>';

afterEach(() => vi.useRealTimers());

function field(html: string, name: string): string {
  const m = html.match(new RegExp(`name="${name}" value="([^"]*)"`));
  if (!m) throw new Error(`no field ${name}`);
  return m[1]!.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
}

function unescapeHtml(s: string): string {
  return s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
}

async function openPage(url: string) {
  const res = await handleEnterGet(new Request(url), cfg);
  const html = await res.text();
  const setCookie = res.headers.get("set-cookie") ?? "";
  const cookie = setCookie.split(";")[0]!;
  return { res, html, cookie, t: res.status === 200 ? field(html, "t") : "", csrf: res.status === 200 ? field(html, "csrf") : "" };
}

function post(fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  return handleEnterPost(
    new Request("https://mcp.example.com/secrets/enter", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://mcp.example.com", ...headers },
      body: new URLSearchParams(fields).toString(),
    }),
    cfg,
  );
}

async function enterSecret(session: AccessClaims, name: string, value: string): Promise<{ ref: string; html: string; res: Response }> {
  const { url } = await createSecretRequest(session, name, "API key for the web services data action", cfg);
  const p = await openPage(url);
  const res = await post({ t: p.t, csrf: p.csrf, value }, { cookie: p.cookie });
  const html = await res.text();
  const m = html.match(/<textarea id="ref"[^>]*>([^<]*)<\/textarea>/);
  return { ref: m ? unescapeHtml(m[1]!) : "", html, res };
}

describe("secret handover", () => {
  it("runs the full flow: request, page, seal, resolve, redact, and the value never shows", async () => {
    const tool = await requestSecretTool(ada, { name: "dataaction_key", description: "Key for the CRM data action" }, cfg);
    expect(tool.elicitation.mode).toBe("url");
    expect(tool.elicitation.url.startsWith("https://mcp.example.com/secrets/enter?t=")).toBe(true);
    expect(tool.text).toContain(tool.elicitation.url);
    expect(tool.elicitation.elicitationId).toMatch(/^[0-9a-f-]{36}$/);
    // The link carries the ticket sealed: no email, org id or sub in the clear.
    expect(tool.elicitation.url).not.toContain("ada@example.com");
    expect(tool.elicitation.url).not.toContain("user-ada");

    const page = await openPage(tool.elicitation.url);
    expect(page.res.status).toBe(200);
    const csp = page.res.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).not.toContain("script-src");
    expect(page.res.headers.get("cache-control")).toBe("no-store");
    expect(page.res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(page.cookie).toMatch(/^__Host-gcsecret-[0-9a-f-]+=/);
    expect(page.res.headers.get("set-cookie")).toMatch(/Secure; HttpOnly; SameSite=Strict/);
    expect(page.html).toContain("dataaction_key");
    expect(page.html).toContain("Acme &#60;Contact&#62; Center");
    expect(page.html).not.toContain("<Contact>");
    expect(page.html).toContain('type="password"');

    const res = await post({ t: page.t, csrf: page.csrf, value: SECRET }, { cookie: page.cookie });
    expect(res.status).toBe(200);
    const done = await res.text();
    expect(done).not.toContain(SECRET);
    expect(done).not.toContain("sk_live");
    expect(res.headers.get("content-security-policy")).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/);
    const ref = unescapeHtml(done.match(/<textarea id="ref"[^>]*>([^<]*)<\/textarea>/)![1]!);
    expect(ref.startsWith(REF_PREFIX)).toBe(true);
    expect(ref).not.toContain("sk_live");

    const inspected = await inspectSecretRefTool(ada, ref, cfg);
    expect(inspected).toMatchObject({ valid: true, name: "dataaction_key", reason: null });
    expect(JSON.stringify(inspected)).not.toContain("sk_live");

    const body = { name: "creds", credentialFields: { apiKey: { $secret: ref } }, list: [{ $secret: ref }, "plain"] };
    const { resolved, used, names } = await resolveSecretRefs(body, ada, cfg);
    expect(resolved).toEqual({ name: "creds", credentialFields: { apiKey: SECRET }, list: [SECRET, "plain"] });
    expect(used).toEqual([SECRET]);
    expect(names).toEqual(["dataaction_key"]);
    expect(body.credentialFields.apiKey).toEqual({ $secret: ref });

    const echoed = `{"error":"bad key ${JSON.stringify(SECRET).slice(1, -1)}","raw":"${SECRET}"}`;
    const redacted = redactSecrets(echoed, used);
    expect(redacted).not.toContain("sk_live");
    expect(redacted).toBe('{"error":"bad key [secret]","raw":"[secret]"}');
  });

  it("refuses another person's or org's reference, without the value in the error", async () => {
    const { ref } = await enterSecret(ada, "pw", SECRET);
    for (const other of [bob, adaOtherOrg]) {
      const err = await resolveSecretRefs({ password: { $secret: ref } }, other, cfg).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/another person or Genesys Cloud org/);
      expect((err as Error).message).not.toContain("sk_live");
      const inspected = await inspectSecretRefTool(other, ref, cfg);
      expect(inspected).toMatchObject({ valid: false, name: null, reason: "other_person_or_org" });
      expect(JSON.stringify(inspected)).not.toContain("sk_live");
    }
  });

  it("refuses an expired reference", async () => {
    const shortCfg = loadConfig({ ...env, SECRET_TTL_SECONDS: "60" });
    const { ref } = await sealSecretRef(ada, "pw", SECRET, shortCfg);
    expect((await openSecretRef(ref, ada, shortCfg)).ok).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 120_000);
    const err = await resolveSecretRefs({ $secret: ref }, ada, shortCfg).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/invalid or expired.*request_secret/);
    expect((await inspectSecretRefTool(ada, ref, shortCfg)).reason).toBe("invalid_or_expired");
  });

  it("refuses a tampered, foreign-key or wrong-purpose reference", async () => {
    const { ref } = await sealSecretRef(ada, "pw", SECRET, cfg);
    const body = ref.slice(REF_PREFIX.length);
    const i = body.length - 30;
    const tampered = REF_PREFIX + body.slice(0, i) + (body[i] === "A" ? "B" : "A") + body.slice(i + 1);
    const otherKey = loadConfig({ ...env, SEAL_KEY: Buffer.alloc(32, 9).toString("base64url") });
    const ticketPurpose = REF_PREFIX + (await seal(cfg.sealKeys, "secret-ticket", { sub: ada.sub, org: ada.orgId, n: "pw", v: "x" }, 60));
    for (const bad of [tampered, body, "gcsecret.nonsense", ticketPurpose]) {
      expect((await openSecretRef(bad, ada, cfg)).ok).toBe(false);
    }
    expect((await openSecretRef(ref, ada, otherKey)).ok).toBe(false);
  });

  it("keeps the value out of every page and tool output, error pages included", async () => {
    const { url } = await createSecretRequest(ada, "pw", "", cfg);
    const p = await openPage(url);
    const tooLong = "sk_live" + "x".repeat(9000);
    const outputs: string[] = [];
    outputs.push(await (await post({ t: p.t, csrf: p.csrf, value: tooLong }, { cookie: p.cookie })).text());
    outputs.push(await (await post({ t: p.t, csrf: "wrong", value: SECRET }, { cookie: p.cookie })).text());
    outputs.push(await (await post({ t: "garbage", csrf: p.csrf, value: SECRET }, { cookie: p.cookie })).text());
    outputs.push((await enterSecret(ada, "pw", SECRET)).html);
    outputs.push(JSON.stringify(await requestSecretTool(ada, { name: "pw", description: "x" }, cfg)));
    for (const o of outputs) expect(o).not.toContain("sk_live");
  });

  it("rejects a CSRF nonce that does not match the cookie, a missing cookie and a foreign origin", async () => {
    const { url } = await createSecretRequest(ada, "pw", "", cfg);
    const p = await openPage(url);
    const other = await openPage((await createSecretRequest(ada, "pw", "", cfg)).url);
    expect((await post({ t: p.t, csrf: p.csrf, value: SECRET })).status).toBe(403);
    expect((await post({ t: p.t, csrf: other.csrf, value: SECRET }, { cookie: p.cookie })).status).toBe(403);
    // A cookie set for another link does not open this one.
    expect((await post({ t: p.t, csrf: other.csrf, value: SECRET }, { cookie: other.cookie })).status).toBe(403);
    expect((await post({ t: p.t, csrf: p.csrf, value: SECRET }, { cookie: p.cookie, origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ t: p.t, csrf: p.csrf, value: SECRET }, { cookie: p.cookie })).status).toBe(200);
  });

  it("refuses an expired or tampered link", async () => {
    const { url } = await createSecretRequest(ada, "pw", "", cfg);
    const p = await openPage(url);
    expect((await openPage(url.slice(0, -5) + "AAAAA")).res.status).toBe(400);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expect((await openPage(url)).res.status).toBe(400);
    expect((await post({ t: p.t, csrf: p.csrf, value: SECRET }, { cookie: p.cookie })).status).toBe(400);
  });

  it("refuses an oversized form and a non-form body", async () => {
    const { url } = await createSecretRequest(ada, "pw", "", cfg);
    const p = await openPage(url);
    expect((await post({ t: p.t, csrf: p.csrf, value: "y".repeat(70_000) }, { cookie: p.cookie })).status).toBe(400);
    const json = await handleEnterPost(
      new Request("https://mcp.example.com/secrets/enter", { method: "POST", headers: { "content-type": "application/json", cookie: p.cookie }, body: "{}" }),
      cfg,
    );
    expect(json.status).toBe(400);
  });

  it("validates names and descriptions", async () => {
    await expect(requestSecretTool(ada, { name: "Bad Name" }, cfg)).rejects.toThrow(/a-z, 0-9/);
    await expect(requestSecretTool(ada, { name: "x".repeat(41) }, cfg)).rejects.toThrow(/a-z, 0-9/);
    await expect(requestSecretTool(ada, { name: "ok", description: "d".repeat(301) }, cfg)).rejects.toThrow(/at most 300/);
  });

  it("leaves bodies without markers alone and rejects malformed markers", async () => {
    const plain = { a: [1, { b: "c" }], d: null };
    expect(await resolveSecretRefs(plain, ada, cfg)).toEqual({ resolved: plain, used: [], names: [] });
    await expect(resolveSecretRefs({ $secret: 5 }, ada, cfg)).rejects.toThrow(/exactly/);
    await expect(resolveSecretRefs({ $secret: "x", extra: 1 }, ada, cfg)).rejects.toThrow(/exactly/);
    let deep: unknown = "leaf";
    for (let i = 0; i < 40; i++) deep = { n: deep };
    await expect(resolveSecretRefs(deep, ada, cfg)).rejects.toThrow(/deeper/);
  });

  it("redacts JSON-escaped, unicode-escaped, URL-encoded and base64 forms", () => {
    const v = SECRET;
    const forms = [
      v,
      JSON.stringify(v).slice(1, -1),
      JSON.stringify(v).slice(1, -1).replaceAll("/", "\\/"),
      "sk_live\\/\\\"quoted\\\"\\\\back\\u00e9\\u2603 &<tag>",
      "sk_live\\/\\\"quoted\\\"\\\\back\\u00E9\\u2603 &<tag>",
      encodeURIComponent(v),
      Buffer.from(v).toString("base64"),
      JSON.stringify(JSON.stringify(v).slice(1, -1)).slice(1, -1),
    ];
    for (const f of forms) expect(redactSecrets(`before ${f} after`, [v])).toBe("before [secret] after");
    expect(redactSecrets("nothing here", [])).toBe("nothing here");
  });

  it("reads SECRET_TTL_SECONDS: 24 h by default, 30 days at most", () => {
    expect(cfg.secretTtlSeconds).toBe(86400);
    expect(loadConfig({ ...env, SECRET_TTL_SECONDS: "2592000" }).secretTtlSeconds).toBe(2592000);
    expect(() => loadConfig({ ...env, SECRET_TTL_SECONDS: "2592001" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...env, SECRET_TTL_SECONDS: "abc" })).toThrow(ConfigError);
  });
});
