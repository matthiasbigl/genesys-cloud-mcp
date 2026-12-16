import { describe, expect, it } from "vitest";
import type { CallLogEntry } from "@/lib/genesys/request";
import { runNotes, signInRejected, TRUST_UPLOAD_HINT } from "@/lib/mcp/notes";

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
