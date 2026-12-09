import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { executeCode, redactValue } from "@/lib/mcp/execute";
import { sealSecretRef } from "@/lib/secrets/ref";
import type { AccessClaims } from "@/lib/session";
import { FakeGenesys, resetState, setEnv } from "./oauth-helpers";

const session: AccessClaims = {
  sub: "user-1", email: "admin@example.com", orgId: "org-1", orgName: "Org One",
  region: "mypurecloud.de", clientId: "c", gat: "gat-x",
};
const SECRET = "s3cr3t-value-123";
let title = "";

beforeEach(() => {
  setEnv();
  resetState();
  const g = new FakeGenesys();
  g.extra = (url, init) => {
    if (url.hostname !== "api.mypurecloud.de" || url.pathname !== "/api/v2/users/user-1") return undefined;
    if (init?.method === "PATCH") {
      title = (JSON.parse(String(init.body)) as { title: string }).title;
      return Response.json({ id: "user-1", version: 2 });
    }
    return Response.json({ id: "user-1", title, version: 2 });
  };
  g.install();
});
afterEach(() => vi.unstubAllGlobals());

describe("secret redaction in execute", () => {
  it("redacts a secret read back later in the same run, so it cannot be returned transformed", async () => {
    const { ref } = await sealSecretRef({ sub: session.sub, orgId: session.orgId }, "k", SECRET, config());
    const out = await executeCode(session, `
      await genesys.request({ method: "PATCH", path: "/api/v2/users/user-1", body: { title: { $secret: ${JSON.stringify(ref)} } } });
      const r = await genesys.request({ method: "GET", path: "/api/v2/users/user-1" });
      console.log(r.body.title.split("").join(" "));
      return r.body.title.split("").reverse().join("");`, "write");
    expect(title).toBe(SECRET);
    expect(JSON.stringify(out)).not.toContain(SECRET.split("").reverse().join(""));
    expect(out.logs.join("\n")).not.toContain(SECRET.split("").join(" "));
  });

  it("redacts a secret from the before-state of a later write", async () => {
    const { ref } = await sealSecretRef({ sub: session.sub, orgId: session.orgId }, "k", SECRET, config());
    const out = await executeCode(session, `
      await genesys.request({ method: "PATCH", path: "/api/v2/users/user-1", body: { title: { $secret: ${JSON.stringify(ref)} } } });
      await genesys.request({ method: "PATCH", path: "/api/v2/users/user-1", body: { title: "plain" } });`, "write");
    expect(out.beforeState).toHaveLength(2);
    expect(out.beforeState[1]!.before).toEqual({ id: "user-1", title: "[secret]", version: 2 });
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it("keeps structured values intact while redacting", () => {
    expect(redactValue({ status: 200, body: { note: "key s3cr3t-value-123 here", n: 7 } }, [SECRET])).toEqual({
      status: 200,
      body: { note: "key [secret] here", n: 7 },
    });
    expect(redactValue({ pin: 12345678 }, ["12345678"])).toEqual({ pin: "[secret]" });
  });

  it("refuses secrets too short to hide", async () => {
    await expect(sealSecretRef({ sub: "u", orgId: "o" }, "pin", "1234", config())).rejects.toThrow(/at least 8/);
  });
});
