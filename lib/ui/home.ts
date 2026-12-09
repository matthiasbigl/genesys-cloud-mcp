import meta from "@/catalog/meta.json";
import { ConfigError, loadConfig, type Config } from "@/lib/config";
import { escapeHtml, renderPage } from "./page";

type Env = Record<string, string | undefined>;
type Step = { done: boolean; title: string; detail: string };

const fmt = new Intl.NumberFormat("en");

function sourceLink(env: Env): string {
  const owner = env.VERCEL_GIT_REPO_OWNER;
  const slug = env.VERCEL_GIT_REPO_SLUG;
  if (!owner || !slug || env.VERCEL_GIT_PROVIDER !== "github") return "Self-hosted MCP server for Genesys Cloud";
  const url = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(slug)}`;
  return `Self-hosted MCP server for Genesys Cloud · <a href="${escapeHtml(url)}">Source</a>`;
}

function publicOrigin(env: Env): string | null {
  const raw = env.PUBLIC_URL?.trim() || (env.VERCEL_PROJECT_PRODUCTION_URL?.trim() ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL.trim()}` : "");
  try {
    return raw ? new URL(raw).origin : null;
  } catch {
    return null;
  }
}

const isSet = (env: Env, name: string) => Boolean(env[name]?.trim());

/** What is configured, as the person setting the server up reads it. Never shows a secret or personal value. */
function steps(env: Env, cfg: Config | null): Step[] {
  const origin = publicOrigin(env);
  const emails = (env.ALLOWED_EMAILS ?? "").split(/[,\s]+/).filter(Boolean).length;
  const client = isSet(env, "GENESYS_CLIENT_ID") && isSet(env, "GENESYS_CLIENT_SECRET");
  const orgs = cfg?.allowedOrgIds;
  return [
    {
      done: origin !== null,
      title: "Address",
      detail: origin ? escapeHtml(new URL(origin).host) : "Set <code>PUBLIC_URL</code>, or deploy on Vercel to use the project's domain",
    },
    {
      done: client,
      title: "Genesys OAuth client",
      detail: client
        ? cfg
          ? cfg.regions.map((r) => escapeHtml(r.label)).join(", ")
          : "Set"
        : "Set <code>GENESYS_CLIENT_ID</code> and <code>GENESYS_CLIENT_SECRET</code>: a Code Authorization client with the redirect URI below",
    },
    {
      done: emails > 0,
      title: "Who may sign in",
      detail: emails > 0 ? `${emails} email${emails === 1 ? "" : "s"}` : "Set <code>ALLOWED_EMAILS</code> to your Genesys login email",
    },
    {
      done: orgs === null || (orgs !== undefined && orgs.size > 0),
      title: "Orgs",
      detail:
        orgs === null
          ? "Any org"
          : orgs && orgs.size > 0
            ? `${orgs.size} org${orgs.size === 1 ? "" : "s"}`
            : "None yet: connect and sign in once, the page then shows the org id to add to <code>ALLOWED_ORG_IDS</code>",
    },
  ];
}

function checklist(items: Step[]): string {
  return (
    `<ul class="checks">` +
    items.map((s) => `<li class="${s.done ? "ok" : "todo"}"><b>${escapeHtml(s.title)}</b><span>${s.detail}</span></li>`).join("") +
    `</ul>`
  );
}

function copyRow(id: string, value: string): string {
  return `<div class="copy"><code id="${id}">${escapeHtml(value)}</code><button type="button" data-copy="${id}">Copy</button></div>`;
}

function setupPage(error: string, env: Env): Response {
  const origin = publicOrigin(env);
  const body =
    `<span class="status bad">Setup incomplete</span>` +
    `<h1 style="margin-top:14px">Finish setting up this server</h1>` +
    checklist(steps(env, null)) +
    `<p class="error">${escapeHtml(error)}</p>` +
    (origin ? `<h2>Redirect URI for the Genesys OAuth client</h2>${copyRow("cb", `${origin}/oauth/callback`)}` : "") +
    `<h2>Quickest way</h2><p>From a checkout of the repository, run <code>npm run setup</code>: it asks for each value, stores it in Vercel and redeploys.</p>` +
    `<p class="muted">Or set the variables in Vercel under Settings → Environment Variables and redeploy.</p>`;
  return renderPage("Genesys Cloud MCP: setup", body, { status: 503, copy: true, footer: sourceLink(env) });
}

/** The landing page: what this server is, the connector URL, how to connect, and what is still to set up. */
export function homePage(env: Env = process.env): Response {
  let cfg: Config;
  try {
    cfg = loadConfig(env);
  } catch (e) {
    return setupPage(e instanceof ConfigError ? e.message : "The configuration could not be read.", env);
  }
  const regions = cfg.regions.map((r) => r.label);
  const noOrgYet = cfg.allowedOrgIds !== null && cfg.allowedOrgIds.size === 0;
  const body =
    (noOrgYet ? `<span class="status warn">One step left</span>` : `<span class="status">Ready</span>`) +
    `<h1 style="margin-top:14px">Your agent, working in Genesys Cloud as you</h1>` +
    `<p class="lede">The agent searches the Genesys Cloud Platform API and runs short programs against it in a sandbox. ` +
    `You sign in with your own Genesys login, so it can do what you can do in the org you pick, and nothing more. Nothing is installed in your orgs.</p>` +
    `<h2>Connector URL</h2>${copyRow("mcp-url", `${cfg.publicUrl}/mcp`)}` +
    `<h2>Connect</h2><ol class="steps">` +
    `<li>In Claude, open <b>Settings → Connectors → Add custom connector</b> and paste the URL.</li>` +
    `<li>Pick the region, sign in to Genesys Cloud, and pick the org.` +
    (noOrgYet
      ? ` The first time, the page shows your org id: add it to <code>ALLOWED_ORG_IDS</code> (or run <code>npm run setup</code> again) and connect once more.`
      : "") +
    `</li><li>Ask, for example: <i>“Which queues in this org have no members?”</i></li></ol>` +
    `<h2>This server</h2><div class="facts">` +
    `<div class="fact"><b>${fmt.format(meta.counts.operations)}</b><span>API operations</span></div>` +
    `<div class="fact"><b>${regions.length === 1 ? escapeHtml(regions[0]!) : `${regions.length} regions`}</b><span>${regions.length === 1 ? "region" : escapeHtml(regions.join(", "))}</span></div>` +
    `<div class="fact"><b>${cfg.writesEnabled ? "Read & write" : "Read only"}</b><span>${cfg.writesEnabled ? "changes ask first" : "writes switched off"}</span></div>` +
    `</div>` +
    `<h2>Setup</h2>${checklist(steps(env, cfg))}`;
  return renderPage("Genesys Cloud MCP", body, { copy: true, host: new URL(cfg.publicUrl).host, footer: sourceLink(env) });
}
