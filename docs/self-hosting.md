# Running locally and outside Vercel

The server is a Next.js app with `output: "standalone"`. It keeps no state, so any Node 22 host can run it.

## Build and run

```bash
npm install
npm run build
node .next/standalone/server.js
```

`npm run build` also copies `public/` (the font the pages use) into `.next/standalone/`. The API catalog is traced into the build. The server listens on port 3000; set `PORT` (and `HOSTNAME`) to change that.

It needs the same environment variables as on Vercel ([configuration](configuration.md)). Off Vercel there is no production domain to fall back on, so `PUBLIC_URL` is required.

To run the dev server instead: put the variables in `.env.local` (start from `.env.example`) and run `npm run dev`.

## On your own computer

```bash
PUBLIC_URL=http://localhost:3000
```

`PUBLIC_URL` must be https, except for `http://localhost` and `http://127.0.0.1`. Then:

1. Add `http://localhost:3000/oauth/callback` as a redirect URI to your Genesys OAuth client. A client can have several, so the deployed one keeps working.
2. Open the server at exactly the host in `PUBLIC_URL`. Any other host, `127.0.0.1:3000` included when `PUBLIC_URL` says `localhost`, gets HTTP 421.
3. The sign-in cookies are `Secure`. Browsers that treat `http://localhost` as a secure context accept them.

Which clients can reach it:

- **claude.ai** custom connectors, and the same connectors in Claude Desktop, connect from Claude's servers and cannot reach `localhost`.
- **Claude Code** runs on your computer: `claude mcp add --transport http genesys http://localhost:3000/mcp`.
- **Claude Desktop** through a local config entry that bridges to the URL, for example with `mcp-remote`:

  ```json
  {
    "mcpServers": {
      "genesys": { "command": "npx", "args": ["-y", "mcp-remote", "http://localhost:3000/mcp"] }
    }
  }
  ```

  It signs in through a `http://localhost:<port>` callback, which the default `ALLOWED_REDIRECT_URIS` accept.
- **Cursor** with `"url": "http://localhost:3000/mcp"` in its `mcp.json`.

For claude.ai, put an https tunnel in front of the local server, set `PUBLIC_URL` to the tunnel's address, and add `<tunnel address>/oauth/callback` to the Genesys client.

## On another host

Run the standalone server behind https and set `PUBLIC_URL` to the public address. Keep `GENESYS_CLIENT_SECRET` and `SEAL_KEY` in the host's secret store: anyone with them can mint tokens ([SECURITY.md](../SECURITY.md), residual risk 10).

The server answers only requests whose `Host` header is the host of `PUBLIC_URL`. A proxy in front must pass the original `Host` through.

Each instance remembers used authorization codes for itself only. On several instances a code could be replayed within its 60 seconds (residual risk 1); PKCE still blocks anyone without the verifier.

## Hosting cost

Vercel's Hobby plan is free and pauses at its limits instead of billing. Its terms allow only non-commercial use, so for client work use Vercel Pro or any Node 22 host.
