import { afterEach, describe, expect, it, vi } from "vitest";
import type { CallLogEntry } from "@/lib/genesys/request";
import { runNotes, signInRejected, TRUST_UPLOAD_HINT } from "@/lib/mcp/notes";
import { checkSignIn, SIGN_IN_CHECK_MS } from "@/lib/mcp/sign-in";
import type { AccessClaims } from "@/lib/session";

const call = (c: Partial<CallLogEntry>): CallLogEntry => ({ method: "GET", path: "/api/v2/users", operationId: "getUsers", status: 200, attempts: 1, durationMs: 1, ...c });
const home = { name: "Org One", customer: false };
const customer = { name: "BAWAG Group", customer: true };

describe("run notes", () => {
  it("say once that Genesys rejected the sign-in, for any call that carries the token", () => {
    const calls = [call({ status: 401, code: "bad.credentials" }), call({ method: "POST", path: "/uploads/v2/scripter", operationId: "upload", status: 401 })];
    expect(runNotes(calls, home)).toEqual([signInRejected("Org One")]);
    expect(signInRejected("Org One")).toBe("Genesys rejected the sign-in for org Org One (expired or revoked). Reconnect the connector to sign in again.");
  });

  it("leave a 401 from a signed URL alone: it carries no token, so it means an expired URL", () => {
    expect(runNotes([call({ operationId: "fetchSigned", status: 401 }), call({ operationId: "transfer", method: "PUT", status: 401 })], home)).toEqual([]);
  });

  it("give the org trust hint only for upload.permissions in a customer org", () => {
    const refused = [call({ method: "POST", operationId: "upload", status: 403, code: "upload.permissions" })];
    expect(runNotes(refused, customer)).toEqual([TRUST_UPLOAD_HINT]);
    expect(runNotes(refused, home)).toEqual([]);
    expect(runNotes([call({ method: "PUT", status: 403, code: "missing.permissions" })], customer)).toEqual([]);
  });
});

describe("the sign-in check of whoami and orgs", () => {
  const session: AccessClaims = { sub: "u1", email: "a@example.com", orgId: "o1", orgName: "Org", region: "mypurecloud.de", clientId: "c1", gat: "gat-1" };
  const audit = { tool: "whoami", userId: "u1", homeOrgId: "o1" };
  const answer = (respond: (init: RequestInit) => Response | Promise<Response>) => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => respond(init ?? {}));
    vi.stubGlobal("fetch", fetchImpl);
    vi.spyOn(console, "log").mockImplementation(() => {});
    return fetchImpl;
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads 401 as rejected, any other answer below 500 as accepted, and a 5xx as unchecked", async () => {
    const fetchImpl = answer(() => Response.json({ code: "bad.credentials" }, { status: 401 }));
    expect(await checkSignIn(session, audit)).toBe("rejected");
    expect(String(fetchImpl.mock.calls[0]![0])).toBe("https://api.mypurecloud.de/api/v2/tokens/me?preserveIdleTTL=true");
    answer(() => Response.json({ code: "missing.scope" }, { status: 403 }));
    expect(await checkSignIn(session, audit)).toBe("accepted");
    answer(() => Response.json({}, { status: 500 }));
    expect(await checkSignIn(session, audit)).toBe("unchecked");
  });

  it("gives up at its deadline, retries included, and says unchecked rather than rejected", async () => {
    expect(SIGN_IN_CHECK_MS).toBe(15_000);
    answer((init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason))));
    let t0 = Date.now();
    expect(await checkSignIn(session, audit, 100)).toBe("unchecked");
    expect(Date.now() - t0).toBeLessThan(1000);
    answer(() => Response.json({}, { status: 503, headers: { "retry-after": "5" } }));
    t0 = Date.now();
    expect(await checkSignIn(session, audit, 100)).toBe("unchecked");
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
