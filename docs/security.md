# Security model

The threat model, what protects against each threat, and the residual risks are in [SECURITY.md](../SECURITY.md). In short:

- **Sign-in** is your Genesys login. `ALLOWED_EMAILS` and `ALLOWED_ORG_IDS` are checked at sign-in, on every token refresh and on every MCP request.
- **Rights** are your own Genesys role in the org, narrowed by the OAuth client's scopes. In a partner org they are the roles that org granted yours.
- **Code** runs in a fresh QuickJS WASM sandbox per call, with no network, no file system and no token. `genesys.request()` is its only way out.
- **State**: none on the server. Client ids, codes, tokens and secret references are AES-256-GCM sealed into what the client holds.
- **Secrets** are typed on this server's page; the agent handles a sealed reference only, and the value is redacted from everything it sees.

Report a vulnerability through GitHub's private vulnerability reporting on the repository, not in a public issue.
