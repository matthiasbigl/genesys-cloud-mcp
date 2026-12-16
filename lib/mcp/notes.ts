import type { CallLogEntry } from "@/lib/genesys/request";

/** What a 401 from Genesys means for the person: the org's Genesys token expired or was revoked. */
export function signInRejected(orgName: string): string {
  return `Genesys rejected the sign-in for org ${orgName} (expired or revoked). Reconnect the connector to sign in again.`;
}

/** When whoami or orgs could not get an answer from Genesys about the sign-in. */
export function signInUnchecked(orgName: string): string {
  return `Could not check whether Genesys still accepts the sign-in for org ${orgName}: it did not answer in time, or answered with a server error.`;
}

export const TRUST_UPLOAD_HINT =
  "Through org trust you may only have group-level access; uploads need user-level permissions in the customer org. " +
  "Ask the customer org's admin to grant them to the trustee user.";

/** Calls that carry the person's Genesys token; signed URLs carry none, so their 401 means something else. */
const withToken = (c: CallLogEntry) => c.operationId !== "fetchSigned" && c.operationId !== "transfer";

/** One line per thing the run's answers say that the raw status does not: an expired sign-in, an upload refused through org trust. */
export function runNotes(calls: readonly CallLogEntry[], org: { name: string; customer: boolean }): string[] {
  const notes: string[] = [];
  if (calls.some((c) => withToken(c) && c.status === 401)) notes.push(signInRejected(org.name));
  if (org.customer && calls.some((c) => withToken(c) && c.code === "upload.permissions")) notes.push(TRUST_UPLOAD_HINT);
  return notes;
}
