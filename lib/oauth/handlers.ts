import { config, isAllowedIdentity, type Config } from "@/lib/config";
import { exchangeCode, fetchIdentity, genesysClient, refreshTokens, revokeToken } from "@/lib/genesys/auth";
import type { Region } from "@/lib/regions";
import { seal, unseal } from "@/lib/seal";
import type { AccessClaims, Identity, RefreshClaims } from "@/lib/session";
import { registerClient, resolveClient, type ClientRecord } from "./clients";
import { clientRef, PKCE_CHALLENGE, pkceMatches, randomToken, safeEqual, sha256 } from "./crypto";
import {
  CLEAR_CSRF_COOKIE,
  CORS,
  CSRF_COOKIE,
  csrfCookie,
  errorPage,
  escapeHtml,
  htmlPage,
  json,
  oauthError,
  readCookie,
  readForm,
  readJson,
  redirect,
  singleParams,
} from "./http";
import { resourceUrl } from "./metadata";
import { describeRedirect, formActionSource, withParams } from "./redirect-uri";
import { consumeOnce } from "./replay";
import { identityStillAllowed, pickIdentity, readRefreshToken } from "./verify";

const STATE_TTL_SECONDS = 600;
const CODE_TTL_SECONDS = 60;
const ACCESS_TTL_MAX_SECONDS = 3600;
/** A sign-in lasts at most this long, however often it is refreshed. */
const SESSION_MAX_SECONDS = 30 * 24 * 3600;
const MAX_CLIENT_STATE = 1024;

/** The authorize request as it travels through consent and the Genesys login. */
type Pending = {
  cid: string;
  redirect_uri: string;
  cs: string | null;
  code_challenge: string;
  nonce: string;
};
type ConsentState = Pending & { stage: "consent" };
type LoginState = Pending & { stage: "login"; region: string };

type CodeClaims = Identity & {
  gat: string;
  gatExp: number;
  grt: string | null;
  redirect_uri: string;
  code_challenge: string;
};

function guard(handler: (cfg: Config) => Promise<Response>, onError: () => Response): Promise<Response> {
  let cfg: Config;
  try {
    cfg = config();
  } catch {
    return Promise.resolve(onError());
  }
  return handler(cfg).catch(() => onError());
}

const pageFailure = () => errorPage("Something went wrong on the server.", 500);

function clientRedirect(cfg: Config, p: Pending, params: Record<string, string | null>, setCookie?: string, status: 302 | 303 = 302): Response {
  return redirect(withParams(p.redirect_uri, { ...params, state: p.cs, iss: cfg.publicUrl }), status, setCookie);
}

function findRegion(cfg: Config, id: unknown): Region | undefined {
  return typeof id === "string" ? cfg.regions.find((r) => r.id === id) : undefined;
}

function pendingOf(claims: Record<string, unknown>): Pending | null {
  const { cid, redirect_uri, cs, code_challenge, nonce } = claims;
  if (typeof cid !== "string" || typeof redirect_uri !== "string" || typeof code_challenge !== "string" || typeof nonce !== "string") return null;
  if (cs !== null && typeof cs !== "string") return null;
  return { cid, redirect_uri, cs, code_challenge, nonce };
}

/** Unseals a state blob and checks it belongs to this browser through the CSRF cookie. */
async function readBoundState(cfg: Config, request: Request, sealed: string | undefined, stage: "consent" | "login") {
  if (!sealed) return null;
  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "state", sealed);
  if (!claims || claims.stage !== stage) return null;
  const pending = pendingOf(claims);
  if (!pending) return null;
  const cookie = readCookie(request, CSRF_COOKIE);
  if (!cookie || !safeEqual(cookie, pending.nonce)) return null;
  return { pending, claims };
}

// ---- POST /oauth/register ----------------------------------------------------

export function handleRegister(request: Request): Promise<Response> {
  return guard(async (cfg) => {
    const body = await readJson(request);
    if (body === undefined) return oauthError("invalid_client_metadata", "Send the client metadata as a JSON object.", 400, CORS);
    const result = await registerClient(cfg, body);
    if (!result.ok) return oauthError(result.error, result.description, 400, CORS);
    return json(
      {
        client_id: result.clientId,
        client_id_issued_at: result.issuedAt,
        client_secret_expires_at: 0,
        client_name: result.clientName,
        redirect_uris: result.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
      CORS,
    );
  }, () => oauthError("server_error", "The server could not process the request.", 500, CORS));
}

// ---- GET /oauth/authorize ----------------------------------------------------

function consentPage(cfg: Config, client: ClientRecord, redirectUri: string, sealedState: string, nonce: string): Response {
  const options = cfg.regions
    .map((r) => `<option value="${escapeHtml(r.id)}"${r === cfg.defaultRegion ? " selected" : ""}>${escapeHtml(r.label)} (${escapeHtml(r.id)})</option>`)
    .join("");
  const publisher = client.documentHost
    ? `published by <strong>${escapeHtml(client.documentHost)}</strong>`
    : `<span class="muted">registered itself; the name is its own claim</span>`;
  const body =
    `<h1>Connect to Genesys Cloud</h1>` +
    `<p class="lede">An app wants to work in Genesys Cloud as you, with the permissions your Genesys login has in the org you pick.</p>` +
    `<dl><dt>App</dt><dd>${escapeHtml(client.clientName)}<br>${publisher}</dd>` +
    `<dt>Returns to</dt><dd>${escapeHtml(describeRedirect(redirectUri))}</dd></dl>` +
    `<form method="post" action="/oauth/authorize">` +
    `<input type="hidden" name="state" value="${escapeHtml(sealedState)}">` +
    `<label for="region">Region</label><select id="region" name="region">${options}</select>` +
    `<p class="muted" style="margin-top:8px">Next you sign in to Genesys Cloud and pick the org.</p>` +
    `<p class="note">Allow only if you started this connection yourself just now.</p>` +
    `<div class="actions"><button type="submit" name="action" value="deny">Deny</button>` +
    `<button type="submit" name="action" value="allow" class="primary">Allow and sign in</button></div></form>`;
  const formAction = [...new Set([...cfg.regions.map((r) => `https://${r.loginHost}`), formActionSource(redirectUri)])];
  return htmlPage("Connect to Genesys Cloud", body, { formAction, setCookie: csrfCookie(nonce, STATE_TTL_SECONDS) });
}

export function handleAuthorizeGet(request: Request): Promise<Response> {
  return guard(async (cfg) => {
    const params = singleParams(new URL(request.url).searchParams, [
      "response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource",
    ] as const);
    if (!params) return errorPage("The request repeats a parameter.");
    if (!params.client_id) return errorPage("The request names no app (client_id).");
    const client = await resolveClient(cfg, params.client_id);
    if (!client) return errorPage("The app is not registered here, or its registration is not valid.");

    let redirectUri = params.redirect_uri;
    if (redirectUri === undefined && client.redirectUris.length === 1) redirectUri = client.redirectUris[0];
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) return errorPage("The app asked to return to an address it did not register.");
    if (params.state !== undefined && params.state.length > MAX_CLIENT_STATE) return errorPage("The request is too large.");

    const pending: Pending = {
      cid: clientRef(params.client_id),
      redirect_uri: redirectUri,
      cs: params.state ?? null,
      code_challenge: params.code_challenge ?? "",
      nonce: randomToken(),
    };
    if (params.response_type !== "code") return clientRedirect(cfg, pending, { error: "unsupported_response_type" });
    if (!params.code_challenge || !PKCE_CHALLENGE.test(params.code_challenge) || params.code_challenge_method !== "S256") {
      return clientRedirect(cfg, pending, { error: "invalid_request", error_description: "PKCE with S256 is required." });
    }
    if (params.resource !== undefined && params.resource !== resourceUrl(cfg)) {
      return clientRedirect(cfg, pending, { error: "invalid_target" });
    }

    const sealed = await seal(cfg.sealKeys, "state", { ...pending, stage: "consent" } satisfies ConsentState, STATE_TTL_SECONDS);
    return consentPage(cfg, client, redirectUri, sealed, pending.nonce);
  }, pageFailure);
}

// ---- POST /oauth/authorize (consent submit) ----------------------------------

export function handleAuthorizePost(request: Request): Promise<Response> {
  return guard(async (cfg) => {
    const site = request.headers.get("sec-fetch-site");
    if (site !== null && site !== "same-origin") return errorPage("This form can only be sent from this site.", 403);
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== "null" && origin !== cfg.publicUrl) return errorPage("This form can only be sent from this site.", 403);

    const form = await readForm(request);
    const params = form && singleParams(form, ["state", "action", "region"] as const);
    if (!params) return errorPage("The form was not valid.");
    const bound = await readBoundState(cfg, request, params.state, "consent");
    if (!bound) return errorPage("This sign-in page expired or was opened in another browser. Start again from your app.", 400);
    const { pending } = bound;

    if (params.action === "deny") return clientRedirect(cfg, pending, { error: "access_denied" }, CLEAR_CSRF_COOKIE, 303);
    if (params.action !== "allow") return errorPage("The form was not valid.");
    const region = findRegion(cfg, params.region);
    if (!region) return errorPage("That region is not available on this server.");

    const login: LoginState = { ...pending, stage: "login", region: region.id };
    const sealed = await seal(cfg.sealKeys, "state", login, STATE_TTL_SECONDS);
    const target = new URL(`https://${region.loginHost}/oauth/authorize`);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("client_id", genesysClient(cfg, region).id);
    target.searchParams.set("redirect_uri", `${cfg.publicUrl}/oauth/callback`);
    target.searchParams.set("state", sealed);
    return redirect(target.href, 303, csrfCookie(pending.nonce, STATE_TTL_SECONDS));
  }, pageFailure);
}

// ---- GET /oauth/callback -----------------------------------------------------

export function handleCallback(request: Request): Promise<Response> {
  return guard(async (cfg) => {
    const params = singleParams(new URL(request.url).searchParams, ["code", "state", "error"] as const);
    if (!params) return errorPage("The sign-in response was not valid.", 400, CLEAR_CSRF_COOKIE);
    const bound = await readBoundState(cfg, request, params.state, "login");
    if (!bound) return errorPage("This sign-in expired or was started in another browser. Start again from your app.", 400, CLEAR_CSRF_COOKIE);
    const { pending, claims } = bound;
    const region = findRegion(cfg, claims.region);
    if (!region) return errorPage("That region is not available on this server.", 400, CLEAR_CSRF_COOKIE);

    if (params.error !== undefined || !params.code) return clientRedirect(cfg, pending, { error: "access_denied" }, CLEAR_CSRF_COOKIE);
    if (params.code.length > 4096) return clientRedirect(cfg, pending, { error: "access_denied" }, CLEAR_CSRF_COOKIE);

    const tokens = await exchangeCode(cfg, region, params.code);
    if (!tokens) return clientRedirect(cfg, pending, { error: "server_error" }, CLEAR_CSRF_COOKIE);
    const who = await fetchIdentity(region, tokens.accessToken);
    if (!who) {
      await revokeToken(region, tokens.accessToken);
      return clientRedirect(cfg, pending, { error: "server_error" }, CLEAR_CSRF_COOKIE);
    }
    if (!isAllowedIdentity(cfg, who.email, who.orgId)) {
      await revokeToken(region, tokens.accessToken);
      return htmlPage(
        "Not allowed",
        `<h1>Not allowed</h1><p class="error">This Genesys Cloud login may not use this server.</p>` +
          `<dl><dt>Org</dt><dd>${escapeHtml(who.orgName)}<br><code>${escapeHtml(who.orgId)}</code></dd></dl>` +
          `<p class="muted">If this is your org, add this id to <code>ALLOWED_ORG_IDS</code>: paste it into <code>npm run setup</code>, or set it in Vercel and redeploy. Then connect again. Your Genesys session for this app has been signed out; you can close this window.</p>`,
        { status: 403, setCookie: CLEAR_CSRF_COOKIE },
      );
    }

    const code: CodeClaims = {
      sub: who.userId,
      email: who.email,
      orgId: who.orgId,
      orgName: who.orgName,
      region: region.id,
      clientId: pending.cid,
      gat: tokens.accessToken,
      gatExp: tokens.expiresAt,
      grt: tokens.refreshToken ?? null,
      redirect_uri: pending.redirect_uri,
      code_challenge: pending.code_challenge,
    };
    const sealedCode = await seal(cfg.sealKeys, "code", code, CODE_TTL_SECONDS);
    return clientRedirect(cfg, pending, { code: sealedCode }, CLEAR_CSRF_COOKIE);
  }, () => errorPage("Something went wrong on the server.", 500, CLEAR_CSRF_COOKIE));
}

// ---- POST /oauth/token -------------------------------------------------------

function tokenError(error: string, description: string, status = 400): Response {
  return oauthError(error, description, status, CORS);
}

async function issueTokens(cfg: Config, identity: Identity, gat: string, gatExp: number, grt: string | null, sat: number): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const sessionLeft = sat + SESSION_MAX_SECONDS - now;
  const expiresIn = Math.min(ACCESS_TTL_MAX_SECONDS, gatExp - now - 60, sessionLeft);
  if (expiresIn < 60) return tokenError("invalid_grant", "The sign-in has expired. Sign in again.");
  const access: AccessClaims = { ...identity, gat };
  const body: Record<string, unknown> = {
    access_token: await seal(cfg.sealKeys, "access", access, expiresIn),
    token_type: "Bearer",
    expires_in: expiresIn,
  };
  if (grt && sessionLeft > ACCESS_TTL_MAX_SECONDS) {
    const refresh: RefreshClaims = { ...identity, grt, sat };
    body.refresh_token = await seal(cfg.sealKeys, "refresh", refresh, sessionLeft);
  }
  return json(body, 200, CORS);
}

async function clientAllowsRedirect(cfg: Config, clientId: string, redirectUri: string): Promise<boolean> {
  const client = await resolveClient(cfg, clientId);
  return client !== null && client.redirectUris.includes(redirectUri);
}

async function authorizationCodeGrant(cfg: Config, form: URLSearchParams): Promise<Response> {
  const p = singleParams(form, ["code", "redirect_uri", "client_id", "code_verifier", "resource"] as const);
  if (!p) return tokenError("invalid_request", "A parameter is repeated.");
  if (!p.code || !p.redirect_uri || !p.client_id || !p.code_verifier) {
    return tokenError("invalid_request", "code, redirect_uri, client_id and code_verifier are required.");
  }
  if (p.resource !== undefined && p.resource !== resourceUrl(cfg)) return tokenError("invalid_target", "Unknown resource.");

  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "code", p.code);
  const identity = claims && pickIdentity(claims);
  if (!claims || !identity) return tokenError("invalid_grant", "The authorization code is not valid.");
  const { gat, gatExp, grt, redirect_uri, code_challenge, exp } = claims;
  if (typeof gat !== "string" || typeof gatExp !== "number" || (grt !== null && typeof grt !== "string")) {
    return tokenError("invalid_grant", "The authorization code is not valid.");
  }
  if (typeof redirect_uri !== "string" || typeof code_challenge !== "string") return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!safeEqual(clientRef(p.client_id), identity.clientId)) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (p.redirect_uri !== redirect_uri) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!pkceMatches(p.code_verifier, code_challenge)) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!(await clientAllowsRedirect(cfg, p.client_id, p.redirect_uri))) return tokenError("invalid_client", "The client is not valid.", 401);
  if (!identityStillAllowed(cfg, identity)) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!consumeOnce(`code:${sha256(p.code)}`, exp)) return tokenError("invalid_grant", "The authorization code is not valid.");

  return issueTokens(cfg, identity, gat, gatExp, grt, Math.floor(Date.now() / 1000));
}

async function refreshTokenGrant(cfg: Config, form: URLSearchParams): Promise<Response> {
  const p = singleParams(form, ["refresh_token", "client_id", "resource"] as const);
  if (!p) return tokenError("invalid_request", "A parameter is repeated.");
  if (!p.refresh_token || !p.client_id) return tokenError("invalid_request", "refresh_token and client_id are required.");
  if (p.resource !== undefined && p.resource !== resourceUrl(cfg)) return tokenError("invalid_target", "Unknown resource.");

  const claims = await readRefreshToken(cfg, p.refresh_token);
  if (!claims) return tokenError("invalid_grant", "The refresh token is not valid.");
  if (!safeEqual(clientRef(p.client_id), claims.clientId)) return tokenError("invalid_grant", "The refresh token is not valid.");
  if (!(await resolveClient(cfg, p.client_id))) return tokenError("invalid_client", "The client is not valid.", 401);
  const region = findRegion(cfg, claims.region);
  if (!region) return tokenError("invalid_grant", "The refresh token is not valid.");

  const tokens = await refreshTokens(cfg, region, claims.grt);
  if (!tokens) return tokenError("invalid_grant", "The refresh token is not valid.");
  const who = await fetchIdentity(region, tokens.accessToken);
  if (!who || who.userId !== claims.sub || who.orgId !== claims.orgId || !isAllowedIdentity(cfg, who.email, who.orgId)) {
    await revokeToken(region, tokens.accessToken);
    return tokenError("invalid_grant", "The refresh token is not valid.");
  }
  const { grt: _old, sat, ...rest } = claims;
  const identity: Identity = { ...rest, email: who.email, orgName: who.orgName || claims.orgName };
  return issueTokens(cfg, identity, tokens.accessToken, tokens.expiresAt, tokens.refreshToken ?? null, sat);
}

export function handleToken(request: Request): Promise<Response> {
  return guard(async (cfg) => {
    const form = await readForm(request);
    if (!form) return tokenError("invalid_request", "Send the request as application/x-www-form-urlencoded.");
    const grant = form.getAll("grant_type");
    if (grant.length !== 1) return tokenError("invalid_request", "grant_type is required once.");
    if (grant[0] === "authorization_code") return authorizationCodeGrant(cfg, form);
    if (grant[0] === "refresh_token") return refreshTokenGrant(cfg, form);
    return tokenError("unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
  }, () => oauthError("server_error", "The server could not process the request.", 500, CORS));
}
