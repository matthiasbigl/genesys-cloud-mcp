import { describe, expect, it, vi } from "vitest";
import { createGenesysRequester, type MatchOperation, validatePath } from "@/lib/genesys/request";
import { runInSandbox } from "@/lib/sandbox";
import type { AccessClaims } from "@/lib/session";

const TOKEN = "SECRET-GAT-0123456789abcdef";

const session: AccessClaims = {
  sub: "u1",
  email: "a@example.com",
  orgId: "o1",
  orgName: "Org",
  region: "mypurecloud.de",
  clientId: "c1",
  gat: TOKEN,
};

const OPERATIONS: Array<{ method: string; pattern: RegExp; operationId: string; readOnly: boolean; template: string }> = [
  { method: "GET", pattern: /^\/api\/v2\/users$/, operationId: "getUsers", readOnly: true, template: "/api/v2/users" },
  { method: "GET", pattern: /^\/api\/v2\/users\/[^/]+$/, operationId: "getUser", readOnly: true, template: "/api/v2/users/{userId}" },
  { method: "PATCH", pattern: /^\/api\/v2\/users\/[^/]+$/, operationId: "patchUser", readOnly: false, template: "/api/v2/users/{userId}" },
  { method: "DELETE", pattern: /^\/api\/v2\/users\/[^/]+$/, operationId: "deleteUser", readOnly: false, template: "/api/v2/users/{userId}" },
  { method: "POST", pattern: /^\/api\/v2\/analytics\/conversations\/details\/query$/, operationId: "postAnalyticsConversationsDetailsQuery", readOnly: true, template: "/api/v2/analytics/conversations/details/query" },
];

const matchOperation: MatchOperation = (method, path) => {
  const op = OPERATIONS.find((o) => o.method === method && o.pattern.test(path));
  return op ? { operationId: op.operationId, readOnly: op.readOnly, template: op.template } : null;
};

function json(body: unknown, init: ResponseInit = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    ...init,
    headers: { "content-type": "application/json", "inin-correlation-id": "corr-1", "set-cookie": "x=y", ...init.headers },
  });
}

function setup(opts: { mode?: "read" | "write"; respond?: (url: URL, init: RequestInit) => Response | Promise<Response>; maxCalls?: number } = {}) {
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    (opts.respond ?? (() => json({ ok: true })))(new URL(String(input)), init ?? {}),
  );
  const requester = createGenesysRequester({
    session,
    mode: opts.mode ?? "read",
    matchOperation,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxCalls: opts.maxCalls,
  });
  return { requester, fetchImpl };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

describe("createGenesysRequester", () => {
  it("sends a GET to the region's API host with the token and returns safe headers", async () => {
    const { requester, fetchImpl } = setup();
    const res = await requester.request({ method: "get", path: "/api/v2/users", query: { pageSize: 25, expand: ["presence", "skills"], active: true } });
    expect(res).toEqual({ status: 200, body: { ok: true }, headers: { "content-type": "application/json", "inin-correlation-id": "corr-1" } });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.mypurecloud.de/api/v2/users?pageSize=25&expand=presence&expand=skills&active=true");
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(requester.calls).toEqual([
      expect.objectContaining({ method: "GET", path: "/api/v2/users", operationId: "getUsers", status: 200, attempts: 1 }),
    ]);
  });

  it("sends a JSON body", async () => {
    const { requester, fetchImpl } = setup({ mode: "write" });
    await requester.request({ method: "PATCH", path: "/api/v2/users/abc", body: { name: "N" } });
    const init = fetchImpl.mock.calls.at(-1)![1]!;
    expect(init.body).toBe('{"name":"N"}');
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
  });

  it("returns non-2xx responses to the caller", async () => {
    const { requester } = setup({ respond: () => json({ message: "not found" }, { status: 404 }) });
    const res = await requester.request({ method: "GET", path: "/api/v2/users/nope" });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ message: "not found" });
  });

  it("returns non-JSON bodies as text and empty bodies as null", async () => {
    const text = setup({ respond: () => new Response("plain", { headers: { "content-type": "text/plain" } }) });
    expect((await text.requester.request({ method: "GET", path: "/api/v2/users" })).body).toBe("plain");
    const empty = setup({ mode: "write", respond: () => new Response(null, { status: 204 }) });
    expect((await empty.requester.request({ method: "DELETE", path: "/api/v2/users/a" })).body).toBeNull();
  });

  it("returns a text/plain velocity template, an HTML page and broken JSON as text", async () => {
    const template = '#set($q = "x")\n{"name": "${input.name}"}';
    const vm = setup({ respond: () => new Response(template, { headers: { "content-type": "text/plain;charset=UTF-8" } }) });
    expect((await vm.requester.request({ method: "GET", path: "/api/v2/users/a", headers: { Accept: "text/plain" } })).body).toBe(template);
    const html = setup({ respond: () => new Response("<html><body>406</body></html>", { status: 406, headers: { "content-type": "text/html" } }) });
    expect(await html.requester.request({ method: "GET", path: "/api/v2/users/a" })).toMatchObject({ status: 406, body: "<html><body>406</body></html>" });
    const broken = setup({ respond: () => new Response("{not json", { headers: { "content-type": "application/json" } }) });
    expect((await broken.requester.request({ method: "GET", path: "/api/v2/users/a" })).body).toBe("{not json");
  });

  it("sends the request headers code may set, in place of the default Accept", async () => {
    const { requester, fetchImpl } = setup({ mode: "write", respond: () => json({}, { headers: { etag: 'W/"3"' } }) });
    const res = await requester.request({
      method: "PATCH",
      path: "/api/v2/users/a",
      body: {},
      headers: { accept: "text/plain", "ACCEPT-LANGUAGE": "de-AT", "If-Match": 'W/"3"', "if-none-match": "*", "Idempotency-Key": "k-1" },
    });
    const [before, write] = fetchImpl.mock.calls.map(([, init]) => init!.headers as Record<string, string>);
    expect(before).toEqual({ Accept: "application/json", Authorization: `Bearer ${TOKEN}` });
    expect(write).toEqual({
      Accept: "text/plain",
      "Accept-Language": "de-AT",
      "If-Match": 'W/"3"',
      "If-None-Match": "*",
      "Idempotency-Key": "k-1",
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    });
    expect(res.headers.etag).toBe('W/"3"');
  });

  it.each([["Authorization"], ["authorization"], ["Cookie"], ["Host"], ["X-Forwarded-For"], ["x-forwarded-host"], ["Content-Type"], ["Origin"], ["X-Journey-Session-Id"]])(
    "never sends the header %s",
    async (name) => {
      const { requester, fetchImpl } = setup();
      const error = await rejection(requester.request({ method: "GET", path: "/api/v2/users", headers: { [name]: "x" } }));
      expect(error.message).toMatch(/is not passed; genesys.request takes only Accept, Accept-Language, If-Match, If-None-Match, Idempotency-Key/);
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("refuses a header named like an Object.prototype member, without using up a call", async () => {
    const { requester, fetchImpl } = setup({ maxCalls: 1 });
    for (const name of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
      const headers = JSON.parse(`{${JSON.stringify(name)}: "x"}`) as Record<string, string>;
      expect((await rejection(requester.request({ method: "GET", path: "/api/v2/users", headers }))).message).toMatch(/is not passed/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await requester.request({ method: "GET", path: "/api/v2/users", headers: { Accept: "application/json" } })).status).toBe(200);
  });

  it("refuses a header value that is not one line of printable ASCII", async () => {
    const { requester, fetchImpl } = setup();
    for (const value of ["text/plain\r\nAuthorization: Bearer x", "té"]) {
      expect((await rejection(requester.request({ method: "GET", path: "/api/v2/users", headers: { Accept: value } }))).message).toMatch(/printable ASCII/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the code of a Genesys error answer on the call", async () => {
    const { requester } = setup({ respond: () => json({ message: "bad credentials", code: "bad.credentials", status: 401 }, { status: 401 }) });
    expect((await requester.request({ method: "GET", path: "/api/v2/users" })).status).toBe(401);
    expect(requester.calls[0]).toMatchObject({ status: 401, code: "bad.credentials" });
    const text = setup({ respond: () => new Response('{"code":"upload.permissions"}', { status: 403, headers: { "content-type": "text/plain" } }) });
    await text.requester.request({ method: "GET", path: "/api/v2/users" });
    expect(text.requester.calls[0]!.code).toBe("upload.permissions");
  });

  it("read mode blocks operations that change data", async () => {
    const { requester, fetchImpl } = setup({ mode: "read" });
    const error = await rejection(requester.request({ method: "PATCH", path: "/api/v2/users/abc", body: {} }));
    expect(error.message).toMatch(/patchUser.*execute_write/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("read mode allows a read-only POST query", async () => {
    const { requester } = setup({ mode: "read" });
    expect((await requester.request({ method: "POST", path: "/api/v2/analytics/conversations/details/query", body: {} })).status).toBe(200);
  });

  it("blocks undocumented operations", async () => {
    const { requester, fetchImpl } = setup({ mode: "write" });
    expect((await rejection(requester.request({ method: "GET", path: "/api/v2/secret/thing" }))).message).toMatch(/not a documented/);
    expect((await rejection(requester.request({ method: "PUT", path: "/api/v2/users/abc" }))).message).toMatch(/not a documented/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["//evil.com/x"],
    ["https://evil.com/api/v2/users"],
    ["/api/v2/../x"],
    ["/api/v2/users/../../oauth/token"],
    ["/api/v2/users/./abc"],
    ["/api/v2//users"],
    ["/api/v2/users/%2e%2e"],
    ["/api/v2/users/%2E%2E/x"],
    ["/api/v2/users/a%2fb"],
    ["/api/v2/users/a%2Fb"],
    ["/api/v2/users/a%5cb"],
    ["/api/v2/users/a%252fb"],
    ["/api/v2/users/a%00b"],
    ["/api/v2/users/a%zz"],
    ["/api/v2/users\\..\\x"],
    ["/api/v2/users?x=1"],
    ["/api/v2/users#frag"],
    ["/api/v2/users/a b"],
    ["/api/v2/users/é"],
    ["/api/v2/users/a\nb"],
    ["/api/v2/users@evil.com"],
    ["/api/v3/users"],
    ["api/v2/users"],
    ["/api/v2/users/" + "a".repeat(3000)],
  ])("blocks path %j", async (path) => {
    const { requester, fetchImpl } = setup({ mode: "write" });
    const error = await rejection(requester.request({ method: "GET", path }));
    expect(error.name).toBe("GenesysRequestError");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("allows encoded ids that change nothing about routing", () => {
    expect(validatePath("/api/v2/users/abc-123_~:@!$&'()*+,;=")).toBeNull();
    expect(validatePath("/api/v2/flows/datatables/x/rows/a%20b")).toBeNull();
  });

  it.each([
    [null],
    ["GET /api/v2/users"],
    [{ method: "HEAD", path: "/api/v2/users" }],
    [{ method: "GET", path: "/api/v2/users", extra: 1 }],
    [{ method: "GET", path: "/api/v2/users", query: { a: { nested: 1 } } }],
    [{ method: "GET", path: "/api/v2/users", query: { a: Infinity } }],
    [{ method: "GET", path: "/api/v2/users", query: { a: [[1]] } }],
    [{ method: "GET", path: "/api/v2/users", headers: { Authorization: "x" } }],
    [{ method: "GET", path: "/api/v2/users", body: { a: 1 } }],
  ])("rejects malformed input %j", async (input) => {
    const { requester, fetchImpl } = setup({ mode: "write" });
    expect((await rejection(requester.request(input))).name).toBe("GenesysRequestError");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects bodies over 1 MB", async () => {
    const { requester } = setup({ mode: "write" });
    const error = await rejection(requester.request({ method: "PATCH", path: "/api/v2/users/a", body: { s: "x".repeat(1024 * 1024) } }));
    expect(error.message).toMatch(/larger than 1 MB/);
  });

  it("query values cannot change the host or path", async () => {
    const { requester, fetchImpl } = setup();
    await requester.request({ method: "GET", path: "/api/v2/users", query: { "a&b": "//evil.com/#x?y", q: "../../" } });
    const url = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(url.host).toBe("api.mypurecloud.de");
    expect(url.pathname).toBe("/api/v2/users");
    expect(url.searchParams.get("a&b")).toBe("//evil.com/#x?y");
  });

  it("rejects an unknown region", async () => {
    const requester = createGenesysRequester({ session: { ...session, region: "evil.com" }, mode: "read", matchOperation, fetchImpl: vi.fn() as unknown as typeof fetch });
    expect((await rejection(requester.request({ method: "GET", path: "/api/v2/users" }))).message).toMatch(/region/);
  });

  it("retries 429 and 503 honoring Retry-After, at most twice", async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const { requester, fetchImpl } = setup({
        respond: () => (++n <= 2 ? json({}, { status: n === 1 ? 429 : 503, headers: { "retry-after": "1" } }) : json({ done: true })),
      });
      const pending = requester.request({ method: "GET", path: "/api/v2/users" });
      await vi.advanceTimersByTimeAsync(2000);
      const res = await pending;
      expect(res.body).toEqual({ done: true });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
      expect(requester.calls[0]).toMatchObject({ attempts: 3, status: 200 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never retries a write after a 503, which may already have been applied", async () => {
    const { requester, fetchImpl } = setup({ mode: "write", respond: (_url, init) => json({}, { status: init.method === "DELETE" ? 503 : 200 }) });
    expect((await requester.request({ method: "DELETE", path: "/api/v2/users/a" })).status).toBe(503);
    expect(fetchImpl.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("gives up after two retries and returns the 429", async () => {
    vi.useFakeTimers();
    try {
      const { requester, fetchImpl } = setup({ respond: () => json({ m: "slow down" }, { status: 429, headers: { "retry-after": "3600" } }) });
      const pending = requester.request({ method: "GET", path: "/api/v2/users" });
      await vi.advanceTimersByTimeAsync(10_000);
      const res = await pending;
      expect(res.status).toBe(429);
      expect(res.headers["retry-after"]).toBe("3600");
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps the retry wait at 5 s", async () => {
    vi.useFakeTimers();
    try {
      let n = 0;
      const { requester } = setup({ respond: () => (++n === 1 ? json({}, { status: 429, headers: { "retry-after": "3600" } }) : json({ ok: 1 })) });
      const pending = requester.request({ method: "GET", path: "/api/v2/users" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await pending).body).toEqual({ ok: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("limits calls per run", async () => {
    const { requester, fetchImpl } = setup({ maxCalls: 3 });
    for (let i = 0; i < 3; i++) await requester.request({ method: "GET", path: "/api/v2/users" });
    expect((await rejection(requester.request({ method: "GET", path: "/api/v2/users" }))).message).toMatch(/3 API calls/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("caps the response size", async () => {
    const big = "x".repeat(6 * 1024 * 1024);
    const streamed = setup({
      respond: () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(big));
              c.close();
            },
          }),
          { headers: { "content-type": "application/json" } },
        ),
    });
    expect((await rejection(streamed.requester.request({ method: "GET", path: "/api/v2/users" }))).message).toMatch(/larger than 5 MB/);
    const declared = setup({ respond: () => new Response("{}", { headers: { "content-length": String(10 * 1024 * 1024) } }) });
    expect((await rejection(declared.requester.request({ method: "GET", path: "/api/v2/users" }))).message).toMatch(/larger than 5 MB/);
  });

  it("network errors and redirects never leak the token or the raw error", async () => {
    const { requester } = setup({
      respond: () => {
        throw new TypeError(`fetch failed: redirect mode is error; Authorization: Bearer ${TOKEN}`);
      },
    });
    const error = await rejection(requester.request({ method: "GET", path: "/api/v2/users" }));
    expect(error.message).toBe("network error calling Genesys Cloud");
    expect(JSON.stringify(requester.calls)).not.toContain(TOKEN);
  });

  it("reports a timeout", async () => {
    const { requester } = setup({
      respond: () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    });
    expect((await rejection(requester.request({ method: "GET", path: "/api/v2/users" }))).message).toMatch(/did not answer within 20 s/);
  });

  it("redacts the token even from echoed paths", async () => {
    const { requester } = setup();
    const error = await rejection(requester.request({ method: "GET", path: `/api/v2/nothing/${TOKEN}` }));
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).toContain("[redacted]");
  });
});

describe("requester inside the sandbox", () => {
  it("the token never reaches the guest, its results, logs or errors", async () => {
    const { requester } = setup({
      respond: (url) => (url.pathname.endsWith("/boom") ? json({ message: "bad" }, { status: 400 }) : json({ entities: [] })),
    });
    const r = await runInSandbox({
      request: requester.request,
      code: `
        const out = [];
        out.push(await genesys.request({ method: "GET", path: "/api/v2/users" }));
        for (const bad of [{ method: "PATCH", path: "/api/v2/users/a" }, { method: "GET", path: "//evil.com/x" }, { method: "GET", path: "/api/v2/x" }]) {
          try { await genesys.request(bad) } catch (e) { out.push(e.message); console.log(e.stack) }
        }
        out.push(Object.getOwnPropertyNames(globalThis).join(","));
        console.log(JSON.stringify(out));
        throw new Error(JSON.stringify(out));
      `,
    });
    const everything = JSON.stringify(r);
    expect(everything).not.toContain(TOKEN);
    expect(everything).not.toContain("Bearer");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("execute_write");
  });

  it("chains real requester calls in a loop and enforces max calls", async () => {
    const { requester } = setup({ maxCalls: 5 });
    const r = await runInSandbox({
      request: requester.request,
      code: `let n = 0; try { for (;;) { await genesys.request({ method: "GET", path: "/api/v2/users" }); n++ } } catch (e) { return [n, e.message] }`,
    });
    expect(r.ok).toBe(true);
    expect(r.value).toEqual([5, expect.stringMatching(/5 API calls/)]);
    expect(requester.calls).toHaveLength(5);
  });
});
