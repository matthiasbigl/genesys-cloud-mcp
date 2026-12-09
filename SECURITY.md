# Security

Report a vulnerability through GitHub's private vulnerability reporting on this repository, not in a public issue.

## What protects what

| Threat | Protection |
|---|---|
| Someone else signs in | Genesys does the login. `ALLOWED_EMAILS` and `ALLOWED_ORG_IDS` are checked at sign-in, again on every token refresh and on every MCP request. Vercel fixes settings per deployment, so a change takes effect on redeploy; requests to any host but `PUBLIC_URL`'s (older deployment URLs, previews) are refused with 421, so an old deployment cannot keep an old allowlist alive. A sign-in lasts at most 30 days however often it is refreshed |
| An admin of a foreign org creates a user with your email | `ALLOWED_ORG_IDS` is required; an org not listed is refused |
| A customer org is reached that nobody allowed | Only orgs that trust the signed-in home org are collected, read from Genesys with the home token at sign-in (`/api/v2/users/me?expand=trustors`, enabled trusts only). Each org's token is checked to act in the org asked for, else revoked and dropped. They ride inside the sealed session, so dropping the home org from `ALLOWED_ORG_IDS` cuts off its customer orgs too. A Genesys trust the customer revokes ends that org's token in Genesys; the next refresh drops it |
| A rogue MCP client steals a login | PKCE S256 is required; redirect URIs must match `ALLOWED_REDIRECT_URIS`; a consent page names the client and its redirect host; the login state is bound to a browser cookie (CSRF); the code is single-use per instance and expires in 60 s; RFC 9207 `iss` is returned |
| Tokens are read off the wire or out of storage | Everything the server hands out (client ids, codes, access and refresh tokens, secret references) is AES-256-GCM encrypted with keys derived per purpose (HKDF) from `SEAL_KEY`, or, when that is not set, from the Genesys client secret. A token of one kind is never accepted as another. The Genesys token inside is unreadable to the client |
| Code from the agent reaches the token, the network or the host | The code runs in QuickJS compiled to WASM, a fresh module per run: no `fetch`, `process`, `require`, timers or `WebAssembly`. Its only door is `genesys.request()`, which adds the token outside the sandbox. Limits: 30 s, 64 MB, 50 API calls (4 at a time), 1 MB request and 5 MB response bodies |
| Code calls something other than the Genesys API | The request path must start with `/api/v2/`; `..`, `//`, encoded slashes and dots, `?`, `#` and backslashes are refused; the final URL must be `https://<regional api host>` with exactly that path; redirects are refused |
| The agent changes data when it should only read | `execute` may call only operations the catalog marks read-only: GET and HEAD, and POSTs with a `:readonly` scope on a query or search path. Everything else needs `execute_write`, which clients show as destructive. `ENABLE_WRITES=false` removes it |
| The agent sees a secret | Secrets (at least 8 characters) are typed on a page of this server; the agent gets a sealed reference only. The value is swapped in outside the sandbox. From the first use in a run, every response, log, error and the result is redacted, inside each string of the parsed value, so code cannot read it back in the same run |
| Clickjacking, sniffing, referrer leaks | HSTS, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`, a per-page CSP on the HTML pages |

## Residual risks

These are known and accepted for a single-person deployment. Each says what would close it.

1. **A code can be replayed on another instance within 60 s.** Single use is remembered per server instance; the server is stateless by design. PKCE still requires the verifier, which only the real client has. Closing it needs a shared store.
2. **Bearer tokens are not bound to the client.** Whoever holds an access token can use it until it expires (1 hour). A stolen refresh token works once, until the person's own client refreshes first (Genesys rotates the token inside), and never beyond 30 days after sign-in. DPoP would close this once MCP clients support it.
3. **A secret reference is a bearer value until it expires** (`SECRET_TTL_SECONDS`, default 24 h). It works only for the same person in the same org, but anyone who has the person's MCP token and the reference can use it.
4. **A secret link can be filled by whoever opens it.** The link is tied to your session and expires, but it does not ask you to sign in again, so a forwarded link lets someone else set the value. Only open links your own agent gave you.
5. **A secret stored in Genesys can be read back in a later run.** If code writes a secret into a readable field (a user's title, a data table row), a later `execute` reads it in plain text: redaction knows only the secrets used in the same run. Pass secrets only to write-only fields such as credentials.
6. **Data actions and integrations can send a secret onward.** If code puts a secret into a Genesys object that calls out (a data action, a web services integration), Genesys may send it elsewhere. The redaction protects only what comes back to the agent.
7. **Client ID Metadata Documents are fetched from the client's URL.** Private and link-local addresses are refused, but a DNS answer can change between the check and the fetch (rebinding). The fetch has a short timeout and size limit and reads no response from the internal network back to the caller.
8. **The session carries a token for every org that trusts yours.** Whoever holds the MCP token can act in all of them, not just the home org, until it expires. `TRUSTED_ORGS=off` keeps a connection to the home org. During sign-in the orgs' tokens wait in sealed, HttpOnly cookies on this server's host for at most 10 minutes.
9. **A few query POSTs need `execute_write`.** Ten search endpoints (for example `POST /api/v2/groups/search`) lack a `:readonly` scope in the spec, so the read-only rule treats them as writes. This errs on the safe side.
10. **Everything rests on the sealing key** (`SEAL_KEY`, or the Genesys client secret it is derived from). Anyone with it can mint tokens for the allowed people. Keep it only in Vercel's environment variables (`npm run setup` stores the client secret as sensitive). Rotating the client secret signs everyone out. Rotate it by moving the old value to `SEAL_KEY_PREVIOUS`; this signs everyone out after the refresh tokens expire (30 days), or at once if you drop the previous key.
