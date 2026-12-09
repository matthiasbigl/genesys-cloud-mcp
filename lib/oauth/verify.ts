import { config, isAllowedIdentity, type Config } from "@/lib/config";
import { unseal } from "@/lib/seal";
import type { AccessClaims, Identity, RefreshClaims } from "@/lib/session";

const IDENTITY_FIELDS = ["sub", "email", "orgId", "orgName", "region", "clientId"] as const;

function pickIdentity(claims: Record<string, unknown>): Identity | null {
  for (const f of IDENTITY_FIELDS) if (typeof claims[f] !== "string") return null;
  return {
    sub: claims.sub as string,
    email: claims.email as string,
    orgId: claims.orgId as string,
    orgName: claims.orgName as string,
    region: claims.region as string,
    clientId: claims.clientId as string,
  };
}

/** Whether a sealed identity may still act: on the live allowlist and in an allowed region. */
export function identityStillAllowed(cfg: Config, identity: Identity): boolean {
  return isAllowedIdentity(cfg, identity.email, identity.orgId) && cfg.regions.some((r) => r.id === identity.region);
}

export async function readAccessToken(cfg: Config, token: string): Promise<AccessClaims | null> {
  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "access", token);
  if (!claims || typeof claims.gat !== "string" || !claims.gat) return null;
  const identity = pickIdentity(claims);
  if (!identity || !identityStillAllowed(cfg, identity)) return null;
  return { ...identity, gat: claims.gat };
}

export async function readRefreshToken(cfg: Config, token: string): Promise<RefreshClaims | null> {
  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "refresh", token);
  if (!claims || typeof claims.grt !== "string" || !claims.grt || typeof claims.sat !== "number") return null;
  const identity = pickIdentity(claims);
  if (!identity || !identityStillAllowed(cfg, identity)) return null;
  return { ...identity, grt: claims.grt, sat: claims.sat };
}

/**
 * The bearer check of the MCP route. Re-checks the allowlist on every call, so
 * removing an email or org from the configuration locks that person out at once.
 */
export async function verifyAccessToken(token: string): Promise<AccessClaims | null> {
  try {
    return await readAccessToken(config(), token);
  } catch {
    return null;
  }
}

export { pickIdentity };
