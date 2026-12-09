import { config, type Config } from "@/lib/config";
import type { AccessClaims } from "@/lib/session";
import { createSecretRequest, TICKET_TTL_SECONDS } from "./elicit";
import { openSecretRef, SecretError } from "./ref";

/** The params of an `elicitation/create` request with mode "url" (MCP 2025-11-25). */
export type UrlElicitation = { mode: "url"; elicitationId: string; url: string; message: string };

export type RequestSecretResult = { text: string; elicitation: UrlElicitation };

export async function requestSecretTool(
  session: AccessClaims,
  input: { name: string; description?: string },
  cfg: Config = config(),
): Promise<RequestSecretResult> {
  const req = await createSecretRequest(session, input.name, input.description ?? "", cfg);
  const text = [
    `Ask the person to open this link and enter the secret "${input.name}" there (valid for ${TICKET_TTL_SECONDS / 60} minutes):`,
    req.url,
    "",
    "The page seals the value and shows the person a reference starting with gcsecret. that they paste back into the chat.",
    `Use it in a request body or query as { "$secret": "<the pasted reference>" }. You never see the value, and you do not need to.`,
  ].join("\n");
  return { text, elicitation: { mode: "url", elicitationId: req.elicitationId, url: req.url, message: req.message } };
}

export type InspectSecretRefResult = {
  text: string;
  valid: boolean;
  name: string | null;
  expiresAt: string | null;
  reason: "invalid_or_expired" | "other_person_or_org" | null;
};

export async function inspectSecretRefTool(session: AccessClaims, ref: unknown, cfg: Config = config()): Promise<InspectSecretRefResult> {
  const r = await openSecretRef(ref, session, cfg);
  if (r.ok) {
    return {
      text: `The reference holds the secret "${r.name}" and can be used by this person in this org until ${r.expiresAt}.`,
      valid: true,
      name: r.name,
      expiresAt: r.expiresAt,
      reason: null,
    };
  }
  const text =
    r.reason === "other_person_or_org"
      ? "The reference belongs to another person or Genesys Cloud org; it cannot be used in this session. Call request_secret to ask this person."
      : "The reference is invalid or expired. Call request_secret to ask the person again.";
  return { text, valid: false, name: null, expiresAt: null, reason: r.reason };
}

export { SecretError };
