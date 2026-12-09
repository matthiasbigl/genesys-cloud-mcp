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

## A new trust

The orgs are collected at sign-in only. When a customer authorizes your org later, reconnect to pick it up. A trust the customer revokes ends that org's token in Genesys, and the next token refresh drops the org.

## Turning it off

`TRUSTED_ORGS=off` (also `false`, `0` or `no`) signs in to the home org only. The session then carries no token for any other org. See residual risk 8 in [SECURITY.md](../SECURITY.md).
