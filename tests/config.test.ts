import { describe, expect, it } from "vitest";
import { ConfigError, isAllowedIdentity, loadConfig } from "@/lib/config";

const base = {
  PUBLIC_URL: "https://gc.example.com",
  GENESYS_CLIENT_ID: "fra-id",
  GENESYS_CLIENT_SECRET: "fra-secret",
  SEAL_KEY: Buffer.alloc(32, 7).toString("base64url"),
  ALLOWED_EMAILS: "Me@Example.com",
  ALLOWED_ORG_IDS: "org-1",
};

describe("config", () => {
  it("offers only regions that have a Genesys client, Frankfurt by default", () => {
    const cfg = loadConfig(base);
    expect(cfg.defaultRegion.id).toBe("mypurecloud.de");
    expect(cfg.regions.map((r) => r.id)).toEqual(["mypurecloud.de"]);
    expect(cfg.genesysClients.get("mypurecloud.de")).toEqual({ id: "fra-id", secret: "fra-secret" });
  });

  it("adds a region when its client is set", () => {
    const cfg = loadConfig({ ...base, GENESYS_CLIENT_ID__MYPURECLOUD_COM: "us-id", GENESYS_CLIENT_SECRET__MYPURECLOUD_COM: "us-secret" });
    expect(cfg.regions.map((r) => r.id).sort()).toEqual(["mypurecloud.com", "mypurecloud.de"]);
    expect(cfg.genesysClients.get("mypurecloud.com")?.id).toBe("us-id");
  });

  it.each([
    ["a client id without its secret", { GENESYS_CLIENT_ID__MYPURECLOUD_COM: "us-id" }],
    ["an allowed region without a client", { ALLOWED_REGIONS: "mypurecloud.de,mypurecloud.com" }],
    ["an unknown region", { ALLOWED_REGIONS: "example.org" }],
    ["no email allowlist", { ALLOWED_EMAILS: " " }],
    ["a short seal key", { SEAL_KEY: "c2hvcnQ" }],
    ["plain http in production", { PUBLIC_URL: "http://gc.example.com" }],
    ["a transfer cap of zero", { TRANSFER_MAX_MB: "0" }],
    ["a transfer cap that is not a whole number", { TRANSFER_MAX_MB: "1.5" }],
    ["a transfer cap above 500 MB", { TRANSFER_MAX_MB: "501" }],
  ])("refuses to start with %s", (_why, override) => {
    expect(() => loadConfig({ ...base, ...override })).toThrow(ConfigError);
  });

  it("caps a transfer at 50 MB unless TRANSFER_MAX_MB says otherwise", () => {
    expect(loadConfig(base).transferMaxBytes).toBe(50 * 1024 * 1024);
    expect(loadConfig({ ...base, TRANSFER_MAX_MB: "200" }).transferMaxBytes).toBe(200 * 1024 * 1024);
  });

  it("takes the Vercel production domain when PUBLIC_URL is not set", () => {
    const { PUBLIC_URL: _unused, ...rest } = base;
    expect(loadConfig({ ...rest, VERCEL_PROJECT_PRODUCTION_URL: "gc-mcp.vercel.app" }).publicUrl).toBe("https://gc-mcp.vercel.app");
    expect(loadConfig({ ...base, VERCEL_PROJECT_PRODUCTION_URL: "gc-mcp.vercel.app" }).publicUrl).toBe("https://gc.example.com");
    expect(() => loadConfig(rest)).toThrow(/PUBLIC_URL/);
  });

  it("matches emails case-insensitively in ASCII only", () => {
    const cfg = loadConfig({ ...base, ALLOWED_EMAILS: "kim@example.com" });
    expect(isAllowedIdentity(cfg, "KIM@Example.com", "org-1")).toBe(true);
    expect(isAllowedIdentity(cfg, "\u212Aim@example.com", "org-1")).toBe(false);
  });

  it("lets no org in while ALLOWED_ORG_IDS is empty", () => {
    const cfg = loadConfig({ ...base, ALLOWED_ORG_IDS: "" });
    expect(cfg.allowedOrgIds?.size).toBe(0);
    expect(isAllowedIdentity(cfg, "me@example.com", "org-1")).toBe(false);
  });

  it("derives the sealing key from the client secret when SEAL_KEY is not set", () => {
    const { SEAL_KEY: _k, ...rest } = base;
    const a = loadConfig(rest).sealKeys[0]!;
    expect(a.length).toBe(32);
    expect(loadConfig(rest).sealKeys[0]).toEqual(a);
    expect(loadConfig({ ...rest, GENESYS_CLIENT_SECRET: "other" }).sealKeys[0]).not.toEqual(a);
    expect(loadConfig(base).sealKeys[0]).not.toEqual(a);
  });

  it("reads ALLOWED_ORG_IDS=* as any org", () => {
    expect(loadConfig({ ...base, ALLOWED_ORG_IDS: "*" }).allowedOrgIds).toBeNull();
  });
});
