import { config, isAllowedIdentity, type Config } from "@/lib/config";
import { unseal } from "@/lib/seal";
import type { AccessClaims, Identity, RefreshClaims, TrustedOrgAccess, TrustedOrgRefresh } from "@/lib/session";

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

const MAX_ORGS_IN_TOKEN = 32;

const isToken = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** The trusted-org list of a token; null when it is malformed, so the whole token is refused. */
function pickOrgs<T>(value: unknown, pick: (r: Record<string, unknown>, ref: { id: string; name: string }) => T | null): T[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_ORGS_IN_TOKEN) return null;
  const out: T[] = [];
  for (const o of value) {
    if (!o || typeof o !== "object") return null;
    const r = o as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id || typeof r.name !== "string") return null;
    const org = pick(r, { id: r.id, name: r.name });
    if (!org) return null;
    out.push(org);
  }
  return out;
}

const accessOrg = (r: Record<string, unknown>, ref: { id: string; name: string }): TrustedOrgAccess | null => (isToken(r.gat) ? { ...ref, gat: r.gat } : null);

/** gat and gatExp come together; grt may be missing, but not both. */
function refreshOrg(r: Record<string, unknown>, ref: { id: string; name: string }): TrustedOrgRefresh | null {
  const hasGat = r.gat !== undefined || r.gatExp !== undefined;
  if (hasGat && (!isToken(r.gat) || typeof r.gatExp !== "number" || !Number.isFinite(r.gatExp))) return null;
  if (r.grt !== undefined && !isToken(r.grt)) return null;
  if (!hasGat && r.grt === undefined) return null;
  return {
    ...ref,
    ...(hasGat ? { gat: r.gat as string, gatExp: r.gatExp as number } : {}),
    ...(r.grt !== undefined ? { grt: r.grt as string } : {}),
  };
}

export async function readAccessToken(cfg: Config, token: string): Promise<AccessClaims | null> {
  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "access", token);
  if (!claims || typeof claims.gat !== "string" || !claims.gat) return null;
  const identity = pickIdentity(claims);
  if (!identity || !identityStillAllowed(cfg, identity)) return null;
  const orgs: TrustedOrgAccess[] | null = pickOrgs(claims.orgs, accessOrg);
  if (!orgs) return null;
  return { ...identity, gat: claims.gat, ...(orgs.length ? { orgs } : {}) };
}

export async function readRefreshToken(cfg: Config, token: string): Promise<RefreshClaims | null> {
  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "refresh", token);
  if (!claims || typeof claims.grt !== "string" || !claims.grt || typeof claims.sat !== "number") return null;
  const identity = pickIdentity(claims);
  if (!identity || !identityStillAllowed(cfg, identity)) return null;
  const orgs: TrustedOrgRefresh[] | null = pickOrgs(claims.orgs, refreshOrg);
  if (!orgs) return null;
  return { ...identity, grt: claims.grt, sat: claims.sat, ...(orgs.length ? { orgs } : {}) };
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
