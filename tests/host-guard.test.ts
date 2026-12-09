import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { guardHost } from "@/lib/host-guard";

const env = {
  PUBLIC_URL: "https://gc-mcp.vercel.app",
  GENESYS_CLIENT_ID: "a",
  GENESYS_CLIENT_SECRET: "b",
  SEAL_KEY: randomBytes(32).toString("base64url"),
  ALLOWED_EMAILS: "me@example.com",
  ALLOWED_ORG_IDS: "org-1",
};
const at = (host: string) => new Request("https://x/mcp", { headers: { host } });

describe("host guard", () => {
  it("serves the configured host", () => {
    expect(guardHost(at("gc-mcp.vercel.app"), env)).toBeNull();
    expect(guardHost(at("GC-MCP.vercel.app"), env)).toBeNull();
  });

  it("refuses an older deployment's URL, which would carry an old allowlist", () => {
    expect(guardHost(at("gc-mcp-abc123-matthias.vercel.app"), env)?.status).toBe(421);
  });

  it("lets the setup page through while the configuration is incomplete", () => {
    expect(guardHost(at("anything.vercel.app"), { ...env, ALLOWED_ORG_IDS: "" })).toBeNull();
  });
});
