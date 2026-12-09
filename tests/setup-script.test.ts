import { describe, expect, it } from "vitest";
import { REGIONS } from "@/lib/regions";
import { normalizeAddress, planEnv, splitList, type Answers } from "../scripts/setup.ts";

const base: Answers = {
  address: "https://gc-mcp.vercel.app",
  defaultAddress: "https://gc-mcp.vercel.app",
  region: REGIONS[0]!,
  clientId: "cid",
  clientSecret: "secret",
  emails: ["me@example.com"],
  orgIds: [],
  writes: true,
};

describe("npm run setup", () => {
  it("stores only what differs from the server's defaults, the client secret as sensitive", () => {
    expect(planEnv(base)).toEqual([
      { name: "GENESYS_CLIENT_ID", value: "cid", sensitive: false },
      { name: "GENESYS_CLIENT_SECRET", value: "secret", sensitive: true },
      { name: "ALLOWED_EMAILS", value: "me@example.com", sensitive: false },
    ]);
  });

  it("adds the address, region, orgs and read-only switch when chosen", () => {
    const names = planEnv({ ...base, address: "https://mcp.example.com", region: REGIONS[4]!, orgIds: ["o1", "o2"], writes: false }).map((v) => `${v.name}=${v.value}`);
    expect(names).toEqual(expect.arrayContaining(["PUBLIC_URL=https://mcp.example.com", "DEFAULT_REGION=mypurecloud.com", "ALLOWED_ORG_IDS=o1,o2", "ENABLE_WRITES=false"]));
  });

  it("reads lists and addresses the way people type them", () => {
    expect(splitList(" a@x.com, b@x.com  c@x.com ")).toEqual(["a@x.com", "b@x.com", "c@x.com"]);
    expect(normalizeAddress("mcp.example.com/")).toBe("https://mcp.example.com");
    expect(normalizeAddress("http://mcp.example.com")).toBeNull();
  });
});
