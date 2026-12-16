import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeOperation, describeSchema, pathWords, searchOperations } from "@/lib/catalog";
import { config } from "@/lib/config";
import { type AuditContext, BEFORE_STATE_MODES, type BeforeStateMode, createGenesysRequester } from "@/lib/genesys/request";
import { ARCHITECT_FLOW_TYPES, type FlowInfo, UI_LINK_KIND_NAMES, UI_LINK_MAX_IDS, uiLinks } from "@/lib/genesys/ui-links";
import { findRegion } from "@/lib/regions";
import { inspectSecretRefTool, requestSecretTool } from "@/lib/secrets/tools";
import type { AccessClaims } from "@/lib/session";
import { executeCode, type ExecuteOutcome, matchOperation } from "./execute";
import { signInRejected } from "./notes";
import { actIn, orgChoices } from "./orgs";

const MAX_TEXT = 24_000;

type Ctx = { http?: { authInfo?: AuthInfo } };

function session(ctx: Ctx): AccessClaims {
  const claims = ctx.http?.authInfo?.extra?.claims as AccessClaims | undefined;
  if (!claims) throw new Error("not signed in");
  return claims;
}

const ORG_FIELD = z
  .string()
  .max(200)
  .optional()
  .describe("Org to act in: a name or id from the orgs tool (e.g. 'BAWAG Group'). Leave out for your home org.");

class OrgError extends Error {}

/** The session for the org a call names, or an error result naming the orgs there are. */
function sessionIn(ctx: Ctx, org: string | undefined): AccessClaims {
  const picked = actIn(session(ctx), org);
  if (!picked.ok) throw new OrgError(picked.error);
  return picked.session;
}

function orgErrors<A>(fn: (args: A, ctx: Ctx) => Promise<ReturnType<typeof text>>) {
  return async (args: A, ctx: Ctx) => {
    try {
      return await fn(args, ctx);
    } catch (e) {
      if (e instanceof OrgError) return text(e.message, true);
      throw e;
    }
  };
}

/** The person's id and home org, never their name or email: the audit log keeps no personal data. */
function auditFor(ctx: Ctx, tool: string): AuditContext {
  const home = session(ctx);
  return { tool, userId: home.sub, homeOrgId: home.orgId };
}

function where(s: AccessClaims): string {
  return `Org: ${s.orgName} (${s.orgId}), region ${findRegion(s.region)?.label ?? s.region}, signed in as ${s.email}`;
}

function text(body: string, isError = false) {
  const clipped = body.length > MAX_TEXT ? `${body.slice(0, MAX_TEXT)}\n… cut at ${MAX_TEXT} characters; return less.` : body;
  return { content: [{ type: "text" as const, text: clipped }], isError };
}

function json(value: unknown): string {
  return JSON.stringify(value, null, 1);
}

const BEFORE_STATE_HEADER =
  "beforeState: what each PUT, PATCH and DELETE replaced, read by the server with a GET just before it; not part of the result. " +
  "To roll back, GET the object for its current version, then PUT the before state back with that version. " +
  "A DELETE cannot be truly undone: a recreated object gets a new id.";

const BEFORE_STATE_SUMMARY_HEADER =
  "beforeState (summary): the version and name of what each PUT, PATCH and DELETE replaced, read by the server with a GET just before it. " +
  'No bodies, so nothing to roll back from; run with beforeState "full" for that.';

/** The before-state block: the entries with their header, or for "off" one line saying nothing was read. */
function beforeStateText(o: ExecuteOutcome): string {
  if (o.beforeStateMode === "off") {
    return `beforeState: off. The server read nothing before the ${o.beforeState.length} PUT, PATCH and DELETE call(s) in this run, so there is no rollback data.`;
  }
  return `${o.beforeStateMode === "summary" ? BEFORE_STATE_SUMMARY_HEADER : BEFORE_STATE_HEADER}\n${json(o.beforeState)}`;
}

function renderOutcome(s: AccessClaims, o: ExecuteOutcome) {
  const parts = [where(s)];
  if (o.calls.length) {
    parts.push(`API calls: ${o.calls.map((c) => `${c.method} ${c.path} → ${c.status ?? "failed"}${c.beforeState ? " (before-state read)" : ""}`).join("; ")}`);
  }
  for (const note of o.notes) parts.push(`Note: ${note}`);
  if (o.logs.length) parts.push(`Logs:\n${o.logs.join("\n")}`);
  parts.push(o.ok ? `Result:\n${json(o.value ?? null)}` : `Error: ${o.error}`);
  const out = text(parts.join("\n\n"), !o.ok);
  // Its own block with its own cap (maxBeforeStateBytes), so neither it nor the result cuts the other.
  if (o.beforeState.length) out.content.push({ type: "text", text: beforeStateText(o) });
  return out;
}

/**
 * Whether Genesys refuses this org's token: one GET /api/v2/tokens/me, which leaves the token's
 * idle timeout as it was. Any other answer, or no answer, counts as not refused.
 */
async function tokenRejected(s: AccessClaims, audit: AuditContext): Promise<boolean> {
  const requester = createGenesysRequester({ session: s, mode: "read", matchOperation, pathWords: pathWords(), audit: { context: audit } });
  try {
    const { status } = await requester.request({ method: "GET", path: "/api/v2/tokens/me", query: { preserveIdleTTL: true } });
    return status === 401;
  } catch {
    return false;
  }
}

const CODE_HELP =
  "Write the body of an async JavaScript function; `return` the result. Call the API with " +
  "`await genesys.request({ method, path, query, body, headers })`, which resolves to `{ status, body, headers }`. " +
  "path is a concrete /api/v2/... path from the catalog, query a flat object, headers optional and only Accept, Accept-Language, If-Match, If-None-Match and Idempotency-Key " +
  "(a data action's template, GET /api/v2/integrations/actions/{actionId}/templates/requesttemplate.vm, needs headers: { Accept: 'text/plain' }); a body that is not JSON comes back as a string. " +
  "`await genesys.paginate({ path, query, maxItems })` GETs every page (pageNumber/pageCount, nextUri or cursor) and returns the items; each page is a call. " +
  "`await genesys.waitFor({ path, query, done, intervalMs, timeoutMs })` polls an async job (script upload status, flow import and export jobs, analytics and audit queries, data table jobs) with a GET every intervalMs (default 2000, at most 5000) " +
  "until done(body) is true, and returns the last body; without done it stops at a terminal state or status (Complete, Completed, Success, Succeeded, Fulfilled, Failed, Failure, Cancelled, Error, Expired and the like) or a script upload's succeeded. " +
  "Each poll is a call; it throws when timeoutMs passes and never runs past the run's end. " +
  "`await genesys.sleep(ms)` waits up to 5000 ms. " +
  "`await genesys.fetchSigned(url)` GETs a presigned URL that a response earlier in the same run returned verbatim (Genesys or S3 host, no token sent); it resolves to `{ status, contentType, text }` or `{ ..., base64 }` for binary, up to 5 MB. " +
  "Examples: downloadUrl of GET /api/v2/flows/export/jobs/{jobId}, downloadURI of a data table export job, url of GET /api/v2/downloads/{id} with query issueRedirect=false (contact list export uri and script export url point there). " +
  "`await genesys.handle(url)` turns such a download URL into an opaque handle (valid 15 min, for you only) that execute_write's genesys.transfer can read in a later run, in another org. " +
  "Up to 100 calls per run (fetchSigned and each page count), 55 s, a 100 KB result: cut large data such as Architect flow configurations down in code and return only what is needed. " +
  "A secret ref from request_secret goes in a body or query as `{ \"$secret\": \"<ref>\" }`.";

const WRITE_HELP =
  "Also here: `genesys.fetchSigned(url, { method: 'PUT' | 'POST', body | bodyBase64, contentType, headers })` uploads up to 1 MB to a presigned URL; " +
  "headers passes x-amz-* and content-md5 only, as the response's headers/uploadHeaders list them. Upload URLs: presignedUrl of POST /api/v2/flows/jobs (flow YAML import), " +
  "uploadURI of POST /api/v2/flows/datatables/{id}/import/jobs (CSV), url of POST /api/v2/knowledge/documentuploads. " +
  "File uploads to /uploads/v2/... (e.g. /uploads/v2/scripter, /uploads/v2/contactlist, a prompt resource's uploadUri path and query): " +
  "`genesys.request({ method: 'POST', path, query, form: { file: { filename, contentType, text | base64, field? }, fields: { ... } } })`, up to 1 MB. " +
  "`await genesys.transfer({ from, to, headers, method })` streams a file server-side from a download URL to an upload URL (PUT by default, up to 50 MB unless configured), so the bytes never enter the sandbox; " +
  "both URLs must come from responses in this run, or from is a handle; headers passes x-amz-* and content-md5; it resolves to `{ status, bytes }`. " +
  "A run acts in one org only, so copying between orgs takes two runs. Example, an Architect flow from DEV to PROD: run 1 in DEV POSTs /api/v2/flows/export/jobs (a write in the catalog, so execute_write; execute can read a job already started), " +
  "waits with genesys.waitFor on GET /api/v2/flows/export/jobs/{jobId} until its status is Success, and returns genesys.handle(downloadUrl); run 2 in PROD (execute_write) POSTs /api/v2/flows/jobs, " +
  "then transfer({ from: handle, to: presignedUrl, headers }) and waits on GET /api/v2/flows/jobs/{jobId}. Data tables the same way: downloadURI of the export job, uploadURI with uploadHeaders of the import job. " +
  "Before each PUT, PATCH or DELETE the server GETs the same path and returns what was there in a separate beforeState section of the result (up to 50 KB in all); the code does not see it. " +
  "Each such GET counts as a call. For bulk changes use the beforeState input: 'summary' gives only method, path, status, version and name per write (the GETs still count), 'off' reads nothing (no extra calls, no rollback data); 'full' is the default. " +
  "To roll back, GET the object for its current version (Genesys uses optimistic version numbers), then PUT the before state back with it. A DELETE cannot be truly undone: a recreated object gets a new id. " +
  "Writes that change roles, grants, OAuth clients, trusts, credentials, passwords, identity providers or org security settings are always refused.";

const UPLOAD_HELP =
  "File uploads go to /uploads/v2/... (scripts, contact lists, DNC lists, prompt audio) with `form: { file: { filename, contentType, text | base64 }, fields }`; search \"upload\" lists them and describe shows each one's form fields.";

export function registerTools(server: McpServer): void {
  server.registerTool(
    "whoami",
    {
      title: "Who and where am I",
      description:
        "Shows which Genesys Cloud org, region and user this connection acts as (in the org you name, or your home org), and whether Genesys still accepts the sign-in there.",
      inputSchema: z.object({ org: ORG_FIELD }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    orgErrors(async ({ org }: { org?: string }, ctx) => {
      const s = sessionIn(ctx, org);
      if (await tokenRejected(s, auditFor(ctx, "whoami"))) return text(`${where(s)}\n\n${signInRejected(s.orgName)}`, true);
      return text(where(s));
    }),
  );

  server.registerTool(
    "orgs",
    {
      title: "Orgs this connection can work in",
      description:
        "Lists the Genesys Cloud orgs this connection can act in: the home org and every customer org that trusts it (authorized the home org as a partner), and says where Genesys no longer accepts the sign-in. Pass a name or id as org to execute, execute_write, whoami, request_secret or inspect_secret_ref; without org they act in the home org.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const home = session(ctx);
      const audit = auditFor(ctx, "orgs");
      const orgs = await Promise.all(
        orgChoices(home).map(async (o) => {
          const picked = actIn(home, o.id);
          return { ...o, rejected: picked.ok && (await tokenRejected(picked.session, audit)) };
        }),
      );
      const lines = orgs.map((o) => `- ${o.name} (${o.id})${o.home ? ": home org, the default" : ""}${o.rejected ? ": sign-in rejected" : ""}`);
      const notes = orgs.filter((o) => o.rejected).map((o) => signInRejected(o.name));
      const tail = orgs.length === 1 ? "\n\nNo other org trusts your home org, or none was collected at sign-in. Reconnect after a customer org authorizes yours." : "";
      return text(`Orgs you can work in:\n${lines.join("\n")}${notes.length ? `\n\n${notes.join("\n")}` : ""}${tail}`);
    },
  );

  server.registerTool(
    "search",
    {
      title: "Search the Genesys Cloud API",
      description:
        "Find Genesys Cloud Platform API operations by plain words (e.g. 'queue members', 'conversation details query'), a path or an operationId. Returns method, path, operationId and whether execute (read-only) may call it.",
      inputSchema: z.object({
        query: z.string().min(1).max(300),
        tag: z.string().max(100).optional(),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
        readOnly: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, ...opts }) => {
      const hits = searchOperations(query, opts);
      return text(hits.length ? json(hits) : "No operation matched. Try other words.");
    },
  );

  server.registerTool(
    "describe",
    {
      title: "Describe an API operation or schema",
      description:
        "Full detail of one Genesys Cloud API operation by operationId: parameters, request body and response schema, required scopes, readOnly. Or pass schema to read one schema by name.",
      inputSchema: z.object({
        operationId: z.string().max(200).optional(),
        schema: z.string().max(200).optional(),
        depth: z.number().int().min(0).max(4).optional(),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ operationId, schema, depth }) => {
      if (operationId) {
        const op = describeOperation(operationId, depth ?? 2);
        return op ? text(json(op)) : text(`Unknown operationId ${operationId}. Use search.`, true);
      }
      if (schema) {
        const s = describeSchema(schema, depth ?? 1);
        return s ? text(json(s)) : text(`Unknown schema ${schema}.`, true);
      }
      return text("Pass operationId or schema.", true);
    },
  );

  server.registerTool(
    "execute",
    {
      title: "Run read-only code against Genesys Cloud",
      description: `Run JavaScript in a sandbox against one org: your home org, or the one you pass as org. Only operations that read data are allowed, and fetchSigned only GETs. ${CODE_HELP}`,
      inputSchema: z.object({ code: z.string().min(1).max(50_000), org: ORG_FIELD }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    orgErrors(async ({ code, org }: { code: string; org?: string }, ctx) => {
      const s = sessionIn(ctx, org);
      return renderOutcome(s, await executeCode(s, code, "read", auditFor(ctx, "execute")));
    }),
  );

  if (config().writesEnabled) {
    server.registerTool(
      "execute_write",
      {
        title: "Run code that may change data in Genesys Cloud",
        description: `Like execute, but operations that create, change or delete data are allowed. Acts with the person's full rights in that org: tell the person what will change before calling. ${CODE_HELP} ${WRITE_HELP} ${UPLOAD_HELP}`,
        inputSchema: z.object({
          code: z.string().min(1).max(50_000),
          org: ORG_FIELD,
          beforeState: z
            .enum(BEFORE_STATE_MODES)
            .optional()
            .describe("What the server reads before each PUT, PATCH and DELETE: full (default), summary (version and name only) or off (nothing). For bulk changes use summary or off."),
        }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      orgErrors(async ({ code, org, beforeState }: { code: string; org?: string; beforeState?: BeforeStateMode }, ctx) => {
        const s = sessionIn(ctx, org);
        return renderOutcome(s, await executeCode(s, code, "write", auditFor(ctx, "execute_write"), { beforeState }));
      }),
    );
  }

  server.registerTool(
    "ui_link",
    {
      title: "Link to an object in the Genesys Cloud web app",
      description:
        "When you tell the person about an object, give the ui_link: the URL that opens it in Genesys Cloud (Admin, Architect or Scripter) on their region's apps host, " +
        "instead of guessing a URL. Up to 50 ids of one kind per call. For a flow it reads the flow type (one GET /api/v2/flows) unless you pass flowType. " +
        "The links open in the org the browser is signed in to, so for a customer org the person switches org in the UI first; the answer says so.",
      inputSchema: z.object({
        kind: z.enum(UI_LINK_KIND_NAMES),
        id: z.union([z.string().min(1).max(200), z.array(z.string().min(1).max(200)).min(1).max(UI_LINK_MAX_IDS)]),
        flowType: z.enum(ARCHITECT_FLOW_TYPES).optional().describe("For kind flow: the type of every id (as GET /api/v2/flows gives it), to skip the lookup."),
        org: ORG_FIELD,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    orgErrors(async ({ kind, id, flowType, org }: { kind: (typeof UI_LINK_KIND_NAMES)[number]; id: string | string[]; flowType?: string; org?: string }, ctx) => {
      const s = sessionIn(ctx, org);
      const lookupFlows = async (ids: string[]) => {
        const requester = createGenesysRequester({ session: s, mode: "read", matchOperation, pathWords: pathWords(), audit: { context: auditFor(ctx, "ui_link") } });
        const { status, body } = await requester.request({ method: "GET", path: "/api/v2/flows", query: { id: ids, pageSize: ids.length } }).catch((e: unknown) => {
          throw new OrgError(`Reading the flow types failed: ${e instanceof Error ? e.message : String(e)}. Pass flowType if you know it.`);
        });
        if (status === 401) throw new OrgError(signInRejected(s.orgName));
        if (status >= 400) throw new OrgError(`Reading the flow types failed with status ${status}. Pass flowType if you know it.`);
        const entities = ((body as { entities?: { id: string; name?: string; type?: string }[] }).entities ?? []).filter((f) => f.type);
        return new Map(entities.map((f) => [f.id, { name: f.name, type: f.type } as FlowInfo]));
      };
      const result = await uiLinks({
        kind,
        ids: Array.isArray(id) ? id : [id],
        region: s.region,
        org: { id: s.orgId, name: s.orgName, home: s.orgId === session(ctx).orgId },
        flowType,
        lookupFlows,
      });
      return text(`${where(s)}\n\n${result.text}`, !result.ok);
    }),
  );

  server.registerTool(
    "request_secret",
    {
      title: "Ask the person for a secret",
      description:
        "Use when an API call needs a secret such as an API key or password. Returns a link where the person types it, so you never see the value. They paste back a sealed ref; pass it in a request body or query as { \"$secret\": \"<ref>\" }.",
      inputSchema: z.object({
        name: z.string().regex(/^[a-z0-9_-]{1,40}$/),
        description: z.string().max(300).optional(),
        org: ORG_FIELD,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    orgErrors(async ({ name, description, org }: { name: string; description?: string; org?: string }, ctx) => {
      const s = sessionIn(ctx, org);
      const result = await requestSecretTool(s, { name, description });
      return text(result.text);
    }),
  );

  server.registerTool(
    "inspect_secret_ref",
    {
      title: "Check a secret ref",
      description: "Tells whether a pasted secret ref is valid for this person and org, and gives its name and expiry. Never reveals the value.",
      inputSchema: z.object({ ref: z.string().max(16_384), org: ORG_FIELD }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    orgErrors(async ({ ref, org }: { ref: string; org?: string }, ctx) => text((await inspectSecretRefTool(sessionIn(ctx, org), ref)).text)),
  );
}
