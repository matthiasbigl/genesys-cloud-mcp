import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as mcpGet, POST as mcpPost } from "@/app/mcp/route";
import { FakeGenesys, PUBLIC_URL, resetState, setEnv, signIn, token } from "./oauth-helpers";

let genesys: FakeGenesys;
let accessToken: string;
const apiCalls: string[] = [];

async function rpc(method: string, params: unknown, bearer: string | null = accessToken, id = 1) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
  };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await mcpPost(new Request(`${PUBLIC_URL}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }));
  const raw = await res.text();
  const data = raw.startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))?.slice(5) ?? "null";
  return { status: res.status, headers: res.headers, body: JSON.parse(data) as { result?: any; error?: any } };
}

async function call(name: string, args: unknown) {
  const r = await rpc("tools/call", { name, arguments: args });
  const content = r.body.result?.content?.[0]?.text as string;
  return { text: content, isError: r.body.result?.isError === true, raw: r };
}

beforeEach(async () => {
  setEnv();
  resetState();
  apiCalls.length = 0;
  genesys = new FakeGenesys();
  genesys.extra = (url, init) => {
    if (url.hostname === "api.mypurecloud.de" && url.pathname === "/api/v2/flows") {
      apiCalls.push(`GET /api/v2/flows?${url.searchParams.toString()}`);
      const known: Record<string, { name: string; type: string }> = { f1: { name: "Main IVR", type: "INBOUNDCALL" }, f2: { name: "Sync", type: "WORKFLOW" } };
      return Response.json({ entities: url.searchParams.getAll("id").filter((id) => known[id]).map((id) => ({ id, ...known[id] })) });
    }
    if (url.hostname !== "api.mypurecloud.de" || !url.pathname.startsWith("/api/v2/routing")) return undefined;
    apiCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/v2/routing/queues")
      return Response.json({ entities: [{ id: "q1", name: "Sales", memberCount: 0 }, { id: "q2", name: "Support", memberCount: 4 }] });
    if (url.pathname === "/api/v2/routing/queues/q1" && init?.method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ message: "not found" }, { status: 404 });
  };
  genesys.install();
  const s = await signIn();
  const res = await token({ grant_type: "authorization_code", code: s.code, client_id: s.clientId, redirect_uri: s.redirectUri, code_verifier: s.verifier });
  accessToken = ((await res.json()) as { access_token: string }).access_token;
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
});

afterEach(() => vi.unstubAllGlobals());

describe("/mcp end to end", () => {
  it("refuses requests without or with a bad token, pointing at the resource metadata", async () => {
    const none = await rpc("tools/list", {}, null);
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
    expect((await rpc("tools/list", {}, "garbage")).status).toBe(401);
    expect((await mcpGet(new Request(`${PUBLIC_URL}/mcp`))).status).toBe(401);
  });

  it("lists the tools with read/write annotations", async () => {
    const r = await rpc("tools/list", {});
    const tools = r.body.result.tools as { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }[];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(["describe", "execute", "execute_write", "inspect_secret_ref", "orgs", "request_secret", "search", "ui_link", "whoami"]);
    expect(byName.ui_link!.annotations?.readOnlyHint).toBe(true);
    expect(byName.execute!.annotations?.readOnlyHint).toBe(true);
    expect(byName.execute_write!.annotations?.destructiveHint).toBe(true);
  });

  it("links objects in the web app, reading flow types with one GET", async () => {
    const flows = await call("ui_link", { kind: "flow", id: ["f1", "f2", "gone"] });
    expect(flows.isError).toBe(false);
    expect(flows.text).toContain("Org One");
    expect(flows.text).toContain("https://apps.mypurecloud.de/architect/#/inboundcall/flows/f1/latest");
    expect(flows.text).toContain("https://apps.mypurecloud.de/architect/#/workflow/flows/f2/latest");
    expect(flows.text).toContain("gone: no flow with this id");
    expect(apiCalls).toEqual(["GET /api/v2/flows?id=f1&id=f2&id=gone&pageSize=3"]);
    const script = await call("ui_link", { kind: "script", id: "s1" });
    expect(script.text).toContain("https://apps.mypurecloud.de/directory/#/admin/scripts/s1");
    expect(script.text).toContain("inferred");
  });

  it("finds the upload endpoints with search and shows their form with describe", async () => {
    const found = await call("search", { query: "upload scripter" });
    expect(found.text).toContain("/uploads/v2/scripter");
    const op = await call("describe", { operationId: "postUploadsScripter" });
    expect(op.text).toContain("execute_write");
    expect(op.text).toContain("form: { file: { filename, contentType, text | base64, field? }, fields");
  });

  it("searches, describes and runs read-only code as the signed-in person", async () => {
    expect((await call("whoami", {})).text).toContain("Org One");
    expect((await call("search", { query: "list queues" })).text).toContain("getRoutingQueues");
    expect((await call("describe", { operationId: "getRoutingQueues" })).text).toContain("/api/v2/routing/queues");
    const run = await call("execute", {
      code: `const r = await genesys.request({ method: "GET", path: "/api/v2/routing/queues", query: { pageSize: 100 } });
             return r.body.entities.filter(q => q.memberCount === 0).map(q => q.name);`,
    });
    expect(run.isError).toBe(false);
    expect(run.text).toContain('"Sales"');
    expect(run.text).not.toContain("Support");
    expect(run.text).not.toContain(accessToken);
  });

  it("blocks writes in execute and allows them in execute_write", async () => {
    const code = `await genesys.request({ method: "DELETE", path: "/api/v2/routing/queues/q1" }); return "deleted";`;
    const blocked = await call("execute", { code });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("execute_write");
    expect(apiCalls).not.toContain("DELETE /api/v2/routing/queues/q1");
    const done = await call("execute_write", { code });
    expect(done.isError).toBe(false);
    expect(apiCalls).toContain("DELETE /api/v2/routing/queues/q1");
  });

  it("gives the before-state of a write in its own block, after the result", async () => {
    const done = await call("execute_write", { code: `await genesys.request({ method: "DELETE", path: "/api/v2/routing/queues/q1" }); return "deleted";` });
    expect(apiCalls).toEqual(["GET /api/v2/routing/queues/q1", "DELETE /api/v2/routing/queues/q1"]);
    expect(done.text).toContain("GET /api/v2/routing/queues/q1 → 404 (before-state read); DELETE /api/v2/routing/queues/q1 → 204");
    expect(done.text).toContain('Result:\n"deleted"');
    expect(done.text).not.toContain("beforeState");
    const blocks = done.raw.body.result.content as { type: string; text: string }[];
    expect(blocks).toHaveLength(2);
    expect(blocks[1]!.text).toMatch(/^beforeState: .*a recreated object gets a new id\.\n\[/);
    expect(JSON.parse(blocks[1]!.text.slice(blocks[1]!.text.indexOf("\n") + 1))).toEqual([
      { method: "DELETE", path: "/api/v2/routing/queues/q1", operationId: "deleteRoutingQueue", status: 404, before: "no before-state: the GET answered 404" },
    ]);
    const read = await call("execute", { code: `return 1` });
    expect(read.raw.body.result.content).toHaveLength(1);
  });

  it("takes beforeState summary or off for bulk changes", async () => {
    const tools = (await rpc("tools/list", {})).body.result.tools as { name: string; inputSchema: { properties: Record<string, { enum?: string[] }> } }[];
    expect(tools.find((t) => t.name === "execute_write")!.inputSchema.properties.beforeState!.enum).toEqual(["full", "summary", "off"]);
    const code = `await genesys.request({ method: "DELETE", path: "/api/v2/routing/queues/q1" }); return "deleted";`;
    const summary = await call("execute_write", { code, beforeState: "summary" });
    const blocks = summary.raw.body.result.content as { text: string }[];
    expect(blocks[1]!.text).toMatch(/^beforeState \(summary\): the version and name/);
    expect(JSON.parse(blocks[1]!.text.slice(blocks[1]!.text.indexOf("\n") + 1))).toEqual([
      { method: "DELETE", path: "/api/v2/routing/queues/q1", status: 404, before: "no before-state: the GET answered 404" },
    ]);
    apiCalls.length = 0;
    const off = await call("execute_write", { code, beforeState: "off" });
    expect(apiCalls).toEqual(["DELETE /api/v2/routing/queues/q1"]);
    expect((off.raw.body.result.content as { text: string }[])[1]!.text).toBe(
      "beforeState: off. The server read nothing before the 1 PUT, PATCH and DELETE call(s) in this run, so there is no rollback data.",
    );
    expect((await call("execute_write", { code, beforeState: "sometimes" })).isError).toBe(true);
  });

  it("never hands the Genesys token to sandboxed code", async () => {
    const run = await call("execute", {
      code: `return [typeof process, typeof fetch, typeof require, JSON.stringify(Object.keys(globalThis))];`,
    });
    expect(run.text).not.toContain("gat");
    expect(run.text).toContain('"undefined"');
  });

  it("locks the person out at once when their email leaves the allowlist", async () => {
    setEnv({ ALLOWED_EMAILS: "someone-else@example.com" });
    expect((await rpc("tools/list", {})).status).toBe(401);
  });
});
