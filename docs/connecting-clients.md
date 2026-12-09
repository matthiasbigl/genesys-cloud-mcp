# Connecting clients

Every client connects to the same URL, `<PUBLIC_URL>/mcp`, and signs in with OAuth. The landing page shows the URL with a copy button.

## What a sign-in looks like

1. The client opens this server's consent page. It names the app, where its name comes from, and the address it returns to. Pick the region and click **Allow and sign in**.
2. You sign in to Genesys Cloud and pick the org, if your login has more than one.
3. If orgs trust your home org, the browser passes through one Genesys redirect for each of them ([partner orgs](partner-orgs.md)).
4. The browser returns to the client, which now holds a token for this server.

Allow only a connection you started yourself just now.

## One connection per sign-in

A connection acts in the home org you signed in to, plus the orgs that trust it. To work in another home org, for example a second org where you have your own login, or an org in another region, add the connector a second time and sign in there.

## claude.ai and Claude Desktop

**Settings → Connectors → Add custom connector**, then paste the URL. Claude Desktop uses the same connectors as claude.ai. The connection runs from Claude's servers, so the server must be reachable from the internet over https.

## Claude Code

```bash
claude mcp add --transport http genesys https://<name>.vercel.app/mcp
```

Then run `/mcp` in Claude Code and pick the server to sign in. Claude Code returns to `http://localhost:<port>/...`, which the default `ALLOWED_REDIRECT_URIS` accept.

## Cursor

Add the server to `.cursor/mcp.json` (one project) or `~/.cursor/mcp.json` (all projects):

```json
{
  "mcpServers": {
    "genesys": { "url": "https://<name>.vercel.app/mcp" }
  }
}
```

Cursor shows a sign-in button for the server. Its `cursor://anysphere.cursor-mcp/oauth/callback` and `cursor://anysphere.cursor-retrieval/oauth/...` callbacks are in the default `ALLOWED_REDIRECT_URIS`.

## Other clients

The server supports OAuth 2.1 with PKCE (S256) and the MCP discovery documents (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`). A client can register itself (`POST /oauth/register`) or use a Client ID Metadata Document: an https URL as its `client_id`. In both cases its redirect URI must start with one of the prefixes in `ALLOWED_REDIRECT_URIS`; set that variable to add your client's callback ([configuration](configuration.md)).

On the consent page, a client with a metadata document shows "published by" and the host the document came from. A self-registered client shows "registered itself; the name is its own claim".

## Read-only and write

`execute` can only read. `execute_write` can change data, and clients see it as destructive, so most ask you before each call. With `ENABLE_WRITES=false` the server does not offer `execute_write` at all.
