import { config, type Config } from "@/lib/config";
import { seal, unseal } from "@/lib/seal";
import type { AccessClaims } from "@/lib/session";
import { assertSecretName, SecretError } from "./ref";

export const TICKET_TTL_SECONDS = 600;
export const DESCRIPTION_MAX = 300;
export const ENTER_PATH = "/secrets/enter";

/** What the link carries, sealed: who asked, for which org, for which secret. */
export type SecretTicket = {
  sub: string;
  orgId: string;
  orgName: string;
  email: string;
  region: string;
  name: string;
  description: string;
  elicitationId: string;
};

export type SecretRequest = { elicitationId: string; url: string; message: string };

export function cleanDescription(description: unknown): string {
  if (description === undefined || description === null) return "";
  if (typeof description !== "string") throw new SecretError("The description must be text.");
  // Control and bidi characters could disguise what the page asks for.
  const clean = description.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
  if (clean.length > DESCRIPTION_MAX) throw new SecretError(`The description is at most ${DESCRIPTION_MAX} characters.`);
  return clean;
}

export async function createSecretRequest(session: AccessClaims, name: string, description: string, cfg: Config = config()): Promise<SecretRequest> {
  assertSecretName(name);
  const ticket: SecretTicket = {
    sub: session.sub,
    orgId: session.orgId,
    orgName: session.orgName,
    email: session.email,
    region: session.region,
    name,
    description: cleanDescription(description),
    elicitationId: crypto.randomUUID(),
  };
  const sealed = await seal(cfg.sealKeys, "secret-ticket", ticket, TICKET_TTL_SECONDS);
  const url = `${cfg.publicUrl}${ENTER_PATH}?t=${encodeURIComponent(sealed)}`;
  const message = `Enter the secret "${name}" for the Genesys Cloud org "${session.orgName}" on this page. The value goes to the MCP server only; the assistant never sees it. The page then shows a sealed reference to paste back into the chat. The link works for ${TICKET_TTL_SECONDS / 60} minutes.`;
  return { elicitationId: ticket.elicitationId, url, message };
}

export async function readTicket(token: string, cfg: Config = config()): Promise<(SecretTicket & { exp: number }) | null> {
  const t = await unseal<SecretTicket>(cfg.sealKeys, "secret-ticket", token);
  if (!t) return null;
  const strings = [t.sub, t.orgId, t.orgName, t.email, t.region, t.name, t.description, t.elicitationId];
  if (strings.some((s) => typeof s !== "string")) return null;
  return t;
}
