import type { AuthInfo, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeOperation, describeSchema, searchOperations } from "@/lib/catalog";
import { config } from "@/lib/config";
import { findRegion } from "@/lib/regions";
import { inspectSecretRefTool, requestSecretTool } from "@/lib/secrets/tools";
import type { AccessClaims } from "@/lib/session";
import { executeCode, type ExecuteOutcome } from "./execute";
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

function renderOutcome(s: AccessClaims, o: ExecuteOutcome) {
  const parts = [where(s)];
  if (o.calls.length) parts.push(`API calls: ${o.calls.map((c) => `${c.method} ${c.path} → ${c.status ?? "failed"}`).join("; ")}`);
  if (o.logs.length) parts.push(`Logs:\n${o.logs.join("\n")}`);
  parts.push(o.ok ? `Result:\n${json(o.value ?? null)}` : `Error: ${o.error}`);
  return text(parts.join("\n\n"), !o.ok);
}

const CODE_HELP =
  "Write the body of an async JavaScript function; `return` the result. Call the API with " +
  "`await genesys.request({ method, path, query, body })`, which resolves to `{ status, body, headers }`. " +
  "path is a concrete /api/v2/... path from the catalog, query a flat object. Up to 50 calls per run, 30 s. " +
  "Return only what is needed: filter and aggregate in code. A secret ref from request_secret goes in a body or query as `{ \"$secret\": \"<ref>\" }`.";

export function registerTools(server: McpServer): void {
  server.registerTool(
    "whoami",
    {
      title: "Who and where am I",
      description: "Shows which Genesys Cloud org, region and user this connection acts as (in the org you name, or your home org).",
      inputSchema: z.object({ org: ORG_FIELD }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    orgErrors(async ({ org }: { org?: string }, ctx) => text(where(sessionIn(ctx, org)))),
  );

  server.registerTool(
    "orgs",
    {
      title: "Orgs this connection can work in",
      description:
        "Lists the Genesys Cloud orgs you can act in: your home org and every org that trusts it (customer orgs that authorized your partner org). Pass one as org to execute, execute_write and the other tools; without org they act in your home org.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const choices = orgChoices(session(ctx));
      const lines = choices.map((o) => `- ${o.name} (${o.id})${o.home ? " — home org, the default" : ""}`);
      const tail = choices.length === 1 ? "\n\nNo other org trusts your home org, or none was collected at sign-in. Reconnect after a customer org authorizes yours." : "";
      return text(`Orgs you can work in:\n${lines.join("\n")}${tail}`);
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
      description: `Run JavaScript in a sandbox against one org: your home org, or the one you pass as org. Only operations that read data are allowed. ${CODE_HELP}`,
      inputSchema: z.object({ code: z.string().min(1).max(50_000), org: ORG_FIELD }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    orgErrors(async ({ code, org }: { code: string; org?: string }, ctx) => {
      const s = sessionIn(ctx, org);
      return renderOutcome(s, await executeCode(s, code, "read"));
    }),
  );

  if (config().writesEnabled) {
    server.registerTool(
      "execute_write",
      {
        title: "Run code that may change data in Genesys Cloud",
        description: `Like execute, but operations that create, change or delete data are allowed. Acts with the person's full rights in the signed-in org: say what will change before calling. ${CODE_HELP}`,
        inputSchema: z.object({ code: z.string().min(1).max(50_000), org: ORG_FIELD }),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      },
      orgErrors(async ({ code, org }: { code: string; org?: string }, ctx) => {
        const s = sessionIn(ctx, org);
        return renderOutcome(s, await executeCode(s, code, "write"));
      }),
    );
  }

  server.registerTool(
    "request_secret",
    {
      title: "Ask the person for a secret",
      description:
        "When an API call needs a secret (API key, password), ask the person for it without ever seeing it: returns a link where they type it; they paste back a sealed ref you pass as { \"$secret\": \"<ref>\" }.",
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
      description: "Tells whether a pasted secret ref is valid for this person and org, its name and expiry. Never reveals the value.",
      inputSchema: z.object({ ref: z.string().max(16_384), org: ORG_FIELD }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    orgErrors(async ({ ref, org }: { ref: string; org?: string }, ctx) => text((await inspectSecretRefTool(sessionIn(ctx, org), ref)).text)),
  );
}
