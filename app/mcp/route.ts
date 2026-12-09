import { createMcpHandler, withMcpAuth } from "mcp-handler";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { config } from "@/lib/config";
import { registerTools } from "@/lib/mcp/server";
import { verifyAccessToken } from "@/lib/oauth/verify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const INSTRUCTIONS =
  "Genesys Cloud Platform API for the signed-in person, in their home org or any org that trusts it. Find operations with search, read their inputs with describe, " +
  "then call them in code with execute (read-only) or execute_write (changes data; tell the person what will change first). " +
  "Every tool that acts takes org: the name or id of a customer org that trusts the person's home org, from the orgs tool; " +
  "without it, calls go to the home org. When the person says to work in an org, pass that org on every call until they say otherwise. " +
  "Each result starts with the org it ran in. Call whoami if unsure which org you are acting in.";

const mcp = createMcpHandler(registerTools, {
  serverInfo: { name: "genesys-cloud-mcp", version: "0.1.0" },
  instructions: INSTRUCTIONS,
});

async function verify(_req: Request, bearer?: string): Promise<AuthInfo | undefined> {
  if (!bearer) return undefined;
  const claims = await verifyAccessToken(bearer);
  if (!claims) return undefined;
  return {
    token: bearer,
    clientId: claims.clientId,
    scopes: [],
    resource: new URL(`${config().publicUrl}/mcp`),
    extra: { claims },
  };
}

const handler = (req: Request) =>
  withMcpAuth(mcp, verify, {
    required: true,
    resourceMetadataPath: "/.well-known/oauth-protected-resource/mcp",
    resourceUrl: config().publicUrl,
  })(req);

export { handler as GET, handler as POST, handler as DELETE };
