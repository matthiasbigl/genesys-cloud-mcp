# Security model

The threat model, what protects against each threat, and the residual risks are in [SECURITY.md](../SECURITY.md). In short:

- **Sign-in** is your Genesys login. `ALLOWED_EMAILS` and `ALLOWED_ORG_IDS` are checked at sign-in, on every token refresh and on every MCP request.
- **Rights** are your own Genesys role in the org, narrowed by the OAuth client's scopes. In a partner org they are the roles that org granted yours.
- **Code** runs in a fresh QuickJS WASM sandbox per call, with no network, no file system and no token. `genesys.request()` is its way out, plus `genesys.fetchSigned()` for presigned URLs a Genesys response gave in the same run, which never carries a token. `genesys.transfer()` (`execute_write` only) streams a file from one such URL to another on the server, up to `TRANSFER_MAX_MB`, without the bytes entering the sandbox.
- **One org per run.** To copy a file between orgs, a run in the source org returns `genesys.handle(url)`, a sealed handle bound to you and your home org that lasts 15 minutes; a second run in the target org passes it to `transfer`. This lets data move between orgs you can reach, only through `execute_write`.
- **Writes that change rights** (roles, grants, OAuth clients, org trusts, credentials, passwords, identity providers, org security settings) are refused in the bridge, even in `execute_write`. `WRITE_DENY_EXTRA` adds paths; nothing removes the built-in ones.
- **Audit log**: one JSON line per call in the server log, with the user id, org ids, method, path template (ids as `:id`), status and time; for a transfer the two hosts and the source org. It holds no bodies, query strings, headers, tokens, signed URLs or personal data.
- **Before-state**: before each PUT, PATCH or DELETE in `execute_write`, the server GETs the same path and returns it beside the result, so a change can be checked and put back. It is not stored, and its audit line is marked `beforeState`. For bulk changes the agent can ask for `summary` (version and name only) or `off` (no reads, no rollback data).
- **No masking** of what the agent reads: it sees Genesys data as your roles allow, customer data included. Only the audit log is kept free of personal data.
- **State**: none on the server. Client ids, codes, tokens and secret references are AES-256-GCM sealed into what the client holds.
- **Secrets** are typed on this server's page; the agent handles a sealed reference only, and the value is redacted from everything it sees.

Report a vulnerability through GitHub's private vulnerability reporting on the repository, not in a public issue.
