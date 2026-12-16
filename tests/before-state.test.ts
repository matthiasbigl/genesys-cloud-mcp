import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchOperation as catalogMatch, pathWords } from "@/lib/catalog";
import { type BeforeStateMode, createGenesysRequester, type MatchOperation, REQUEST_LIMITS } from "@/lib/genesys/request";
import { executeCode } from "@/lib/mcp/execute";
import type { AccessClaims } from "@/lib/session";
import { FakeGenesys, resetState, setEnv } from "./oauth-helpers";

const TOKEN = "SECRET-GAT-0123456789abcdef";
const session: AccessClaims = {
  sub: "user-1",
  email: "person@example.com",
  orgId: "org-target",
  orgName: "Target",
  region: "mypurecloud.de",
  clientId: "c1",
  gat: TOKEN,
};

const QUEUE = { id: "q1", name: "Sales", version: 3, description: "old" };

type Respond = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** GETs answer the queue (or 200 {}), every write 200 { written: true }. */
const genesys: Respond = (url, init) => {
  if ((init.method ?? "GET") !== "GET") return Response.json({ written: true });
  if (url.pathname === "/api/v2/routing/queues/q1") return Response.json(QUEUE);
  return Response.json({});
};

function setup(
  opts: { respond?: Respond; maxCalls?: number; maxBeforeStateBytes?: number; mode?: "read" | "write"; matchOperation?: MatchOperation; beforeState?: BeforeStateMode } = {},
) {
  const lines: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => (opts.respond ?? genesys)(new URL(String(input)), init ?? {}));
  const requester = createGenesysRequester({
    session,
    mode: opts.mode ?? "write",
    matchOperation: opts.matchOperation ?? catalogMatch,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxCalls: opts.maxCalls,
    maxBeforeStateBytes: opts.maxBeforeStateBytes,
    beforeState: opts.beforeState,
    pathWords: pathWords(),
    audit: { context: { tool: "execute_write", userId: "user-1", homeOrgId: "org-home" }, write: (l) => lines.push(l) },
  });
  const sent = () => fetchImpl.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${String(url)}`);
  return { requester, fetchImpl, sent, audit: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe("before-state in execute_write", () => {
  it("reads a PUT's target first, with the same path, no query and the same token", async () => {
    const t = setup();
    const res = await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", query: { force: true }, body: { ...QUEUE, description: "new" } });
    expect(res.body).toEqual({ written: true });
    expect(t.sent()).toEqual(["GET https://api.mypurecloud.de/api/v2/routing/queues/q1", "PUT https://api.mypurecloud.de/api/v2/routing/queues/q1?force=true"]);
    const getInit = t.fetchImpl.mock.calls[0]![1]!;
    expect((getInit.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(getInit.body).toBeUndefined();
    expect(t.requester.beforeStates).toEqual([{ method: "PUT", path: "/api/v2/routing/queues/q1", operationId: "putRoutingQueue", status: 200, before: QUEUE }]);
  });

  it("does the same for PATCH and DELETE, in call order", async () => {
    const t = setup({ respond: (url, init) => ((init.method ?? "GET") === "GET" ? Response.json({ id: url.pathname.split("/").pop() }) : new Response(null, { status: 204 })) });
    await t.requester.request({ method: "PATCH", path: "/api/v2/users/u1", body: { title: "x" } });
    await t.requester.request({ method: "DELETE", path: "/api/v2/routing/queues/q2" });
    expect(t.requester.beforeStates).toEqual([
      { method: "PATCH", path: "/api/v2/users/u1", operationId: "patchUser", status: 200, before: { id: "u1" } },
      { method: "DELETE", path: "/api/v2/routing/queues/q2", operationId: "deleteRoutingQueue", status: 200, before: { id: "q2" } },
    ]);
    expect(t.sent().map((s) => s.split(" ")[0])).toEqual(["GET", "PATCH", "GET", "DELETE"]);
  });

  it("does nothing for a POST, a GET, or in execute", async () => {
    const t = setup();
    await t.requester.request({ method: "POST", path: "/api/v2/routing/queues", body: { name: "New" } });
    await t.requester.request({ method: "GET", path: "/api/v2/routing/queues/q1" });
    expect(t.sent()).toHaveLength(2);
    expect(t.requester.beforeStates).toEqual([]);
    const read = setup({ mode: "read" });
    await read.requester.request({ method: "GET", path: "/api/v2/routing/queues/q1" });
    expect(read.requester.beforeStates).toEqual([]);
  });

  it("reports a write whose path has no GET, and still sends it", async () => {
    const t = setup();
    // GET /api/v2/alerting/alerts/{alertId} would match "all" as an id; its template is not the DELETE's.
    await t.requester.request({ method: "DELETE", path: "/api/v2/alerting/alerts/all" });
    await t.requester.request({ method: "DELETE", path: "/api/v2/architect/prompts/p1/resources/en-us/audio" });
    expect(t.sent().map((s) => s.split(" ")[0])).toEqual(["DELETE", "DELETE"]);
    expect(t.requester.beforeStates.map((b) => [b.operationId, b.status, b.before])).toEqual([
      ["deleteAlertingAlertsAll", null, "no before-state: no GET for this path"],
      ["deleteArchitectPromptResourceAudio", null, "no before-state: no GET for this path"],
    ]);
  });

  it("skips a GET that is not read-only", async () => {
    const match: MatchOperation = (method, path) => {
      const m = catalogMatch(method, path);
      return m && method === "GET" ? { ...m, readOnly: false } : m;
    };
    const t = setup({ matchOperation: match });
    await t.requester.request({ method: "DELETE", path: "/api/v2/routing/queues/q1" });
    expect(t.sent().map((s) => s.split(" ")[0])).toEqual(["DELETE"]);
    expect(t.requester.beforeStates[0]!.before).toBe("no before-state: the GET for this path (getRoutingQueue) is not read-only");
  });

  it("records a failed GET and still writes", async () => {
    const t = setup({ respond: (_url, init) => ((init.method ?? "GET") === "GET" ? Response.json({ message: "not found" }, { status: 404 }) : Response.json({ written: true })) });
    const res = await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/gone", body: {} });
    expect(res.body).toEqual({ written: true });
    expect(t.requester.beforeStates[0]).toMatchObject({ status: 404, before: "no before-state: the GET answered 404" });

    const down = setup({
      respond: (_url, init) => {
        if ((init.method ?? "GET") === "GET") throw new TypeError("connect ECONNREFUSED");
        return Response.json({ written: true });
      },
    });
    expect((await down.requester.request({ method: "DELETE", path: "/api/v2/routing/queues/q1" })).status).toBe(200);
    expect(down.requester.beforeStates[0]).toMatchObject({ status: null, before: "no before-state: network error calling Genesys Cloud" });
    expect(down.audit()[0]).toMatchObject({ method: "GET", beforeState: true, status: null });
  });

  it("counts the GET against the call limit, and skips it rather than block the write", async () => {
    const t = setup({ maxCalls: 3 });
    await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });
    await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });
    expect(t.sent().map((s) => s.split(" ")[0])).toEqual(["GET", "PUT", "PUT"]);
    expect(t.requester.beforeStates.map((b) => b.before)).toEqual([QUEUE, "no before-state: skipped, this run reached its limit of 3 calls"]);
    await expect(t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} })).rejects.toThrow(/already made 3 API calls/);
    expect(t.requester.beforeStates).toHaveLength(2);
    expect(REQUEST_LIMITS.maxBeforeStateBytes).toBe(50 * 1024);
  });

  it("caps the before-state at a total size, entry by entry", async () => {
    const big = { id: "big", text: "x".repeat(600) };
    const t = setup({
      maxBeforeStateBytes: 1000,
      respond: (url, init) => ((init.method ?? "GET") !== "GET" ? Response.json({}) : Response.json(url.pathname.endsWith("big") ? big : { id: "small" })),
    });
    for (const id of ["big", "big", "small"]) await t.requester.request({ method: "DELETE", path: `/api/v2/routing/queues/${id}` });
    const size = JSON.stringify(big).length;
    expect(t.requester.beforeStates.map((b) => b.before)).toEqual([big, `too large: ${size} bytes`, { id: "small" }]);
  });

  it("marks the GET's audit line as a before-state read", async () => {
    const t = setup();
    await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });
    const [get, put] = t.audit();
    expect(get).toEqual({
      time: expect.any(String),
      tool: "execute_write",
      userId: "user-1",
      homeOrgId: "org-home",
      orgId: "org-target",
      kind: "request",
      method: "GET",
      path: "/api/v2/routing/queues/:id",
      status: 200,
      durationMs: expect.any(Number),
      beforeState: true,
    });
    expect(put).toMatchObject({ method: "PUT", status: 200 });
    expect(put).not.toHaveProperty("beforeState");
    expect(t.requester.calls.map((c) => [c.method, c.beforeState ?? false])).toEqual([
      ["GET", true],
      ["PUT", false],
    ]);
  });
});

describe("beforeState summary and off, for bulk changes", () => {
  it("summary still reads, and counts, but keeps only the version and name", async () => {
    const t = setup({ beforeState: "summary", maxCalls: 4 });
    await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });
    await t.requester.request({ method: "DELETE", path: "/api/v2/alerting/alerts/all" });
    await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });
    expect(t.sent().map((s) => s.split(" ")[0])).toEqual(["GET", "PUT", "DELETE", "PUT"]);
    expect(t.requester.beforeStates.map((b) => b.before)).toEqual([
      { version: 3, name: "Sales" },
      "no before-state: no GET for this path",
      "no before-state: skipped, this run reached its limit of 4 calls",
    ]);
  });

  it("summary keeps what an object has of version and name, and nothing of anything else", async () => {
    const t = setup({ beforeState: "summary", respond: (url, init) => ((init.method ?? "GET") !== "GET" ? Response.json({}) : Response.json(url.pathname.endsWith("q1") ? { id: "q1", secretish: "x" } : ["a"])) });
    await t.requester.request({ method: "DELETE", path: "/api/v2/routing/queues/q1" });
    await t.requester.request({ method: "DELETE", path: "/api/v2/routing/queues/q2" });
    expect(t.requester.beforeStates.map((b) => b.before)).toEqual([{}, {}]);
  });

  it("off sends no GET and spends no call, but still lists each write", async () => {
    const t = setup({ beforeState: "off", maxCalls: 2 });
    await t.requester.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });
    await t.requester.request({ method: "PATCH", path: "/api/v2/users/u1", body: {} });
    expect(t.sent().map((s) => s.split(" ")[0])).toEqual(["PUT", "PATCH"]);
    expect(t.requester.calls.some((c) => c.beforeState)).toBe(false);
    expect(t.requester.beforeStates.map((b) => [b.method, b.before])).toEqual([
      ["PUT", "not read: beforeState off"],
      ["PATCH", "not read: beforeState off"],
    ]);
    expect(t.audit().some((l) => l.beforeState)).toBe(false);
  });
});

describe("before-state from execute", () => {
  beforeEach(() => {
    setEnv();
    resetState();
    const g = new FakeGenesys();
    g.extra = (url, init) => (url.hostname === "api.mypurecloud.de" ? (genesys(url, init ?? {}) as Response) : undefined);
    g.install();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("goes in its own field; the code's request result and return value are untouched", async () => {
    const out = await executeCode(
      session,
      `const r = await genesys.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: { name: "Sales" } });
       return { r, keys: Object.keys(genesys).sort() };`,
      "write",
      { tool: "execute_write", userId: "user-1", homeOrgId: "org-home" },
    );
    expect(out.ok).toBe(true);
    expect(out.value).toEqual({
      r: { status: 200, body: { written: true }, headers: { "content-type": "application/json" } },
      keys: ["fetchSigned", "handle", "paginate", "request", "sleep", "transfer", "waitFor"],
    });
    expect(out.beforeState).toEqual([{ method: "PUT", path: "/api/v2/routing/queues/q1", operationId: "putRoutingQueue", status: 200, before: QUEUE }]);
    expect(out.calls).toEqual([
      { method: "GET", path: "/api/v2/routing/queues/q1", status: 200, beforeState: true },
      { method: "PUT", path: "/api/v2/routing/queues/q1", status: 200 },
    ]);
  });

  it("comes back flat as method, path, status, version and name with beforeState summary", async () => {
    const out = await executeCode(
      session,
      `await genesys.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });
       await genesys.request({ method: "DELETE", path: "/api/v2/alerting/alerts/all" });`,
      "write",
      undefined,
      { beforeState: "summary" },
    );
    expect(out.beforeStateMode).toBe("summary");
    expect(out.beforeState).toEqual([
      { method: "PUT", path: "/api/v2/routing/queues/q1", status: 200, version: 3, name: "Sales" },
      { method: "DELETE", path: "/api/v2/alerting/alerts/all", status: null, before: "no before-state: no GET for this path" },
    ]);
    const off = await executeCode(session, `await genesys.request({ method: "PUT", path: "/api/v2/routing/queues/q1", body: {} });`, "write", undefined, { beforeState: "off" });
    expect(off.calls).toEqual([{ method: "PUT", path: "/api/v2/routing/queues/q1", status: 200 }]);
    expect(off.beforeState).toHaveLength(1);
  });

  it("is kept when the code throws after the write", async () => {
    const out = await executeCode(session, `await genesys.request({ method: "DELETE", path: "/api/v2/routing/queues/q1" }); throw new Error("later");`, "write");
    expect(out.ok).toBe(false);
    expect(out.beforeState.map((b) => b.before)).toEqual([QUEUE]);
  });
});
