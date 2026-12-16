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
  "Each result starts with the org it ran in. Call whoami if unsure which org you are acting in. " +
  "When you tell the person about an object (a flow, trigger, rule set, script, queue and so on), give the ui_link: the tool returns the URL that opens it in Genesys Cloud. " +
  "In code, genesys.paginate({ path, query, maxItems }) collects every page of a list, genesys.waitFor({ path, query, done, intervalMs, timeoutMs }) polls an async job until it is done, genesys.sleep(ms) (up to 5000 ms) waits, " +
  "and genesys.fetchSigned(url) downloads from a presigned URL an API response gave in the same run (uploads to one need execute_write). " +
  "To copy a file between orgs (an Architect flow from DEV to PROD), use two runs, since a run acts in one org: in the source org return genesys.handle(downloadUrl) " +
  "(GET /api/v2/flows/export/jobs/{id} gives downloadUrl), then in the target org with execute_write call genesys.transfer({ from: handle, to: presignedUrl, headers }) " +
  "(POST /api/v2/flows/jobs gives presignedUrl and headers; for data tables downloadURI, uploadURI and uploadHeaders). The file streams server-side and never reaches you. " +
  "A run makes up to 100 calls in 55 s and returns at most 100 KB: cut large data, such as an Architect flow configuration, down in code. " +
  "execute_write's result has a beforeState section: what each PUT, PATCH and DELETE replaced, read just before it. To roll back, GET the object for its current version and PUT the before state back with it; " +
  "a DELETE cannot be truly undone, since a recreated object gets a new id. For bulk changes pass beforeState 'summary' (version and name only) or 'off' (no reads, no extra calls). " +
  "A result with a Note line explains an answer, for example a sign-in Genesys rejected: tell the person. " +
  "Writes to roles, grants, OAuth clients, org trusts, credentials, passwords, identity providers and org security settings are always refused.";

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
