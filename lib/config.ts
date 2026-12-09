import { REGIONS, findRegion, type Region } from "./regions";

export type Config = {
  publicUrl: string;
  genesysClientId: string;
  genesysClientSecret: string;
  sealKeys: Uint8Array[];
  allowedEmails: ReadonlySet<string>;
  allowedOrgIds: ReadonlySet<string> | null;
  regions: readonly Region[];
  defaultRegion: Region;
  allowedRedirectUris: readonly string[];
  writesEnabled: boolean;
};

export class ConfigError extends Error {}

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

  const publicUrl = new URL(required("PUBLIC_URL"));
  const isLocal = publicUrl.hostname === "localhost" || publicUrl.hostname === "127.0.0.1";
  if (publicUrl.protocol !== "https:" && !isLocal) throw new ConfigError("PUBLIC_URL must use https");

  const allowedEmails = new Set(list(env.ALLOWED_EMAILS).map((e) => e.toLowerCase()));
  if (allowedEmails.size === 0) throw new ConfigError("ALLOWED_EMAILS is empty: nobody could sign in");

  const orgIds = list(env.ALLOWED_ORG_IDS);
  const regionIds = list(env.ALLOWED_REGIONS);
  const regions = regionIds.length
    ? regionIds.map((id) => findRegion(id) ?? (() => { throw new ConfigError(`Unknown region ${id}`); })())
    : REGIONS;
  const defaultRegion = findRegion(env.DEFAULT_REGION?.trim() || "mypurecloud.de");
  if (!defaultRegion || !regions.includes(defaultRegion)) throw new ConfigError("DEFAULT_REGION is not one of the allowed regions");

  const sealKeys = [decodeKey("SEAL_KEY", required("SEAL_KEY"))];
  if (env.SEAL_KEY_PREVIOUS?.trim()) sealKeys.push(decodeKey("SEAL_KEY_PREVIOUS", env.SEAL_KEY_PREVIOUS.trim()));

  const redirects = list(env.ALLOWED_REDIRECT_URIS);

  return {
    publicUrl: publicUrl.origin,
    genesysClientId: required("GENESYS_CLIENT_ID"),
    genesysClientSecret: required("GENESYS_CLIENT_SECRET"),
    sealKeys,
    allowedEmails,
    allowedOrgIds: orgIds.length ? new Set(orgIds) : null,
    regions,
    defaultRegion,
    allowedRedirectUris: redirects.length ? redirects : DEFAULT_REDIRECTS,
    writesEnabled: (env.ENABLE_WRITES ?? "true").trim().toLowerCase() !== "false",
  };
}

let cached: Config | undefined;

export function config(): Config {
  cached ??= loadConfig();
  return cached;
}

export function isAllowedIdentity(cfg: Config, email: string, orgId: string): boolean {
  if (!cfg.allowedEmails.has(email.trim().toLowerCase())) return false;
  return cfg.allowedOrgIds === null || cfg.allowedOrgIds.has(orgId);
}
