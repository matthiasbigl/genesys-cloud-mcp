import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { GET } from "@/app/route";
import { resetConfigCache } from "@/lib/config";
import { setEnv } from "./oauth-helpers";

afterEach(() => resetConfigCache());

describe("landing page", () => {
  it("shows the connector URL and what the server offers", async () => {
    setEnv();
    const res = GET();
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("/mcp</code>");
    expect(html).toContain("3,369");
    expect(res.headers.get("content-security-policy")).toMatch(/script-src 'sha256-/);
  });

  it("stays open with no org yet and says how to add the first one", async () => {
    setEnv({ ALLOWED_ORG_IDS: "" });
    const res = GET();
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain("One step left");
    expect(html).toContain("ALLOWED_ORG_IDS");
    expect(html).not.toContain("admin@example.com");
  });

  it("says which setting is missing instead of failing blank", async () => {
    setEnv({ ALLOWED_EMAILS: "" });
    const res = GET();
    const html = await res.text();
    expect(res.status).toBe(503);
    expect(html).toContain("ALLOWED_EMAILS");
    expect(html).not.toContain("genesys-client-secret");
    expect(html).toContain("https://mcp.example.com/oauth/callback");
  });
});

describe("page style", () => {
  it("loads the self-hosted font and allows fonts from this server only", async () => {
    setEnv();
    const res = GET();
    const html = await res.text();
    expect(html).toContain('src:url(/fonts/general-sans.woff2) format("woff2")');
    expect(res.headers.get("content-security-policy")).toContain("font-src 'self'");
    expect(existsSync(fileURLToPath(new URL("../public/fonts/general-sans.woff2", import.meta.url)))).toBe(true);
  });
});
