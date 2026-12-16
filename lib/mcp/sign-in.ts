import { pathWords } from "@/lib/catalog";
import { type AuditContext, createGenesysRequester } from "@/lib/genesys/request";
import type { AccessClaims } from "@/lib/session";
import { matchOperation } from "./execute";

/** How long whoami and orgs wait for Genesys to confirm a sign-in, retries included: well inside the route's 60 s. */
export const SIGN_IN_CHECK_MS = 15_000;

/** accepted: Genesys took the token (any answer below 500 but 401). unchecked: a 5xx, no answer, or no answer in time. */
export type SignIn = "accepted" | "rejected" | "unchecked";

/** One GET /api/v2/tokens/me with the org's token, which leaves the token's idle timeout as it was. */
export async function checkSignIn(s: AccessClaims, audit: AuditContext, timeoutMs = SIGN_IN_CHECK_MS): Promise<SignIn> {
  const requester = createGenesysRequester({
    session: s,
    mode: "read",
    matchOperation,
    pathWords: pathWords(),
    audit: { context: audit },
    signal: AbortSignal.timeout(timeoutMs),
  });
  try {
    const { status } = await requester.request({ method: "GET", path: "/api/v2/tokens/me", query: { preserveIdleTTL: true } });
    if (status === 401) return "rejected";
    return status < 500 ? "accepted" : "unchecked";
  } catch {
    return "unchecked";
  }
}
