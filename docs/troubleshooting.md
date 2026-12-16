# Troubleshooting

## "Not allowed" after signing in

The page shows the org you signed in to, by name and id. Your login or that org is not on the allowlist, and the Genesys token from this sign-in has been revoked.

- **Your own org, first sign-in:** add the id to `ALLOWED_ORG_IDS`. Paste it into the still-running `npm run setup`, or run it again, or set the variable in Vercel and redeploy. Then connect again.
- **The org is allowed already:** check that your Genesys login email is in `ALLOWED_EMAILS`. The same page appears when the email is missing.
- **You just changed a setting in Vercel:** a deployment keeps the values it was built with. Redeploy.
- **Your Genesys session was in a customer org:** see the next section.

## Sign-in lands in the wrong org

Genesys signs you in to whichever org your browser session is in. If that is a customer org, the server notices (Genesys reports the token's home org) and signs you in to your home org once more, with `target=<home org id>`. If that still lands elsewhere, or your home org is not in `ALLOWED_ORG_IDS`, you see **Not allowed** with the home org's id.

If your login belongs to several orgs, pick the right one on the Genesys org picker. To start clean, sign out of Genesys Cloud in that browser, or connect from a private window.

## A partner org is missing

The orgs that trust yours are collected at sign-in only. Reconnect after a customer authorizes your org. An org is also left out when its trust is disabled, when it is beyond the first 20 that trust yours, when its sign-in fails, or when its token would expire within 10 minutes. The `orgs` tool shows what the connection has.

## An org disappeared

An org that was in the connection is gone after a while, and calls naming it answer `No org "<name>" in this connection`. Its Genesys token could not be refreshed and the previous one expired. Reconnect the connector to collect the orgs again.

To see why, search the Vercel logs for `trusted_org_refresh` with that org's id. `reason` says what failed: `no_refresh_token` (Genesys gave none at sign-in; check that the OAuth client may issue refresh tokens), `genesys_status_<n>` (Genesys refused the refresh, for example because the trust was revoked) or `org_mismatch` (the refreshed token acted in another org). The `sign_in_orgs` line of the sign-in lists the orgs that got no refresh token.

## HTTP 421: "This deployment does not serve this address"

The server answers only at the host of `PUBLIC_URL`. Older deployment URLs and preview URLs on Vercel get 421, so that an old deployment cannot keep an old allowlist alive. Use the production address. If you added a custom domain, set `PUBLIC_URL` to it, redeploy, add `<new address>/oauth/callback` to the Genesys client, and add the connector again with the new URL. Locally, `127.0.0.1:3000` gets 421 when `PUBLIC_URL` says `localhost:3000`.

## "This sign-in expired or was started in another browser"

A sign-in must finish within 10 minutes, in the browser that started it (a cookie binds the steps). Start again from your client.

## The connection stops working

- An access token lives at most 1 hour, or less if the Genesys token inside expires sooner. The client refreshes it on its own, if Genesys issued a refresh token for the OAuth client.
- A sign-in lasts at most 30 days, however often it is refreshed. In its last hour the server issues no new refresh token, so the client has to sign in again. Reconnect.
- A refresh also fails when you were removed from an allowlist, when the Genesys token was revoked, or when the sealing key changed. Reconnect.
- A run says `Note: Genesys rejected the sign-in for org <name> (expired or revoked)`: Genesys answered 401 (`bad.credentials`) to that org's token: it expired or was revoked, for example by the org's idle token timeout or a trust the customer withdrew. Reconnect. `orgs` shows which orgs are affected.

## The landing page says "Setup incomplete"

A required setting is missing or invalid, and the page names it. Set it and redeploy ([configuration](configuration.md)).

## `execute` refuses an operation

`execute` calls only operations the catalog marks read-only. The error names the operation and points to `execute_write`. Ten search endpoints, such as `POST /api/v2/groups/search`, lack a `:readonly` scope in the spec, so they need `execute_write` too.

A Genesys 403 means the OAuth client's scopes or your role do not allow the call in that org.

## An upload fails with `upload.permissions` in a customer org

Through org trust you may hold only group-level access in the customer org, and uploads to `/uploads/v2/` (scripts, contact lists, prompts) need user-level permissions there. The run says so in a `Note:` line. Ask the customer org's admin to grant the permissions to your trustee user.
