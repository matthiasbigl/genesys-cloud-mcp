import { config, isAllowedIdentity, type Config } from "@/lib/config";
import { exchangeCode, fetchHomeOrgIfElsewhere, fetchIdentity, fetchOrg, fetchTrustedOrgs, genesysClient, refreshTokens, refreshTokensResult, revokeToken, type OrgRef } from "@/lib/genesys/auth";
import type { Region } from "@/lib/regions";
import { seal, unseal } from "@/lib/seal";
import type { AccessClaims, Identity, RefreshClaims, TrustedOrgRefresh } from "@/lib/session";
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
import { describeRedirect, formActionSource, redirectUriMatches, withParams } from "./redirect-uri";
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
/** homeHop: this login was sent back to the person's home org once already. */
type LoginState = Pending & { stage: "login"; region: string; homeHop?: boolean };
/** Collecting tokens for the orgs that trust the home org, one Genesys redirect each: todo[at] is the one being signed in to. */
type ChainState = Pending & { stage: "chain"; region: string; todo: OrgRef[]; at: number };

/** A Genesys token for one org, as it travels to the token endpoint. */
type Grant = { id: string; name: string; gat: string; gatExp: number; grt: string | null };

type CodeClaims = Identity & {
  gat: string;
  gatExp: number;
  grt: string | null;
  redirect_uri: string;
  code_challenge: string;
  orgs?: Grant[];
};

/** A trusted org's token must outlive this, or it is left out instead of shortening the whole session. */
const TRUSTED_MIN_LIFETIME_SECONDS = 600;

const lastsLongEnough = (gatExp: number, now: number) => gatExp - now - 60 >= TRUSTED_MIN_LIFETIME_SECONDS;

/** One JSON line to the server log. Ids and outcomes only, never a token. */
function logEvent(event: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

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

function clientRedirect(cfg: Config, p: Pending, params: Record<string, string | null>, setCookie?: string | string[], status: 302 | 303 = 302): Response {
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
async function readBoundState(cfg: Config, request: Request, sealed: string | undefined, stages: readonly string[]) {
  if (!sealed) return null;
  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "state", sealed);
  if (!claims || typeof claims.stage !== "string" || !stages.includes(claims.stage)) return null;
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
    `<label for="region">Region</label><div class="select"><select id="region" name="region">${options}</select></div>` +
    `<p class="muted hint">Next you sign in to Genesys Cloud and pick the org.</p>` +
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
    if (!redirectUri || !redirectUriMatches(client.redirectUris, redirectUri)) return errorPage("The app asked to return to an address it did not register.");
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
    const bound = await readBoundState(cfg, request, params.state, ["consent"]);
    if (!bound) return errorPage("This sign-in page expired or was opened in another browser. Start again from your app.", 400);
    const { pending } = bound;

    if (params.action === "deny") return clientRedirect(cfg, pending, { error: "access_denied" }, CLEAR_CSRF_COOKIE, 303);
    if (params.action !== "allow") return errorPage("The form was not valid.");
    const region = findRegion(cfg, params.region);
    if (!region) return errorPage("That region is not available on this server.");

    const login: LoginState = { ...pending, stage: "login", region: region.id };
    const sealed = await seal(cfg.sealKeys, "state", login, STATE_TTL_SECONDS);
    return redirect(genesysAuthorizeUrl(cfg, region, sealed), 303, csrfCookie(pending.nonce, STATE_TTL_SECONDS));
  }, pageFailure);
}

/** The Genesys login. With targetOrgId, Genesys skips its org picker and signs the person in to that authorized org. */
function genesysAuthorizeUrl(cfg: Config, region: Region, sealedState: string, targetOrgId?: string): string {
  const target = new URL(`https://${region.loginHost}/oauth/authorize`);
  target.searchParams.set("response_type", "code");
  target.searchParams.set("client_id", genesysClient(cfg, region).id);
  target.searchParams.set("redirect_uri", `${cfg.publicUrl}/oauth/callback`);
  target.searchParams.set("state", sealedState);
  if (targetOrgId) target.searchParams.set("target", targetOrgId);
  return target.href;
}

// ---- Trusted orgs: one Genesys redirect each, tokens kept in sealed cookies ----

const grantCookieName = (i: number) => `__Host-gcm_g${i}`;
const clearGrantCookie = (i: number) => `${grantCookieName(i)}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

type HomeWho = { sub: string; email: string };

async function grantCookie(cfg: Config, nonce: string, i: number, grant: Grant, who?: HomeWho): Promise<string> {
  const sealed = await seal(cfg.sealKeys, "grant", { nonce, i, ...grant, ...(who ?? {}) }, STATE_TTL_SECONDS);
  return `${grantCookieName(i)}=${sealed}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${STATE_TTL_SECONDS}`;
}

function grantOf(claims: Record<string, unknown>): Grant | null {
  const { id, name, gat, gatExp, grt } = claims;
  if (typeof id !== "string" || !id || typeof name !== "string" || typeof gat !== "string" || !gat || typeof gatExp !== "number") return null;
  if (grt !== null && typeof grt !== "string") return null;
  return { id, name, gat, gatExp, grt };
}

/** A grant cookie of this sign-in (bound to its nonce) at position i, with the home identity at position 0. */
async function readGrantCookie(cfg: Config, request: Request, nonce: string, i: number): Promise<{ grant: Grant; who?: HomeWho } | null> {
  const raw = readCookie(request, grantCookieName(i));
  if (!raw) return null;
  const claims = await unseal<Record<string, unknown>>(cfg.sealKeys, "grant", raw);
  if (!claims || claims.i !== i || typeof claims.nonce !== "string" || !safeEqual(claims.nonce, nonce)) return null;
  const grant = grantOf(claims);
  if (!grant) return null;
  const who = typeof claims.sub === "string" && typeof claims.email === "string" ? { sub: claims.sub, email: claims.email } : undefined;
  return { grant, who };
}

async function nextTrustedOrg(cfg: Config, p: Pending, region: Region, todo: OrgRef[], at: number, cookies: string[]): Promise<Response> {
  const chain: ChainState = { ...p, stage: "chain", region: region.id, todo, at };
  const sealed = await seal(cfg.sealKeys, "state", chain, STATE_TTL_SECONDS);
  return redirect(genesysAuthorizeUrl(cfg, region, sealed, todo[at]!.id), 302, [...cookies, csrfCookie(p.nonce, STATE_TTL_SECONDS)]);
}

function todoOf(value: unknown): OrgRef[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHAIN) return null;
  const out: OrgRef[] = [];
  for (const o of value) {
    if (!o || typeof o !== "object") return null;
    const { id, name } = o as Record<string, unknown>;
    if (typeof id !== "string" || !id || typeof name !== "string") return null;
    out.push({ id, name });
  }
  return out;
}
const MAX_CHAIN = 32;

/** Back from signing in to one trusted org: keep its token if it is the org asked for, then go on to the next or finish. */
async function continueChain(cfg: Config, request: Request, p: Pending, region: Region, claims: Record<string, unknown>, params: { code?: string; error?: string }): Promise<Response> {
  const todo = todoOf(claims.todo);
  const at = claims.at;
  if (!todo || typeof at !== "number" || !Number.isInteger(at) || at < 0 || at >= todo.length) {
    return errorPage("This sign-in expired or was started in another browser. Start again from your app.", 400, CLEAR_CSRF_COOKIE);
  }
  const fresh: { i: number; grant: Grant; cookie: string }[] = [];
  if (params.error === undefined && params.code && params.code.length <= 4096) {
    const tokens = await exchangeCode(cfg, region, params.code);
    if (tokens) {
      const org = await fetchOrg(region, tokens.accessToken);
      const expected = todo[at]!;
      if (org && org.id === expected.id) {
        const grant: Grant = { id: org.id, name: org.name || expected.name, gat: tokens.accessToken, gatExp: tokens.expiresAt, grt: tokens.refreshToken ?? null };
        fresh.push({ i: at + 1, grant, cookie: await grantCookie(cfg, p.nonce, at + 1, grant) });
      } else {
        await revokeToken(region, tokens.accessToken);
      }
    }
  }
  if (at + 1 < todo.length) return nextTrustedOrg(cfg, p, region, todo, at + 1, fresh.map((f) => f.cookie));

  const clears = [CLEAR_CSRF_COOKIE, ...todo.map((_, i) => clearGrantCookie(i)), clearGrantCookie(todo.length)];
  const home = await readGrantCookie(cfg, request, p.nonce, 0);
  if (!home?.who || !isAllowedIdentity(cfg, home.who.email, home.grant.id)) {
    return errorPage("This sign-in expired or was started in another browser. Start again from your app.", 400, clears);
  }
  const orgs: Grant[] = [];
  for (let i = 1; i <= at; i += 1) {
    const g = await readGrantCookie(cfg, request, p.nonce, i);
    if (g) orgs.push(g.grant);
  }
  orgs.push(...fresh.map((f) => f.grant));
  return finishSignIn(cfg, p, region, home.who, home.grant, orgs, clears, todo);
}

async function finishSignIn(cfg: Config, p: Pending, region: Region, who: HomeWho, home: Grant, orgs: Grant[], cookies: string[], asked: OrgRef[] = []): Promise<Response> {
  logEvent("sign_in_orgs", {
    user: who.sub,
    home_org: home.id,
    home_refresh_token: home.grt !== null,
    orgs_asked: asked.length,
    orgs_collected: orgs.length,
    not_collected: asked.filter((a) => !orgs.some((o) => o.id === a.id)).map((a) => a.id),
    no_refresh_token: orgs.filter((o) => !o.grt).map((o) => o.id),
  });
  const code: CodeClaims = {
    sub: who.sub,
    email: who.email,
    orgId: home.id,
    orgName: home.name,
    region: region.id,
    clientId: p.cid,
    gat: home.gat,
    gatExp: home.gatExp,
    grt: home.grt,
    redirect_uri: p.redirect_uri,
    code_challenge: p.code_challenge,
    ...(orgs.length ? { orgs } : {}),
  };
  const sealedCode = await seal(cfg.sealKeys, "code", code, CODE_TTL_SECONDS);
  return clientRedirect(cfg, p, { code: sealedCode }, cookies);
}

// ---- GET /oauth/callback -----------------------------------------------------

export function handleCallback(request: Request): Promise<Response> {
  return guard(async (cfg) => {
    const params = singleParams(new URL(request.url).searchParams, ["code", "state", "error"] as const);
    if (!params) return errorPage("The sign-in response was not valid.", 400, CLEAR_CSRF_COOKIE);
    const bound = await readBoundState(cfg, request, params.state, ["login", "chain"]);
    if (!bound) return errorPage("This sign-in expired or was started in another browser. Start again from your app.", 400, CLEAR_CSRF_COOKIE);
    const { pending, claims } = bound;
    const region = findRegion(cfg, claims.region);
    if (!region) return errorPage("That region is not available on this server.", 400, CLEAR_CSRF_COOKIE);
    if (claims.stage === "chain") return continueChain(cfg, request, pending, region, claims, params);

    if (params.error !== undefined || !params.code) return clientRedirect(cfg, pending, { error: "access_denied" }, CLEAR_CSRF_COOKIE);
    if (params.code.length > 4096) return clientRedirect(cfg, pending, { error: "access_denied" }, CLEAR_CSRF_COOKIE);

    const tokens = await exchangeCode(cfg, region, params.code);
    if (!tokens) return clientRedirect(cfg, pending, { error: "server_error" }, CLEAR_CSRF_COOKIE);
    const who = await fetchIdentity(region, tokens.accessToken);
    if (!who) {
      await revokeToken(region, tokens.accessToken);
      return clientRedirect(cfg, pending, { error: "server_error" }, CLEAR_CSRF_COOKIE);
    }
    const homeOrg = await fetchHomeOrgIfElsewhere(region, tokens.accessToken);
    if (homeOrg) {
      // The Genesys session was in a customer org: sign in to the home org instead, once.
      await revokeToken(region, tokens.accessToken);
      if (claims.homeHop === true || !orgAllowed(cfg, homeOrg.id)) return notAllowedPage(homeOrg.id, homeOrg.name);
      const again: LoginState = { ...pending, stage: "login", region: region.id, homeHop: true };
      const sealed = await seal(cfg.sealKeys, "state", again, STATE_TTL_SECONDS);
      return redirect(genesysAuthorizeUrl(cfg, region, sealed, homeOrg.id), 302, csrfCookie(pending.nonce, STATE_TTL_SECONDS));
    }
    if (!isAllowedIdentity(cfg, who.email, who.orgId)) {
      await revokeToken(region, tokens.accessToken);
      return notAllowedPage(who.orgId, who.orgName);
    }

    const home: Grant = { id: who.orgId, name: who.orgName, gat: tokens.accessToken, gatExp: tokens.expiresAt, grt: tokens.refreshToken ?? null };
    const homeWho: HomeWho = { sub: who.userId, email: who.email };
    const trusted = cfg.trustedOrgs ? await fetchTrustedOrgs(region, tokens.accessToken, who.orgId) : [];
    if (!trusted.length) return finishSignIn(cfg, pending, region, homeWho, home, [], [CLEAR_CSRF_COOKIE]);
    const cookie = await grantCookie(cfg, pending.nonce, 0, home, homeWho);
    return nextTrustedOrg(cfg, pending, region, trusted, 0, [cookie]);
  }, () => errorPage("Something went wrong on the server.", 500, CLEAR_CSRF_COOKIE));
}

function orgAllowed(cfg: Config, orgId: string): boolean {
  return cfg.allowedOrgIds === null || cfg.allowedOrgIds.has(orgId);
}

function notAllowedPage(orgId: string, orgName: string): Response {
  return htmlPage(
    "Not allowed",
    `<h1>Not allowed</h1><p class="error">This Genesys Cloud login may not use this server.</p>` +
      `<dl><dt>Org</dt><dd>${escapeHtml(orgName)}<br><code>${escapeHtml(orgId)}</code></dd></dl>` +
      `<p class="muted">If this is your org, add this id to <code>ALLOWED_ORG_IDS</code>. Paste it into <code>npm run setup</code>, or set it in Vercel and redeploy, then connect again. The Genesys token from this sign-in has been revoked. You can close this window.</p>`,
    { status: 403, setCookie: CLEAR_CSRF_COOKIE },
  );
}

// ---- POST /oauth/token -------------------------------------------------------

function tokenError(error: string, description: string, status = 400): Response {
  return oauthError(error, description, status, CORS);
}

async function issueTokens(cfg: Config, identity: Identity, gat: string, gatExp: number, grt: string | null, sat: number, trusted: Grant[] = []): Promise<Response> {
  const now = Math.floor(Date.now() / 1000);
  const sessionLeft = sat + SESSION_MAX_SECONDS - now;
  const orgs = trusted.filter((o) => lastsLongEnough(o.gatExp, now));
  const expiresIn = Math.min(ACCESS_TTL_MAX_SECONDS, gatExp - now - 60, sessionLeft, ...orgs.map((o) => o.gatExp - now - 60));
  if (expiresIn < 60) return tokenError("invalid_grant", "The sign-in has expired. Sign in again.");
  const access: AccessClaims = { ...identity, gat, ...(orgs.length ? { orgs: orgs.map(({ id, name, gat }) => ({ id, name, gat })) } : {}) };
  const body: Record<string, unknown> = {
    access_token: await seal(cfg.sealKeys, "access", access, expiresIn),
    token_type: "Bearer",
    expires_in: expiresIn,
  };
  if (grt && sessionLeft > ACCESS_TTL_MAX_SECONDS) {
    const carried: TrustedOrgRefresh[] = orgs.map(({ id, name, gat, gatExp, grt }) => ({ id, name, gat, gatExp, ...(grt ? { grt } : {}) }));
    const refresh: RefreshClaims = { ...identity, grt, sat, ...(carried.length ? { orgs: carried } : {}) };
    body.refresh_token = await seal(cfg.sealKeys, "refresh", refresh, sessionLeft);
  }
  return json(body, 200, CORS);
}

async function clientAllowsRedirect(cfg: Config, clientId: string, redirectUri: string): Promise<boolean> {
  const client = await resolveClient(cfg, clientId);
  return client !== null && redirectUriMatches(client.redirectUris, redirectUri);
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
  const trusted = claims.orgs === undefined ? [] : Array.isArray(claims.orgs) ? claims.orgs.map((o) => (o && typeof o === "object" ? grantOf(o as Record<string, unknown>) : null)) : [null];
  if (trusted.some((o) => o === null)) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (typeof redirect_uri !== "string" || typeof code_challenge !== "string") return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!safeEqual(clientRef(p.client_id), identity.clientId)) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (p.redirect_uri !== redirect_uri) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!pkceMatches(p.code_verifier, code_challenge)) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!(await clientAllowsRedirect(cfg, p.client_id, p.redirect_uri))) return tokenError("invalid_client", "The client is not valid.", 401);
  if (!identityStillAllowed(cfg, identity)) return tokenError("invalid_grant", "The authorization code is not valid.");
  if (!consumeOnce(`code:${sha256(p.code)}`, exp)) return tokenError("invalid_grant", "The authorization code is not valid.");

  return issueTokens(cfg, identity, gat, gatExp, grt, Math.floor(Date.now() / 1000), trusted as Grant[]);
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
  const now = Math.floor(Date.now() / 1000);
  const trusted = (await Promise.all((claims.orgs ?? []).map((o) => refreshTrustedOrg(cfg, region, o, now, claims)))).filter((o): o is Grant => o !== null);
  const { grt: _old, sat, orgs: _orgs, ...rest } = claims;
  const identity: Identity = { ...rest, email: who.email, orgName: who.orgName || claims.orgName };
  return issueTokens(cfg, identity, tokens.accessToken, tokens.expiresAt, tokens.refreshToken ?? null, sat, trusted);
}

/** Failures after which a Genesys refresh token is worth trying again next time. */
const retryable = (reason: string) => /^genesys_(timeout|unreachable|bad_response|status_(429|5\d\d))$/.test(reason);

/**
 * A trusted org's token for the next MCP token: refreshed, or else the one it had, while that
 * still lasts TRUSTED_MIN_LIFETIME_SECONDS. Null drops the org. Logs one line either way.
 */
async function refreshTrustedOrg(cfg: Config, region: Region, o: TrustedOrgRefresh, now: number, home: RefreshClaims): Promise<Grant | null> {
  const log = (outcome: "refreshed" | "kept_old_token" | "dropped", reason?: string, refreshError?: string) =>
    logEvent("trusted_org_refresh", { user: home.sub, home_org: home.orgId, org: o.id, outcome, ...(reason ? { reason } : {}), ...(refreshError ? { refresh_error: refreshError } : {}) });

  let failure = "no_refresh_token";
  let grt: string | null = null;
  if (o.grt) {
    const r = await refreshTokensResult(cfg, region, o.grt);
    if (r.ok) {
      const org = await fetchOrg(region, r.tokens.accessToken);
      if (org && org.id === o.id) {
        log("refreshed");
        return { id: o.id, name: org.name || o.name, gat: r.tokens.accessToken, gatExp: r.tokens.expiresAt, grt: r.tokens.refreshToken ?? null };
      }
      await revokeToken(region, r.tokens.accessToken);
      failure = org ? "org_mismatch" : "org_check_failed";
      if (!org) grt = r.tokens.refreshToken ?? o.grt;
    } else {
      failure = r.reason;
      if (retryable(r.reason)) grt = o.grt;
    }
  }
  if (o.gat && o.gatExp !== undefined && lastsLongEnough(o.gatExp, now)) {
    log("kept_old_token", failure);
    return { id: o.id, name: o.name, gat: o.gat, gatExp: o.gatExp, grt };
  }
  log("dropped", "expired", failure);
  return null;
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
