# Configuration reference

All settings are environment variables, read in `lib/config.ts`. On Vercel, set them under **Settings → Environment Variables** (or with `npm run setup`) and redeploy: a deployment keeps the values it was built with. Locally, put them in `.env.local` (see `.env.example`).

When a required setting is missing or invalid, the landing page says which one and every sign-in fails.

## Required

| Variable | Effect |
|---|---|
| `GENESYS_CLIENT_ID` | The Genesys OAuth client of the default region ([getting started](getting-started.md#the-genesys-oauth-client)) |
| `GENESYS_CLIENT_SECRET` | Its secret. Without `SEAL_KEY`, the sealing key is derived from it |
| `ALLOWED_EMAILS` | Genesys login emails that may sign in, separated by commas or spaces. Compared without case |
| `PUBLIC_URL` | The server's address. On Vercel it defaults to `https://` plus the production domain (`VERCEL_PROJECT_PRODUCTION_URL`), so you set it only for another domain. It must be https, except `http://localhost` and `http://127.0.0.1` with any port. Only its origin is used |

## Who may sign in

| Variable | Default | Effect |
|---|---|---|
| `ALLOWED_ORG_IDS` | empty | Org ids that may sign in, comma separated, or `*` for any. While empty, nobody gets in: sign-in shows the org id to add instead |
| `TRUSTED_ORGS` | on | `off`, `false`, `0` or `no` signs in to the home org only, without the orgs that trust it ([partner orgs](partner-orgs.md)) |

The allowlists are checked at sign-in, on every token refresh and on every MCP request.

## Regions

| Variable | Default | Effect |
|---|---|---|
| `DEFAULT_REGION` | `mypurecloud.de` | The region `GENESYS_CLIENT_ID` and `GENESYS_CLIENT_SECRET` belong to, preselected on the consent page |
| `GENESYS_CLIENT_ID__<REGION>`, `GENESYS_CLIENT_SECRET__<REGION>` | none | A client for another region. `<REGION>` is the region id in capitals with every other character as `_`: `mypurecloud.com` becomes `MYPURECLOUD_COM`, `usw2.pure.cloud` becomes `USW2_PURE_CLOUD`. Set both or neither. Each adds that region to the consent page |
| `ALLOWED_REGIONS` | every region with a client | Region ids the consent page offers, comma separated. Each needs a client, and `DEFAULT_REGION` must be one of them |

Region ids: `mypurecloud.de` (EU, Frankfurt), `mypurecloud.ie` (EU, Ireland), `euw2.pure.cloud` (EU, London), `euc2.pure.cloud` (EU, Zurich), `mypurecloud.com` (US East, Virginia), `use2.us-gov-pure.cloud` (US East 2, FedRAMP), `usw2.pure.cloud` (US West, Oregon), `cac1.pure.cloud` (Canada), `sae1.pure.cloud` (South America, São Paulo), `mec1.pure.cloud` (Middle East, UAE), `aps1.pure.cloud` (Asia Pacific, Mumbai), `apne2.pure.cloud` (Seoul), `apne3.pure.cloud` (Osaka), `mypurecloud.jp` (Tokyo), `mypurecloud.com.au` (Sydney).

## What the agent may do

| Variable | Default | Effect |
|---|---|---|
| `ENABLE_WRITES` | `true` | `false` removes `execute_write`. Any other value keeps it |
| `TRANSFER_MAX_MB` | `50` | The largest file one `genesys.transfer` moves: a whole number of MB from 1 to 500. It is enforced while the file streams. A run still ends after 55 seconds, which bounds a transfer too |
| `SECRET_TTL_SECONDS` | `86400` | How long a secret reference works: a whole number from 60 to 2,592,000 (30 days) |
| `WRITE_DENY_EXTRA` | none | Path prefixes no write may touch, comma separated, on top of the built-in list ([security](../SECURITY.md)). Each starts with `/api/v2/` or `/uploads/v2/`; `*` stands for one segment, e.g. `/api/v2/users/*/queues`. Compared without case. There is no way to turn the built-in list off |

## Keys

| Variable | Default | Effect |
|---|---|---|
| `SEAL_KEY` | derived from `GENESYS_CLIENT_SECRET` | The key that seals client ids, codes, tokens and secret references: at least 32 random bytes, base64url. Set one to rotate it apart from the client secret |
| `SEAL_KEY_PREVIOUS` | none | The old key while you rotate. Tokens sealed with it are still accepted |

Generate a key with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`. Changing the key, or the client secret it is derived from, signs everyone out. To rotate gently, move the old value to `SEAL_KEY_PREVIOUS`, set the new one, and drop the previous key after 30 days, when the last refresh token has expired.

## Clients

| Variable | Default | Effect |
|---|---|---|
| `ALLOWED_REDIRECT_URIS` | see below | Prefixes an MCP client's redirect URI must start with, separated by commas or spaces. Setting it replaces the whole default list |

Default list:

```
https://claude.ai/api/mcp/auth_callback
https://claude.com/api/mcp/auth_callback
http://localhost:
http://127.0.0.1:
cursor://anysphere.cursor-mcp/oauth/callback
cursor://anysphere.cursor-retrieval/oauth/
```

The `http://localhost:` and `http://127.0.0.1:` prefixes also admit a native app that registers its address without a port, such as `http://127.0.0.1/callback` in OpenCode's client metadata document. At sign-in that address is then accepted on any port (RFC 8252, section 7.3).

## Fixed in code

These are not settings: a run gets 55 seconds and 100 calls, `genesys.sleep` waits at most 5 seconds, uploads are at most 1 MB and responses 5 MB; an access token lives at most 1 hour, a sign-in at most 30 days, an authorization code 60 seconds, a sign-in in progress 10 minutes, a secret link 10 minutes, a transfer handle 15 minutes (or less when its URL expires sooner). Functions run in Frankfurt (`fra1`, in `vercel.json`).

## Audit log

Not a setting either: every `genesys.request`, upload, `genesys.fetchSigned`, `genesys.transfer` and `genesys.handle` writes one JSON line with `console.log`, so it lands in Vercel's runtime logs (or your host's stdout). Fields: `time`, `tool`, `userId`, `homeOrgId`, `orgId` (the org acted in), `kind` (`request`, `upload`, `fetchSigned`, `transfer`, `handle`), `method`, `path` (the catalog template, ids as `:id`) or `host` (fetchSigned, handle), for a transfer `fromHost`, `toHost`, `sourceOrgId` (from the handle, else the org acted in) and `bytes`, `status`, `durationMs`, `refused` with a `reason` code when the bridge stopped the call, and `beforeState: true` on the GET the server sends itself before a PUT, PATCH or DELETE ([before-state](tools.md#before-state)). Keep the logs as long as your audit needs; Vercel's own retention is short on the Hobby plan.
