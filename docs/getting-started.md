# Getting started

You need admin rights in one Genesys Cloud org in the region you work in, a free Vercel account and Node 22. It takes about 10 minutes.

## Deploy with `npm run setup`

```bash
git clone https://github.com/matthiasbigl/genesys-cloud-mcp && cd genesys-cloud-mcp
npm install
npm run setup
```

The script runs six steps:

1. **Vercel account.** Signs you in to Vercel if needed.
2. **Vercel project.** Links this folder to an existing project or creates one. The project name becomes the address `https://<name>.vercel.app`; you can type another https address, such as a custom domain.
3. **Genesys Cloud region.** Pick from the list (Frankfurt, `mypurecloud.de`, is the default).
4. **Genesys OAuth client.** Shows the redirect URI to enter in Genesys (next section), then asks for the Client ID and the Client Secret. The secret is hidden as you type.
5. **Who may use it.** Your Genesys login email (several, comma separated, work too), the org ids if you know them (`*` for any org), and whether the agent may change data.
6. **Save and deploy.** Stores the settings as Vercel environment variables (the client secret as sensitive) and deploys to production. Then it prints the connector URL, `https://<name>.vercel.app/mcp`.

If you left the org ids empty, the script waits: connect once from your MCP client, and the sign-in page says **Not allowed** and shows your org id. Paste the id into the script and it redeploys. You can also press Enter and run `npm run setup` again later.

Run `npm run setup` again any time to change a setting or add an org. Settings left at their default are not stored, so the server's defaults apply ([configuration](configuration.md)).

Nothing is written to the repository. The script calls the Vercel CLI through `npx`.

## The Genesys OAuth client

Create it in any org you administer in the region: **Admin → Integrations → OAuth → Add Client**.

| Field | Value |
|---|---|
| Grant type | **Code Authorization** |
| Authorized redirect URI | `<PUBLIC_URL>/oauth/callback`, e.g. `https://<name>.vercel.app/oauth/callback` |
| Scopes | The API areas the agent may use |

A scope without `:readonly` (for example `routing`) allows reading and writing in that area; `routing:readonly` allows reading only. The scopes only narrow what a token can do. The agent's effective rights are still those of your own Genesys role in the org you sign in to, so it can never do more than you can.

One client serves every org in its region: you pick the org at sign-in. A customer org may need to approve the app once under **Admin → Integrations → OAuth → Authorized Applications**.

For more than one region, create a client in each region and set it as `GENESYS_CLIENT_ID__<REGION>` and `GENESYS_CLIENT_SECRET__<REGION>` ([configuration](configuration.md#regions)).

## Without a terminal

Click **Deploy with Vercel** in the README and fill in `GENESYS_CLIENT_ID`, `GENESYS_CLIENT_SECRET` and `ALLOWED_EMAILS`. Then open the site. Its checklist shows what is still missing and the redirect URI to enter in Genesys. After the first sign-in shows your org id, add it as `ALLOWED_ORG_IDS` in Vercel under **Settings → Environment Variables** and redeploy.

## The landing page

The server's own address shows a status page:

- **Ready**: every setting is in place. The page shows the connector URL with a copy button, how to connect, and a setup checklist.
- **One step left**: no org is allowed yet (`ALLOWED_ORG_IDS` is empty). Connect and sign in once to get your org id.
- **Setup incomplete** (HTTP 503): a required setting is missing or wrong. The page names it and shows the redirect URI for Genesys.

The page never shows a secret, an email address or an org id.

Next: [connect a client](connecting-clients.md).
