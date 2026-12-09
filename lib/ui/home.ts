import meta from "@/catalog/meta.json";
import { ConfigError, config } from "@/lib/config";
import { escapeHtml, renderPage } from "./page";

const fmt = new Intl.NumberFormat("en");

function sourceLink(env: Record<string, string | undefined>): string {
  const owner = env.VERCEL_GIT_REPO_OWNER;
  const slug = env.VERCEL_GIT_REPO_SLUG;
  if (!owner || !slug || env.VERCEL_GIT_PROVIDER !== "github") return "Self-hosted MCP server for Genesys Cloud";
  const url = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`;
  return `Self-hosted MCP server for Genesys Cloud · <a href="${escapeHtml(url)}">Source</a>`;
}

function callbackUrl(env: Record<string, string | undefined>): string | null {
  const raw = env.PUBLIC_URL?.trim() || (env.VERCEL_PROJECT_PRODUCTION_URL?.trim() ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL.trim()}` : "");
  try {
    return raw ? `${new URL(raw).origin}/oauth/callback` : null;
  } catch {
    return null;
  }
}

function setupPage(error: string, env: Record<string, string | undefined>): Response {
  const callback = callbackUrl(env);
  const body =
    `<span class="status bad">Setup incomplete</span>` +
    `<h1 style="margin-top:14px">This server is not configured yet</h1>` +
    `<p class="error">${escapeHtml(error)}</p>` +
    `<p>Set the environment variables listed in the README, then redeploy. The server stays closed until every required one is valid.</p>` +
    (callback
      ? `<h2>Redirect URI for the Genesys OAuth client</h2><div class="copy"><code id="cb">${escapeHtml(callback)}</code><button type="button" data-copy="cb">Copy</button></div>`
      : "");
  return renderPage("Genesys Cloud MCP: setup incomplete", body, { status: 503, copy: true, footer: sourceLink(env) });
}

/** The landing page: what this server is, the connector URL, and how to connect. */
export function homePage(env: Record<string, string | undefined> = process.env): Response {
  let cfg;
  try {
    cfg = config();
  } catch (e) {
    if (e instanceof ConfigError) return setupPage(e.message, env);
    return setupPage("The configuration could not be read.", env);
  }
  const mcpUrl = `${cfg.publicUrl}/mcp`;
  const regions = cfg.regions.map((r) => r.label);
  const body =
    `<span class="status">Ready</span>` +
    `<h1 style="margin-top:14px">Your agent, working in Genesys Cloud as you</h1>` +
    `<p class="lede">The agent searches the Genesys Cloud Platform API and runs short programs against it in a sandbox. ` +
    `You sign in with your own Genesys login, so it can do what you can do in the org you pick, and nothing more. Nothing is installed in your orgs.</p>` +
    `<h2>Connector URL</h2>` +
    `<div class="copy"><code id="mcp-url">${escapeHtml(mcpUrl)}</code><button type="button" data-copy="mcp-url">Copy</button></div>` +
    `<h2>Connect</h2><ol class="steps">` +
    `<li>In Claude, open <b>Settings → Connectors → Add custom connector</b> and paste the URL.</li>` +
    `<li>Pick the region, sign in to Genesys Cloud, and pick the org.</li>` +
    `<li>Ask, for example: <i>“Which queues in this org have no members?”</i></li></ol>` +
    `<h2>This server</h2><div class="facts">` +
    `<div class="fact"><b>${fmt.format(meta.counts.operations)}</b><span>API operations</span></div>` +
    `<div class="fact"><b>${regions.length === 1 ? escapeHtml(regions[0]!) : `${regions.length} regions`}</b><span>${regions.length === 1 ? "region" : escapeHtml(regions.join(", "))}</span></div>` +
    `<div class="fact"><b>${cfg.writesEnabled ? "Read & write" : "Read only"}</b><span>${cfg.writesEnabled ? "changes ask first" : "writes switched off"}</span></div>` +
    `</div>` +
    `<p class="muted" style="margin:18px 0 0">Only the people and orgs on this server's allowlist can sign in.</p>`;
  return renderPage("Genesys Cloud MCP", body, { copy: true, host: new URL(cfg.publicUrl).host, footer: sourceLink(env) });
}
