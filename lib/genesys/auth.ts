import type { Config, GenesysClient } from "@/lib/config";
import type { Region } from "@/lib/regions";

export type GenesysTokens = {
  accessToken: string;
  /** Absent when the OAuth client is not allowed refresh tokens. */
  refreshToken?: string;
  /** Unix seconds. */
  expiresAt: number;
};

export type GenesysIdentity = { userId: string; email: string; orgId: string; orgName: string };

const TIMEOUT_MS = 10_000;

export function genesysClient(cfg: Config, region: Region): GenesysClient {
  const client = cfg.genesysClients.get(region.id);
  if (!client) throw new Error(`No Genesys client for region ${region.id}`);
  return client;
}

function basicAuth(cfg: Config, region: Region): string {
  const client = genesysClient(cfg, region);
  const id = encodeURIComponent(client.id);
  const secret = encodeURIComponent(client.secret);
  return `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`;
}

function isNonEmptyString(v: unknown, max = 8192): v is string {
  return typeof v === "string" && v.length > 0 && v.length <= max;
}

/** Why a token request gave no token: genesys_status_<n>, genesys_timeout, genesys_unreachable or genesys_bad_response. Never holds a token. */
export type TokenResult = { ok: true; tokens: GenesysTokens } | { ok: false; reason: string };

async function tokenRequestResult(cfg: Config, region: Region, body: URLSearchParams): Promise<TokenResult> {
  let response: Response;
  try {
    response = await fetch(`https://${region.loginHost}/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: basicAuth(cfg, region),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    return { ok: false, reason: e instanceof Error && e.name === "TimeoutError" ? "genesys_timeout" : "genesys_unreachable" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return { ok: false, reason: `genesys_status_${response.status}` };
  }
  const bad = { ok: false, reason: "genesys_bad_response" } as const;
  let data: Record<string, unknown>;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    return bad;
  }
  if (!isNonEmptyString(data.access_token)) return bad;
  if (typeof data.token_type === "string" && data.token_type.toLowerCase() !== "bearer") return bad;
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0 ? data.expires_in : 0;
  if (expiresIn <= 0) return bad;
  return {
    ok: true,
    tokens: {
      accessToken: data.access_token,
      refreshToken: isNonEmptyString(data.refresh_token) ? data.refresh_token : undefined,
      expiresAt: Math.floor(Date.now() / 1000) + Math.floor(expiresIn),
    },
  };
}

async function tokenRequest(cfg: Config, region: Region, body: URLSearchParams): Promise<GenesysTokens | null> {
  const r = await tokenRequestResult(cfg, region, body);
  return r.ok ? r.tokens : null;
}

export function exchangeCode(cfg: Config, region: Region, code: string): Promise<GenesysTokens | null> {
  return tokenRequest(
    cfg,
    region,
    new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: `${cfg.publicUrl}/oauth/callback` }),
  );
}

export function refreshTokens(cfg: Config, region: Region, refreshToken: string): Promise<GenesysTokens | null> {
  return tokenRequest(cfg, region, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }));
}

/** refreshTokens, saying why when it fails. */
export function refreshTokensResult(cfg: Config, region: Region, refreshToken: string): Promise<TokenResult> {
  return tokenRequestResult(cfg, region, new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }));
}

async function apiGet(region: Region, accessToken: string, path: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch(`https://${region.apiHost}${path}`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const data = (await response.json()) as unknown;
    return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function fetchIdentity(region: Region, accessToken: string): Promise<GenesysIdentity | null> {
  const [user, org] = await Promise.all([
    apiGet(region, accessToken, "/api/v2/users/me"),
    apiGet(region, accessToken, "/api/v2/organizations/me"),
  ]);
  if (!user || !org) return null;
  if (!isNonEmptyString(user.id, 128) || !isNonEmptyString(user.email, 320) || !isNonEmptyString(org.id, 128)) return null;
  if (user.state !== undefined && user.state !== "active") return null;
  return {
    userId: user.id,
    email: user.email.trim().toLowerCase(),
    orgId: org.id,
    orgName: typeof org.name === "string" ? org.name.slice(0, 200) : "",
  };
}

/** Max orgs that trust the home org collected at one sign-in; each costs a redirect and a token in the session. */
export const MAX_TRUSTED_ORGS = 20;

export type OrgRef = { id: string; name: string };

/** The orgs that trust this person (Genesys authorized organizations), enabled ones only, home org left out. */
export async function fetchTrustedOrgs(region: Region, accessToken: string, homeOrgId: string): Promise<OrgRef[]> {
  const me = await apiGet(region, accessToken, "/api/v2/users/me?expand=trustors");
  const list = Array.isArray(me?.trustors) ? (me.trustors as unknown[]) : [];
  const seen = new Set<string>([homeOrgId]);
  const out: OrgRef[] = [];
  for (const t of list) {
    if (!t || typeof t !== "object") continue;
    const entry = t as Record<string, unknown>;
    if (entry.enabled === false) continue;
    const org = (entry.organization && typeof entry.organization === "object" ? entry.organization : {}) as Record<string, unknown>;
    const id = isNonEmptyString(org.id, 128) ? org.id : isNonEmptyString(entry.id, 128) ? entry.id : null;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: typeof org.name === "string" ? org.name.slice(0, 200) : id });
    if (out.length === MAX_TRUSTED_ORGS) break;
  }
  return out;
}

/** The org a token acts in. Enough for a trusted org, where the person is a trustee rather than a member. */
export async function fetchOrg(region: Region, accessToken: string): Promise<OrgRef | null> {
  const org = await apiGet(region, accessToken, "/api/v2/organizations/me");
  if (!org || !isNonEmptyString(org.id, 128)) return null;
  return { id: org.id, name: typeof org.name === "string" ? org.name.slice(0, 200) : org.id };
}

/**
 * The person's home org, when the token acts somewhere else: a Genesys login lands in
 * whichever org the browser session is in, which for a partner can be a customer org.
 * Null when the token acts in its home org or Genesys does not say.
 */
export async function fetchHomeOrgIfElsewhere(region: Region, accessToken: string): Promise<OrgRef | null> {
  const info = await apiGet(region, accessToken, "/api/v2/tokens/me");
  const at = info?.organization as Record<string, unknown> | undefined;
  const home = info?.homeOrganization as Record<string, unknown> | undefined;
  if (!home || !isNonEmptyString(home.id, 128) || !at || !isNonEmptyString(at.id, 128) || home.id === at.id) return null;
  return { id: home.id, name: typeof home.name === "string" ? home.name.slice(0, 200) : home.id };
}

/** Best effort: never throws, never reports why. */
export async function revokeToken(region: Region, accessToken: string): Promise<void> {
  try {
    const response = await fetch(`https://${region.apiHost}/api/v2/tokens/me`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${accessToken}` },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
  } catch {
    // best effort
  }
}
