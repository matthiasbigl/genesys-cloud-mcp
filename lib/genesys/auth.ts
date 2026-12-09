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

async function tokenRequest(cfg: Config, region: Region, body: URLSearchParams): Promise<GenesysTokens | null> {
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
  } catch {
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  let data: Record<string, unknown>;
  try {
    data = (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!isNonEmptyString(data.access_token)) return null;
  if (typeof data.token_type === "string" && data.token_type.toLowerCase() !== "bearer") return null;
  const expiresIn = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0 ? data.expires_in : 0;
  if (expiresIn <= 0) return null;
  return {
    accessToken: data.access_token,
    refreshToken: isNonEmptyString(data.refresh_token) ? data.refresh_token : undefined,
    expiresAt: Math.floor(Date.now() / 1000) + Math.floor(expiresIn),
  };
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
