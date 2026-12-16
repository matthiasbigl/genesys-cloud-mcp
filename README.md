<p align="center"><img src="docs/logo.svg" width="96" height="96" alt="Genesys Cloud MCP logo"></p>

<h1 align="center">Genesys Cloud MCP</h1>

[![CI](https://github.com/matthiasbigl/genesys-cloud-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/matthiasbigl/genesys-cloud-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Your agent, working in Genesys Cloud as you.** A self-hosted MCP server: you sign in with your own Genesys login, pick the org, and the agent can do there what you can do, nothing more. Nothing is installed in customer orgs. It is free to run on Vercel and keeps no state.

<sub>An unofficial community project, not affiliated with or endorsed by Genesys. Genesys and the Genesys logo are trademarks of Genesys Cloud Services, Inc.</sub>

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fmatthiasbigl%2Fgenesys-cloud-mcp&env=GENESYS_CLIENT_ID,GENESYS_CLIENT_SECRET,ALLOWED_EMAILS&envDescription=The%20Genesys%20OAuth%20client%20and%20who%20may%20sign%20in&envLink=https%3A%2F%2Fgithub.com%2Fmatthiasbigl%2Fgenesys-cloud-mcp%23setup&project-name=genesys-cloud-mcp)

<p>
  <img src="docs/screenshots/home.png" width="32%" alt="Landing page with the connector URL and the setup checklist">
  <img src="docs/screenshots/consent.png" width="32%" alt="Consent page: pick the region, then sign in to Genesys">
  <img src="docs/screenshots/secret.png" width="32%" alt="Secret entry page: the agent never sees the value">
</p>

## How it works

The agent doesn't get one tool per endpoint. It gets the whole Platform API (3,369 operations from the published OpenAPI spec) behind two tools that search it and two that run code against it.

```mermaid
flowchart LR
  A[Claude] -- "search · describe" --> C[(API catalog<br/>3,369 operations)]
  A -- "execute(code)" --> S["QuickJS sandbox<br/>no token · no network"]
  S -- "genesys.request()" --> B{{"Bridge<br/>read-only check · limits<br/>adds your token"}}
  B --> G[api.mypurecloud.de]
```

A question like *"Which queues have no members?"* becomes one short program:

```js
const { body } = await genesys.request({ method: "GET", path: "/api/v2/routing/queues", query: { pageSize: 100 } });
return body.entities.filter((q) => q.memberCount === 0).map((q) => q.name);
```

| Tool | What it does |
|---|---|
| `search` | Finds operations by words, tag, method or read-only flag |
| `describe` | Gives an operation's parameters, body and response schema |
| `execute` | Runs code that may call only read-only operations |
| `execute_write` | Runs code that may also change data. Marked destructive, so clients can ask you first. Off with `ENABLE_WRITES=false` |
| `orgs` | The orgs you can work in: your home org and every customer org that trusts it, and where Genesys no longer accepts the sign-in |
| `whoami` | The org, region and person this connection acts as, and whether Genesys still accepts the sign-in |
| `ui_link` | The web app link (Admin, Architect, Scripter) that opens a flow, trigger, rule set, script, queue or other object, so the agent hands you a clickable link |
| `request_secret` | Gives you a link to type a secret (e.g. a CRM API key) that the agent never sees |
| `inspect_secret_ref` | Shows a secret reference's name and expiry, never its value |

Every result starts with the org it ran in, so you always see which customer it touched.

### Partner orgs

If customer orgs trust yours (Genesys *authorized organizations*), one connection reaches all of them. When you connect, the server signs you in to your home org and then to every org that trusts it, one Genesys redirect each. You log in once. Then say *"let's work in BAWAG"*: the agent passes `org` on each call (`execute`, `execute_write`, `whoami`, the secret tools). Without it, calls go to your home org. In a customer org you act with the roles that org granted your partner org.

A run acts in one org, never two. To copy a file from one org to another, such as an Architect flow from DEV to PROD, the agent uses two runs: in DEV it returns `genesys.handle(downloadUrl)`, a sealed handle to the export; in PROD, with `execute_write`, it calls `genesys.transfer({ from: handle, to: presignedUrl, headers })`. The server streams the file from one URL to the other, so it never reaches the agent ([details](docs/tools.md#moving-a-file-between-orgs)).

If your Genesys browser session is in a customer org when you connect, the server notices (Genesys reports the token's home org) and signs you in to your home org first. The orgs are collected at sign-in, up to 20. When a customer authorizes your org later, reconnect to pick it up. A customer org needs no entry in `ALLOWED_ORG_IDS`: trusting your allowed home org is enough. `TRUSTED_ORGS=off` turns this off.

## Setup

About 10 minutes. You need admin rights in one Genesys Cloud org in the region you work in and a free Vercel account.

```bash
git clone https://github.com/matthiasbigl/genesys-cloud-mcp && cd genesys-cloud-mcp
npm install
npm run setup
```

`npm run setup` walks you through it:

1. Signs you in to Vercel and links or creates the project (its name becomes `https://<name>.vercel.app`).
2. Asks for the region (Frankfurt by default) and shows the **redirect URI** to enter in Genesys.
3. You create the client in Genesys under **Admin → Integrations → OAuth → Add Client**, with grant type **Code Authorization**, that redirect URI, and the scopes the agent may use. Then paste its **Client ID** and **Client Secret** (hidden as you type).
4. Asks for your Genesys login email and, if you know it, the org id.
5. Stores the settings in Vercel and deploys. Then it prints the connector URL.
6. If you left the org id empty, connect once from Claude: the sign-in page shows **Not allowed** with your org id. Paste the id into the still-running setup and it redeploys.

Run `npm run setup` again any time to change a setting or add an org.

In Claude, add the connector under **Settings → Connectors → Add custom connector** with the printed URL, `https://<name>.vercel.app/mcp`. For a second org, add the connector again and sign in there.

**Without a terminal:** click **Deploy with Vercel** above and fill in `GENESYS_CLIENT_ID`, `GENESYS_CLIENT_SECRET` and `ALLOWED_EMAILS`. Then open the site: its checklist shows what is still missing, along with the redirect URI for Genesys.

One client serves every org in its region: you pick the org at sign-in. A customer org may need to approve the app once under **Admin → Integrations → OAuth → Authorized Applications**.

### Optional settings

| Variable | Default | Effect |
|---|---|---|
| `ALLOWED_ORG_IDS` | none yet | The org ids you work in, comma separated, or `*` for any. Until one is set, sign-in shows your org id instead of letting you in |
| `PUBLIC_URL` | the Vercel production domain | The server's address, e.g. for a custom domain |
| `DEFAULT_REGION` | `mypurecloud.de` | The region the `GENESYS_CLIENT_*` client belongs to |
| `GENESYS_CLIENT_ID__<REGION>`, `GENESYS_CLIENT_SECRET__<REGION>` | none | A client for another region, e.g. `__MYPURECLOUD_COM`, `__MYPURECLOUD_IE`, `__USW2_PURE_CLOUD`. Each adds that region to the sign-in page |
| `ALLOWED_REGIONS` | all with a client | Limits the sign-in page to these region ids |
| `ENABLE_WRITES` | `true` | `false` removes `execute_write` |
| `WRITE_DENY_EXTRA` | none | More path prefixes no write may touch, on top of the built-in list, comma separated |
| `TRUSTED_ORGS` | on | `off` signs in to the home org only, without the orgs that trust it |
| `TRANSFER_MAX_MB` | `50` | The largest file `genesys.transfer` moves, in MB (1 to 500) |
| `SECRET_TTL_SECONDS` | `86400` | How long a secret reference works (60 to 2,592,000) |
| `SEAL_KEY` | derived from the client secret | Your own sealing key (32+ random bytes, base64url). Set one to rotate it apart from the client secret |
| `SEAL_KEY_PREVIOUS` | none | The old key while you rotate `SEAL_KEY` |
| `ALLOWED_REDIRECT_URIS` | Claude, Cursor, localhost | Prefixes of MCP client callback URLs |

Functions run in Frankfurt (`fra1`, set in `vercel.json`), next to the Genesys EU API.

## Security

- **Who can get in:** sign-in is your Genesys login. Email and org allowlists are checked at sign-in, on refresh and on every request; after you change them, redeploy. Only the production address answers: older deployment and preview URLs are refused.
- **Access:** the agent works with your permissions in one org per connection. `execute` can only read; changes go through `execute_write`, which is marked destructive.
- **The sandbox:** code runs in a fresh QuickJS WASM sandbox per call. It has no network, no file system and no token. Its only doors are `genesys.request()`, which checks the path, adds the token and enforces limits (55 s, 64 MB, 100 calls), `genesys.fetchSigned()`, which only follows a presigned URL that Genesys returned in the same run, and never sends a token, and `genesys.transfer()` (`execute_write` only), which streams a file from one such URL to another on the server, so the bytes never enter the sandbox.
- **Never-allowed writes:** changes to roles and grants, OAuth clients, org trusts, integration credentials, passwords, identity providers and org security settings are refused before they reach Genesys, even in `execute_write`. `WRITE_DENY_EXTRA` adds to the list.
- **Before-state:** before each PUT, PATCH or DELETE in `execute_write`, the server GETs the same path and gives back what was there beside the result, so you can see what changed and put it back. Nothing is stored. A DELETE cannot be truly undone: a recreated object gets a new id. For bulk changes the agent can ask for `summary` (version and name only) or `off` (no reads) ([details](docs/tools.md#before-state)).
- **Audit log:** every call writes one JSON line to the server log (Vercel's logs): tool, user id, org ids, method, the path with ids as `:id`, status and time; for a transfer the two hosts and the source org. The GET before a write is marked as a before-state read. No bodies, query strings, headers, tokens, signed URLs or personal data.
- **No stored state:** clients, codes and tokens are AES-256-GCM sealed into what the client holds. There is no database to leak.
- **Secrets:** you type them on this server's page. The agent only handles a sealed reference, and the value is blanked out of everything it sees.

Threat model and known limits: [SECURITY.md](SECURITY.md).

## Documentation

- [Getting started](docs/getting-started.md): deploy with `npm run setup` and create the Genesys OAuth client
- [Connecting clients](docs/connecting-clients.md): claude.ai, Claude Desktop, Claude Code, Cursor
- [Partner orgs](docs/partner-orgs.md): the orgs that trust yours, and the `org` input
- [Tools reference](docs/tools.md): each tool, its inputs and what the agent sees
- [Secrets](docs/secrets.md): handing over an API key the agent never sees
- [Configuration reference](docs/configuration.md): every environment variable and its default
- [Running locally and outside Vercel](docs/self-hosting.md)
- [Security model](docs/security.md)
- [Troubleshooting](docs/troubleshooting.md)

## Development

```bash
npm install
npm test                 # 200+ tests, including the full sign-in and an end-to-end MCP session
npm run typecheck
npm run dev              # needs .env.local, see .env.example
npm run catalog          # rebuild catalog/ from the live spec (a weekly workflow opens a PR)
```

To run outside Vercel: `npm run build && node .next/standalone/server.js` on Node 22 ([details](docs/self-hosting.md)).

## Hosting note

Vercel's Hobby plan is free and never bills; it pauses at its limits. Its terms allow only non-commercial use, so for client work use Vercel Pro or any Node 22 host.

## License

[MIT](LICENSE). The pages use General Sans by the Indian Type Foundry, from Fontshare, under the ITF Free Font License.
