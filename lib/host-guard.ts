import { ConfigError, loadConfig, type Config } from "@/lib/config";

/**
 * Refuses requests to any host but PUBLIC_URL's. On Vercel every older deployment keeps
 * its own URL, its old allowlist and the same SEAL_KEY: without this, a person removed
 * from the allowlist could keep using an old deployment.
 */
export function misdirected(request: Request, cfg: Config): Response | null {
  const host = request.headers.get("host")?.toLowerCase();
  if (!host || host === new URL(cfg.publicUrl).host) return null;
  return new Response("This deployment does not serve this address. Use the server's own URL.\n", {
    status: 421,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function guardHost(request: Request, env: Record<string, string | undefined> = process.env): Response | null {
  let cfg: Config;
  try {
    cfg = loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) return null; // the landing page explains the missing setting
    throw e;
  }
  return misdirected(request, cfg);
}
