import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import type { Config } from "@/lib/config";
import { seal, unseal } from "@/lib/seal";
import { isAllowedRedirectUri } from "./redirect-uri";

export type ClientRecord = {
  kind: "registered" | "metadata_document";
  clientName: string;
  redirectUris: string[];
  /** For a metadata-document client: the host that published it. */
  documentHost?: string;
};

export const CLIENT_TTL_SECONDS = 365 * 24 * 3600;
export const MAX_REDIRECT_URIS = 5;
const MAX_CLIENT_NAME = 80;

/** Strips control, format and bidi characters, collapses whitespace and caps the length. */
export function cleanClientName(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, MAX_CLIENT_NAME).join("");
}

export type RegistrationResult =
  | { ok: true; clientId: string; clientName: string; redirectUris: string[]; issuedAt: number; expiresAt: number }
  | { ok: false; error: "invalid_redirect_uri" | "invalid_client_metadata"; description: string };

export async function registerClient(cfg: Config, metadata: unknown): Promise<RegistrationResult> {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return { ok: false, error: "invalid_client_metadata", description: "The body must be a JSON object." };
  }
  const m = metadata as Record<string, unknown>;
  const uris = m.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS) {
    return { ok: false, error: "invalid_redirect_uri", description: `Provide between 1 and ${MAX_REDIRECT_URIS} redirect_uris.` };
  }
  for (const uri of uris) {
    if (!isAllowedRedirectUri(uri, cfg.allowedRedirectUris)) {
      return { ok: false, error: "invalid_redirect_uri", description: "A redirect_uri is not allowed on this server." };
    }
  }
  const grantTypes = m.grant_types;
  if (grantTypes !== undefined) {
    if (!Array.isArray(grantTypes) || grantTypes.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
      return { ok: false, error: "invalid_client_metadata", description: "Only authorization_code and refresh_token are supported." };
    }
  }
  const responseTypes = m.response_types;
  if (responseTypes !== undefined) {
    if (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== "code")) {
      return { ok: false, error: "invalid_client_metadata", description: "Only the code response type is supported." };
    }
  }
  if (m.client_name !== undefined && typeof m.client_name !== "string") {
    return { ok: false, error: "invalid_client_metadata", description: "client_name must be a string." };
  }
  const redirectUris = [...new Set(uris as string[])];
  const clientName = cleanClientName(m.client_name) || "Unnamed app";
  const issuedAt = Math.floor(Date.now() / 1000);
  const clientId = await seal(cfg.sealKeys, "client", { redirect_uris: redirectUris, client_name: clientName }, CLIENT_TTL_SECONDS);
  return { ok: true, clientId, clientName, redirectUris, issuedAt, expiresAt: issuedAt + CLIENT_TTL_SECONDS };
}

/**
 * Resolves a client_id to the client it names: an https URL is a Client ID
 * Metadata Document, anything else a sealed registration. Redirect URIs are
 * re-checked against the live allowlist each time, so narrowing the allowlist
 * takes effect for clients that registered before.
 */
export async function resolveClient(cfg: Config, clientId: string): Promise<ClientRecord | null> {
  if (typeof clientId !== "string" || clientId.length === 0) return null;
  if (clientId.startsWith("https://")) return fetchMetadataDocument(cfg, clientId);
  const claims = await unseal<{ redirect_uris?: unknown; client_name?: unknown }>(cfg.sealKeys, "client", clientId);
  if (!claims || !Array.isArray(claims.redirect_uris)) return null;
  const redirectUris = claims.redirect_uris.filter((u): u is string => isAllowedRedirectUri(u, cfg.allowedRedirectUris));
  if (redirectUris.length === 0) return null;
  return { kind: "registered", clientName: cleanClientName(claims.client_name) || "Unnamed app", redirectUris };
}

// ---- Client ID Metadata Documents ------------------------------------------

const DOC_CACHE_MS = 5 * 60 * 1000;
const DOC_FAILURE_CACHE_MS = 30 * 1000;
const DOC_CACHE_MAX = 500;
const DOC_MAX_BYTES = 64 * 1024;
const DOC_TIMEOUT_MS = 5000;

const docCache = new Map<string, { record: ClientRecord | null; expires: number }>();

export function clearMetadataDocumentCache(): void {
  docCache.clear();
}

const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) BLOCKED_V4.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) BLOCKED_V6.addSubnet(net, prefix, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, "ipv4");
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return !BLOCKED_V4.check(mapped[1]!, "ipv4");
    return !BLOCKED_V6.check(address, "ipv6");
  }
  return false;
}

/** The URL a client_id may name: https on 443, a DNS name (no IP literal, no local names), a path, nothing else. */
export function parseMetadataDocumentUrl(clientId: string): URL | null {
  if (clientId.length > 1024) return null;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.href !== clientId || url.protocol !== "https:" || url.port !== "" || url.username || url.password || url.hash) return null;
  if (url.pathname === "/" || /\/\.\.?(\/|$)/.test(url.pathname)) return null;
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || isIP(host) !== 0 || /^[0-9.]+$/.test(host) || !host.includes(".")) return null;
  if (host === "localhost" || /\.(localhost|local|internal|lan|home|arpa|corp|intranet)$/.test(host)) return null;
  return url;
}

async function resolvesToPublicOnly(hostname: string): Promise<boolean> {
  try {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    return addresses.length > 0 && addresses.every((a) => isPublicAddress(a.address));
  } catch {
    return false;
  }
}

async function readCappedBody(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(all);
  } catch {
    return null;
  }
}

async function loadMetadataDocument(cfg: Config, clientId: string): Promise<ClientRecord | null> {
  const url = parseMetadataDocumentUrl(clientId);
  if (!url) return null;
  if (!(await resolvesToPublicOnly(url.hostname))) return null;

  let response: Response;
  try {
    response = await fetch(url.href, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(DOC_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (response.status !== 200) return null;
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") return null;
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > DOC_MAX_BYTES) return null;
  const text = await readCappedBody(response, DOC_MAX_BYTES);
  if (text === null) return null;

  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
  const d = doc as Record<string, unknown>;
  if (d.client_id !== clientId) return null;
  if (d.token_endpoint_auth_method !== undefined && d.token_endpoint_auth_method !== "none") return null;
  if ("client_secret" in d || "client_secret_expires_at" in d) return null;
  if (!Array.isArray(d.redirect_uris) || d.redirect_uris.length === 0 || d.redirect_uris.length > 20) return null;
  const redirectUris = [...new Set(d.redirect_uris.filter((u): u is string => isAllowedRedirectUri(u, cfg.allowedRedirectUris)))];
  if (redirectUris.length === 0) return null;
  return {
    kind: "metadata_document",
    clientName: cleanClientName(d.client_name) || url.hostname,
    redirectUris,
    documentHost: url.hostname,
  };
}

async function fetchMetadataDocument(cfg: Config, clientId: string): Promise<ClientRecord | null> {
  const now = Date.now();
  const hit = docCache.get(clientId);
  if (hit && hit.expires > now) return hit.record;
  const record = await loadMetadataDocument(cfg, clientId);
  if (docCache.size >= DOC_CACHE_MAX) {
    for (const [k, v] of docCache) if (v.expires <= now) docCache.delete(k);
    if (docCache.size >= DOC_CACHE_MAX) docCache.clear();
  }
  docCache.set(clientId, { record, expires: now + (record ? DOC_CACHE_MS : DOC_FAILURE_CACHE_MS) });
  return record;
}
