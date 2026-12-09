# genesys-cloud-mcp

A self-hosted MCP server for Genesys Cloud. You sign in with your own Genesys login, and the agent acts as you in whichever org you pick at login. Nothing is installed in customer orgs.

It is a code-mode server: the agent searches the Genesys Platform API catalog (3,369 operations, taken from the published OpenAPI spec), reads the operations it needs, and then writes a short JavaScript program. The program runs in a QuickJS sandbox inside the server and calls the API through `genesys.request()`. The sandbox never sees your token.

```
Claude ──OAuth 2.1──▶ this server ──your Genesys login──▶ login.mypurecloud.de
   │                      │
   └── search / describe / execute ──▶ QuickJS sandbox ──genesys.request()──▶ api.mypurecloud.de
                                       (no token, no network)   (token added here, outside)
```

## Tools

| Tool | What it does |
|---|---|
| `whoami` | The org, region and person this connection acts as |
| `search` | Finds operations in the catalog by words, tag, method or read-only flag |
| `describe` | Gives an operation's parameters, body and response schema, or one schema by name |
| `execute` | Runs code that may only call read-only operations |
| `execute_write` | Runs code that may also change data (marked destructive, so the client asks first). Missing when `ENABLE_WRITES=false` |
| `request_secret` | Gives you a link to enter a secret (e.g. a third-party API key) that the agent never sees; you paste back a `gcsecret.…` reference |
| `inspect_secret_ref` | Shows a reference's name and expiry, never its value |

Code passes a secret as `{ "$secret": "gcsecret.…" }` anywhere in a request. The server swaps in the value outside the sandbox and blanks it out of every response, log and error.

## Setup (about 15 minutes)

### 1. Create the Genesys OAuth client

In your **home org** (any org you administer in Frankfurt), go to **Admin → Integrations → OAuth → Add Client**:

| Field | Value |
|---|---|
| App Name | `Genesys Cloud MCP` |
| Grant Types | **Code Authorization** |
| Authorized redirect URIs | `https://<your-project>.vercel.app/oauth/callback` |
| Scope | Every scope you want the agent to have. The agent can never exceed your own permissions in an org |
| Token Duration | `86400` (the server refreshes tokens itself) |

Save, then copy the **Client ID** and **Client Secret**.

You need one client per region, not per org. To work in a second region (e.g. `mypurecloud.com`), create the same client in an org there and set it as `GENESYS_CLIENT_ID__MYPURECLOUD_COM` / `GENESYS_CLIENT_SECRET__MYPURECLOUD_COM`. When you sign in to a customer org for the first time, that org may need to authorize the app under **Admin → Integrations → OAuth → Authorized Applications**.

### 2. Deploy to Vercel

1. Import this repository at [vercel.com/new](https://vercel.com/new). The framework is detected as Next.js; keep the defaults.
2. Set the environment variables below under **Project → Settings → Environment Variables**, then redeploy.

| Variable | Required | Value |
|---|---|---|
| `PUBLIC_URL` | yes | `https://<your-project>.vercel.app` (no trailing slash) |
| `GENESYS_CLIENT_ID` | yes | Client ID from step 1 (the client of `DEFAULT_REGION`) |
| `GENESYS_CLIENT_SECRET` | yes | Client Secret from step 1 |
| `SEAL_KEY` | yes | Output of `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"` |
| `ALLOWED_EMAILS` | yes | Your Genesys login email(s), comma separated |
| `ALLOWED_ORG_IDS` | yes | The Genesys org ids you work in, comma separated. `*` allows any org. A sign-in from an unlisted org shows its id, so you can add it |
| `DEFAULT_REGION` | no | Default `mypurecloud.de` (Frankfurt) |
| `GENESYS_CLIENT_ID__<REGION>` / `GENESYS_CLIENT_SECRET__<REGION>` | no | A client for another region, e.g. `__MYPURECLOUD_COM`, `__MYPURECLOUD_IE`, `__USW2_PURE_CLOUD`. Each one adds that region to the login page |
| `ALLOWED_REGIONS` | no | Limit the login page to these region ids |
| `ENABLE_WRITES` | no | `false` removes `execute_write` |
| `SECRET_TTL_SECONDS` | no | Lifetime of a secret reference, default `86400` (60 to 2592000) |
| `SEAL_KEY_PREVIOUS` | no | The old key while you rotate `SEAL_KEY`; remove it after 30 days |
| `ALLOWED_REDIRECT_URIS` | no | Prefixes of MCP client callback URLs. Default: Claude, Cursor and localhost |

The server refuses to start if a required variable is missing or invalid.

### 3. Connect Claude

In Claude: **Settings → Connectors → Add custom connector**, URL `https://<your-project>.vercel.app/mcp`. Claude opens the login: pick the region, sign in to Genesys, and pick the org. To work in another org, add the connector a second time and sign in to that org.

## Development

```bash
npm install
npm run typecheck
npm test
npm run catalog          # rebuild catalog/ from the live Frankfurt spec
npm run catalog -- ./swagger.json   # or from a local copy
```

`npm run dev` needs the variables above in `.env.local`, with `PUBLIC_URL=http://localhost:3000` and that URL's `/oauth/callback` on the Genesys client.

## Hosting notes

Vercel's Hobby plan is free and never bills: it pauses when limits are hit. Its terms allow only non-commercial use; for client work, use Pro or run the same build anywhere Node 22 runs (`npm run build && node .next/standalone/server.js`).

The server keeps no state: logins, tokens, clients and secret references are encrypted (AES-256-GCM) into the values the client holds. See [SECURITY.md](SECURITY.md).
