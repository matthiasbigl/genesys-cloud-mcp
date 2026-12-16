# Partner orgs

If customer orgs trust yours (Genesys *authorized organizations*, where your org is the partner), one connection reaches all of them. You log in once.

## How the orgs are collected

At sign-in the server reads, with your home org's token, which orgs trust you (`GET /api/v2/users/me?expand=trustors`). It keeps enabled trusts only, at most 20. Then it sends the browser to the Genesys login once per org, with `target=<orgId>`, so Genesys signs you in to that org without asking. Your Genesys session is already open, so each step is a quick redirect.

```mermaid
sequenceDiagram
  autonumber
  participant C as MCP client
  participant S as This server
  participant G as Genesys login
  participant A as Genesys API
  C->>S: /oauth/authorize (consent page, pick region)
  S->>G: authorize
  G->>S: /oauth/callback with a code
  S->>A: users/me, organizations/me, tokens/me
  alt token acts in a customer org
    S->>G: authorize again, target=home org id (once)
    G->>S: /oauth/callback with a code
  end
  Note over S: check ALLOWED_EMAILS and ALLOWED_ORG_IDS
  S->>A: GET /api/v2/users/me?expand=trustors
  loop each org that trusts yours, up to 20
    S->>G: authorize, target=org id
    G->>S: /oauth/callback with a code
    S->>A: GET /api/v2/organizations/me (is it that org?)
  end
  S->>C: redirect with one code for all orgs
```

Each org's token must act in the org it was asked for. Otherwise the server revokes it and leaves the org out. An org whose sign-in fails, or whose token would expire within 10 minutes, is also left out; the rest of the sign-in goes on. While the redirects run, the tokens already collected wait in sealed, HttpOnly cookies for at most 10 minutes.

A customer org needs no entry in `ALLOWED_ORG_IDS`. Trusting your allowed home org is enough. If the home org is removed from `ALLOWED_ORG_IDS`, its customer orgs stop working with it.

In a customer org you act with the roles that org granted your partner org, not with your roles at home.

## If the browser session is in a customer org

A Genesys login lands in whichever org the browser session is in, and a partner can be in a customer org. The server asks Genesys which org the token acts in and which is its home org (`GET /api/v2/tokens/me`). If they differ, it revokes that token and signs you in to the home org once, with `target=<home org id>`. If the second attempt still lands elsewhere, or the home org is not allowed, you see **Not allowed** with the home org's name and id.

## Picking an org

The `orgs` tool lists the orgs the connection can act in, the home org first:

```
Orgs you can work in:
- Contoso (org-contoso): home org, the default
- BAWAG Group (org-bawag)
- TGW Logistics Group (org-tgw)
```

It checks each org's sign-in with one `GET /api/v2/tokens/me`. An org whose token Genesys refuses is marked `: sign-in rejected`, and a line below the list says to reconnect. One that did not answer within 15 s, or answered with a server error, is marked `: sign-in not checked`.

These tools take an optional `org` input: `execute`, `execute_write`, `whoami`, `request_secret` and `inspect_secret_ref`. Without it, a call acts in the home org. The server instructions tell the agent to keep passing the org you named on every call until you say otherwise, so *"let's work in BAWAG"* is enough.

`org` is a name or an id. The server matches it in this order:

1. An id, exactly.
2. A name equal to it, ignoring case, spaces and punctuation: `bawag-group` finds "BAWAG Group".
3. A name that contains it, if exactly one does: `tgw` finds "TGW Logistics Group".

If more than one org matches, the call fails with `"<input>" matches more than one org: <name> (<id>); …. Pass the id.` If none matches, it fails and lists every org the connection can act in.

Every result starts with the org it ran in:

```
Org: BAWAG Group (org-bawag), region EU (Frankfurt), signed in as you@partner.example
```

A secret reference works only in the org it was made for ([secrets](secrets.md)).

## Across a token refresh

The MCP token lasts at most 1 hour; the client then refreshes it. Each org's Genesys token is refreshed too. If that fails (Genesys gave no refresh token for the org, refused the refresh, or the new token acts in another org), the org keeps its previous Genesys token. It is dropped only once that token has less than 10 minutes left. Genesys tokens last as long as the OAuth client's token duration, 24 hours by default.

An org kept with an older token caps the MCP token at that token's expiry, so the client refreshes, and retries Genesys, before it runs out.

Each refresh writes one log line per org, with ids and outcome only, never a token:

```
{"event":"trusted_org_refresh","user":"<user id>","home_org":"<id>","org":"<id>","outcome":"kept_old_token","reason":"genesys_status_400"}
```

`outcome` is `refreshed`, `kept_old_token` or `dropped`. `reason` is `no_refresh_token`, `genesys_status_<n>`, `genesys_timeout`, `genesys_unreachable`, `genesys_bad_response`, `org_mismatch` (the new token acts in another org), `org_check_failed` (Genesys did not say which org), or `expired` for a dropped org, whose `refresh_error` says why the refresh failed. Sign-in writes one `sign_in_orgs` line: how many orgs were asked for and collected, which were not collected and which got no refresh token.

## A new trust

The orgs are collected at sign-in only. When a customer authorizes your org later, reconnect to pick it up. A trust the customer revokes makes that org's refresh fail, and the org drops out once its last Genesys token expires.

## Turning it off

`TRUSTED_ORGS=off` (also `false`, `0` or `no`) signs in to the home org only. The session then carries no token for any other org. See residual risk 8 in [SECURITY.md](../SECURITY.md).
