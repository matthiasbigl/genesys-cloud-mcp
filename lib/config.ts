import { hkdfSync } from "node:crypto";
import { REGIONS, findRegion, type Region } from "./regions";

export type Config = {
  publicUrl: string;
  /** The Genesys OAuth client per region id. A client is regional, so a region without one cannot be offered. */
  genesysClients: ReadonlyMap<string, GenesysClient>;
  sealKeys: Uint8Array[];
  allowedEmails: ReadonlySet<string>;
  allowedOrgIds: ReadonlySet<string> | null;
  regions: readonly Region[];
  defaultRegion: Region;
  allowedRedirectUris: readonly string[];
  writesEnabled: boolean;
  /** Collect tokens for the orgs that trust the person's home org at sign-in (TRUSTED_ORGS, default on). */
  trustedOrgs: boolean;
  /** Lifetime of a sealed secret reference (SECRET_TTL_SECONDS). */
  secretTtlSeconds: number;
  /** Write prefixes refused on top of the built-in denylist (WRITE_DENY_EXTRA). */
  writeDenyExtra: readonly string[];
  /** The most bytes genesys.transfer moves in one call (TRANSFER_MAX_MB). */
  transferMaxBytes: number;
};

const SECRET_TTL_DEFAULT = 24 * 3600;
const SECRET_TTL_MAX = 30 * 24 * 3600;

function secretTtl(raw: string | undefined): number {
  const ttl = raw?.trim() ? Number(raw.trim()) : SECRET_TTL_DEFAULT;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > SECRET_TTL_MAX) {
    throw new ConfigError(`SECRET_TTL_SECONDS must be a whole number of seconds from 60 to ${SECRET_TTL_MAX}`);
  }
  return ttl;
}

export class ConfigError extends Error {}

const TRANSFER_MAX_MB_DEFAULT = 50;
const TRANSFER_MAX_MB_LIMIT = 500;

function transferMaxBytes(raw: string | undefined): number {
  const mb = raw?.trim() ? Number(raw.trim()) : TRANSFER_MAX_MB_DEFAULT;
  if (!Number.isInteger(mb) || mb < 1 || mb > TRANSFER_MAX_MB_LIMIT) {
    throw new ConfigError(`TRANSFER_MAX_MB must be a whole number of megabytes from 1 to ${TRANSFER_MAX_MB_LIMIT}`);
  }
  return mb * 1024 * 1024;
}

function denyExtra(raw: string | undefined): string[] {
  const prefixes = list(raw);
  for (const p of prefixes) {
    if (!/^\/(api|uploads)\/v2\/[^?#]*$/.test(p)) throw new ConfigError(`WRITE_DENY_EXTRA: ${p} must start with /api/v2/ or /uploads/v2/`);
  }
  return prefixes.map((p) => p.toLowerCase());
}

export type GenesysClient = { id: string; secret: string };

/** GENESYS_CLIENT_ID__MYPURECLOUD_COM names the client of region mypurecloud.com. */
export function regionEnvSuffix(regionId: string): string {
  return regionId.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

const DEFAULT_REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "http://localhost:",
  "http://127.0.0.1:",
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "cursor://anysphere.cursor-retrieval/oauth/",
];

function list(value: string | undefined): string[] {
  return (value ?? "").split(/[,\s]+/).map((v) => v.trim()).filter(Boolean);
}

function deriveSealKey(clientSecret: string): Uint8Array {
  return new Uint8Array(hkdfSync("sha256", clientSecret, "genesys-cloud-mcp", "seal-key v1", 32));
}

function decodeKey(name: string, value: string): Uint8Array {
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length < 32) throw new ConfigError(`${name} must be at least 32 random bytes, base64url encoded`);
  return new Uint8Array(bytes);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const required = (name: string): string => {
    const v = env[name]?.trim();
    if (!v) throw new ConfigError(`${name} is not set`);
    return v;
  };

  // On Vercel the production domain is known without being set by hand.
  const vercelHost = env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const publicUrlRaw = env.PUBLIC_URL?.trim() || (vercelHost ? `https://${vercelHost}` : "");
  if (!publicUrlRaw) throw new ConfigError("PUBLIC_URL is not set");
  let publicUrl: URL;
  try {
    publicUrl = new URL(publicUrlRaw);
  } catch {
    throw new ConfigError("PUBLIC_URL is not a URL");
  }
  const isLocal = publicUrl.hostname === "localhost" || publicUrl.hostname === "127.0.0.1";
  if (publicUrl.protocol !== "https:" && !isLocal) throw new ConfigError("PUBLIC_URL must use https");

  const allowedEmails = new Set(list(env.ALLOWED_EMAILS).map((e) => e.toLowerCase()));
  if (allowedEmails.size === 0) throw new ConfigError("ALLOWED_EMAILS is empty: nobody could sign in");

  // Empty is valid: no org may sign in yet. The first sign-in shows the org id to add.
  const orgIds = list(env.ALLOWED_ORG_IDS);
  const defaultRegion = findRegion(env.DEFAULT_REGION?.trim() || "mypurecloud.de");
  if (!defaultRegion) throw new ConfigError("DEFAULT_REGION is not a known Genesys Cloud region");

  const genesysClients = new Map<string, GenesysClient>();
  genesysClients.set(defaultRegion.id, { id: required("GENESYS_CLIENT_ID"), secret: required("GENESYS_CLIENT_SECRET") });
  for (const region of REGIONS) {
    if (region === defaultRegion) continue;
    const suffix = regionEnvSuffix(region.id);
    const id = env[`GENESYS_CLIENT_ID__${suffix}`]?.trim();
    const secret = env[`GENESYS_CLIENT_SECRET__${suffix}`]?.trim();
    if (!id && !secret) continue;
    if (!id || !secret) throw new ConfigError(`Set both GENESYS_CLIENT_ID__${suffix} and GENESYS_CLIENT_SECRET__${suffix}`);
    genesysClients.set(region.id, { id, secret });
  }

  const regionIds = list(env.ALLOWED_REGIONS);
  for (const id of regionIds) {
    if (!findRegion(id)) throw new ConfigError(`Unknown region ${id}`);
    if (!genesysClients.has(id)) throw new ConfigError(`ALLOWED_REGIONS has ${id}, but no Genesys client is set for it (GENESYS_CLIENT_ID__${regionEnvSuffix(id)})`);
  }
  const regions = REGIONS.filter((r) => genesysClients.has(r.id) && (regionIds.length === 0 || regionIds.includes(r.id)));
  if (!regions.includes(defaultRegion)) throw new ConfigError("DEFAULT_REGION must be one of ALLOWED_REGIONS");

  // Without SEAL_KEY the sealing key is derived from the default region's client secret:
  // one secret fewer to set, and rotating that secret signs everyone out.
  const sealKeys = [
    env.SEAL_KEY?.trim()
      ? decodeKey("SEAL_KEY", env.SEAL_KEY.trim())
      : deriveSealKey(genesysClients.get(defaultRegion.id)!.secret),
  ];
  if (env.SEAL_KEY_PREVIOUS?.trim()) sealKeys.push(decodeKey("SEAL_KEY_PREVIOUS", env.SEAL_KEY_PREVIOUS.trim()));

  const redirects = list(env.ALLOWED_REDIRECT_URIS);

  return {
    publicUrl: publicUrl.origin,
    genesysClients,
    sealKeys,
    allowedEmails,
    allowedOrgIds: orgIds.includes("*") ? null : new Set(orgIds),
    regions,
    defaultRegion,
    allowedRedirectUris: redirects.length ? redirects : DEFAULT_REDIRECTS,
    writesEnabled: (env.ENABLE_WRITES ?? "true").trim().toLowerCase() !== "false",
    trustedOrgs: !/^(off|false|0|no)$/i.test((env.TRUSTED_ORGS ?? "").trim()),
    secretTtlSeconds: secretTtl(env.SECRET_TTL_SECONDS),
    writeDenyExtra: denyExtra(env.WRITE_DENY_EXTRA),
    transferMaxBytes: transferMaxBytes(env.TRANSFER_MAX_MB),
  };
}

let cached: Config | undefined;

export function config(): Config {
  cached ??= loadConfig();
  return cached;
}

export function resetConfigCache(): void {
  cached = undefined;
}

export function isAllowedIdentity(cfg: Config, email: string, orgId: string): boolean {
  // ASCII only: Unicode lowercasing folds look-alikes (the Kelvin sign becomes "k").
  if (!/^[\x21-\x7e]+$/.test(email.trim())) return false;
  if (!cfg.allowedEmails.has(email.trim().replace(/[A-Z]/g, (c) => c.toLowerCase()))) return false;
  return cfg.allowedOrgIds === null || cfg.allowedOrgIds.has(orgId);
}
