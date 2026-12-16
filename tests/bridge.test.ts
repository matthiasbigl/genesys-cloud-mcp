import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchOperation as catalogMatch, pathWords } from "@/lib/catalog";
import { ConfigError, loadConfig } from "@/lib/config";
import { createGenesysRequester, deniedWrite, REQUEST_LIMITS, WRITE_DENYLIST } from "@/lib/genesys/request";
import { executeCode } from "@/lib/mcp/execute";
import { runInSandbox, SANDBOX_LIMITS } from "@/lib/sandbox";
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
const S3_URL = "https://bucket-1.s3.eu-central-1.amazonaws.com/flows/export.yaml?X-Amz-Signature=abc&X-Amz-Expires=300";

type Respond = (url: URL, init: RequestInit) => Response | Promise<Response>;

function setup(opts: { mode?: "read" | "write"; respond?: Respond; maxCalls?: number; denyExtra?: string[] } = {}) {
  const lines: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
    (opts.respond ?? (() => Response.json({ ok: true })))(new URL(String(input)), init ?? {}),
  );
  const requester = createGenesysRequester({
    session,
    mode: opts.mode ?? "write",
    matchOperation: catalogMatch,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    maxCalls: opts.maxCalls,
    denyExtra: opts.denyExtra,
    pathWords: pathWords(),
    audit: { context: { tool: "execute_write", userId: "user-1", homeOrgId: "org-home" }, write: (l) => lines.push(l) },
  });
  return { requester, fetchImpl, lines, audit: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

describe("limits", () => {
  it("allow 100 calls and 55 s, under the route's 60 s", () => {
    expect(REQUEST_LIMITS.maxCalls).toBe(100);
    expect(SANDBOX_LIMITS.maxRequestCallsPerRun).toBe(100);
    expect(SANDBOX_LIMITS.timeoutMs).toBe(55_000);
  });

  it("stop the 101st call", async () => {
    const { requester } = setup({ mode: "read" });
    const r = await runInSandbox({
      request: requester.request,
      code: `let n = 0; try { for (;;) { await genesys.request({ method: "GET", path: "/api/v2/users" }); n++ } } catch (e) { return [n, e.message] }`,
    });
    expect(r.value).toEqual([100, expect.stringMatching(/more than 100 calls|100 API calls/)]);
  });
});

describe("write denylist", () => {
  it.each([
    ["POST", "/api/v2/oauth/clients"],
    ["POST", "/api/v2/oauth/clients/abc/secret"],
    ["PUT", "/api/v2/authorization/roles/abc"],
    ["POST", "/api/v2/authorization/subjects/abc/divisions/d/roles/r"],
    ["PUT", "/api/v2/users/abc/roles"],
    ["POST", "/api/v2/users/me/password"],
    ["POST", "/api/v2/orgauthorization/trustees"],
    ["DELETE", "/api/v2/orgauthorization/trustors/abc"],
    ["POST", "/api/v2/integrations/credentials"],
    ["PUT", "/api/v2/identityproviders/okta"],
    ["PATCH", "/api/v2/organizations/authentication/settings"],
    ["PUT", "/api/v2/organizations/ipaddressauthentication"],
    ["PUT", "/api/v2/tokens/timeout"],
  ])("refuses %s %s before it reaches Genesys", async (method, path) => {
    const { requester, fetchImpl, audit } = setup();
    const error = await rejection(requester.request({ method, path, body: {} }));
    expect(error.message).toMatch(/refused/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(audit()[0]).toMatchObject({ refused: true, reason: "denylisted" });
  });

  it.each([
    ["/API/V2/OAUTH/CLIENTS"],
    ["/api/v2/OAuth/Clients"],
    ["/api/v2/oauth/client%73"],
    ["/api/v2/%6fauth/clients"],
    ["/api/v2/oauth/clients/"],
    ["/api/v2/oauth;x=1/clients"],
    ["/api/v2/users/abc/password;v=1"],
    ["/api/v2/users/abc/Roles"],
  ])("cannot be bypassed with %s", (path) => {
    expect(deniedWrite(path)).not.toBeNull();
  });

  it("keeps refusing // and .. in the path", async () => {
    const { requester, fetchImpl } = setup();
    for (const path of ["/api/v2//oauth/clients", "/api/v2/x/../oauth/clients", "/api/v2/oauth%2fclients"]) {
      expect((await rejection(requester.request({ method: "POST", path, body: {} }))).message).toMatch(/Invalid path/);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("lets GETs through and leaves other writes alone", async () => {
    const { requester } = setup();
    expect((await requester.request({ method: "GET", path: "/api/v2/oauth/clients" })).status).toBe(200);
    expect((await requester.request({ method: "GET", path: "/api/v2/users/abc/roles" })).status).toBe(200);
    expect(deniedWrite("/api/v2/users/abc")).toBeNull();
    expect(deniedWrite("/api/v2/authorization/divisions")).toBeNull();
    expect(deniedWrite("/api/v2/oauthx/clients")).toBeNull();
  });

  it("adds WRITE_DENY_EXTRA and cannot be turned off", async () => {
    const { requester, fetchImpl } = setup({ denyExtra: ["/api/v2/routing/queues"] });
    expect((await rejection(requester.request({ method: "POST", path: "/api/v2/routing/queues", body: {} }))).message).toMatch(/refused/);
    expect((await rejection(requester.request({ method: "POST", path: "/api/v2/oauth/clients", body: {} }))).message).toMatch(/refused/);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(WRITE_DENYLIST.length).toBeGreaterThan(10);
  });

  it("checks WRITE_DENY_EXTRA in the config", () => {
    const env = { PUBLIC_URL: "https://x.example", GENESYS_CLIENT_ID: "i", GENESYS_CLIENT_SECRET: "s", ALLOWED_EMAILS: "a@b.c" };
    expect(loadConfig({ ...env, WRITE_DENY_EXTRA: "/api/v2/Routing/Queues, /uploads/v2/scripter" }).writeDenyExtra).toEqual([
      "/api/v2/routing/queues",
      "/uploads/v2/scripter",
    ]);
    expect(loadConfig(env).writeDenyExtra).toEqual([]);
    expect(() => loadConfig({ ...env, WRITE_DENY_EXTRA: "routing" })).toThrow(ConfigError);
  });
});

describe("uploads", () => {
  it("sends multipart form data with the token to the apps host", async () => {
    const { requester, fetchImpl } = setup({ respond: () => Response.json({ id: "upload-1" }) });
    const res = await requester.request({
      method: "POST",
      path: "/uploads/v2/contactlist",
      form: { file: { filename: "list.csv", contentType: "text/csv", text: "id,phone\n1,+431234567\n" }, fields: { id: "cl-1", fileType: "contactlist", "contact-id-name": "id" } },
    });
    expect(res.body).toEqual({ id: "upload-1" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://apps.mypurecloud.de/uploads/v2/contactlist");
    expect((init!.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    const form = init!.body as FormData;
    expect(form.get("id")).toBe("cl-1");
    const file = form.get("file") as File;
    expect(file.name).toBe("list.csv");
    expect(await file.text()).toContain("+431234567");
  });

  it("takes base64 and a field name", async () => {
    const { requester, fetchImpl } = setup();
    await requester.request({
      method: "POST",
      path: "/uploads/v2/scripter",
      form: { file: { field: "file", filename: "s.json", contentType: "application/json", base64: Buffer.from("{}").toString("base64") }, fields: { scriptName: "S" } },
    });
    expect(await ((fetchImpl.mock.calls[0]![1]!.body as FormData).get("file") as File).text()).toBe("{}");
  });

  it("are refused in execute, without a form, over the cap, or as a form on /api/v2", async () => {
    const file = { filename: "a.csv", contentType: "text/csv", text: "a" };
    const read = setup({ mode: "read" });
    expect((await rejection(read.requester.request({ method: "POST", path: "/uploads/v2/scripter", form: { file } }))).message).toMatch(/execute_write/);
    const { requester, fetchImpl } = setup();
    expect((await rejection(requester.request({ method: "POST", path: "/uploads/v2/scripter", body: {} }))).message).toMatch(/form/);
    const big = { ...file, text: "x".repeat(REQUEST_LIMITS.maxUploadBytes + 1) };
    expect((await rejection(requester.request({ method: "POST", path: "/uploads/v2/scripter", form: { file: big } }))).message).toMatch(/larger/);
    expect((await rejection(requester.request({ method: "POST", path: "/api/v2/routing/queues", form: { file } }))).message).toMatch(/only for \/uploads/);
    expect((await rejection(requester.request({ method: "POST", path: "/uploadsx/v2/scripter", form: { file } }))).message).toMatch(/Invalid path/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("fetchSigned", () => {
  const exportJob: Respond = (url) =>
    url.hostname === "api.mypurecloud.de"
      ? Response.json({ id: "j1", status: "Success", downloadUrl: S3_URL, note: "see https://evil.example/x" })
      : new Response("flow:\n  name: Main\n", { headers: { "content-type": "application/octet-stream" } });

  it("GETs a URL seen in this run, without the token or any credential header", async () => {
    const { requester, fetchImpl, audit } = setup({ mode: "read", respond: exportJob });
    await requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/j1" });
    const res = await requester.fetchSigned({ url: S3_URL });
    expect(res).toEqual({ status: 200, contentType: "application/octet-stream", text: "flow:\n  name: Main\n" });
    const init = fetchImpl.mock.calls[1]![1]!;
    expect(init.headers).toEqual({});
    expect(JSON.stringify(init)).not.toContain(TOKEN);
    expect(init.redirect).toBe("error");
    const line = audit()[1]!;
    expect(line).toMatchObject({ kind: "fetchSigned", method: "GET", host: "bucket-1.s3.eu-central-1.amazonaws.com", status: 200 });
    expect(JSON.stringify(line)).not.toContain("X-Amz");
    expect(line).not.toHaveProperty("path");
  });

  it("refuses a URL not seen before in the run", async () => {
    const { requester, fetchImpl } = setup({ mode: "read" });
    expect((await rejection(requester.fetchSigned({ url: S3_URL }))).message).toMatch(/did not appear/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a seen URL on a host that is neither Genesys nor S3", async () => {
    const { requester, fetchImpl } = setup({ mode: "read", respond: exportJob });
    await requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/j1" });
    expect((await rejection(requester.fetchSigned({ url: "https://evil.example/x" }))).message).toMatch(/neither/);
    expect((await rejection(requester.fetchSigned({ url: "https://s3.amazonaws.com.evil.example/x" }))).message).toMatch(/neither/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses PUT in execute and allows it in execute_write with x-amz headers only", async () => {
    const register: Respond = (url, init) =>
      url.hostname === "api.mypurecloud.de"
        ? Response.json({ id: "j", presignedUrl: S3_URL, headers: { "x-amz-server-side-encryption": "AES256" } })
        : new Response(init.method === "PUT" ? "" : "no");
    const read = setup({ mode: "read", respond: register });
    await read.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/j1" });
    expect((await rejection(read.requester.fetchSigned({ url: S3_URL, method: "PUT", body: "x" }))).message).toMatch(/execute_write/);

    const { requester, fetchImpl } = setup({ respond: register });
    await requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    const err = await rejection(requester.fetchSigned({ url: S3_URL, method: "PUT", body: "x", headers: { Authorization: "Bearer y" } }));
    expect(err.message).toMatch(/not passed/);
    const res = await requester.fetchSigned({
      url: S3_URL,
      method: "PUT",
      body: "flow: {}",
      contentType: "application/yaml",
      headers: { "x-amz-server-side-encryption": "AES256" },
    });
    expect(res.status).toBe(200);
    const init = fetchImpl.mock.calls[1]![1]!;
    expect(init.headers).toEqual({ "x-amz-server-side-encryption": "AES256", "content-type": "application/yaml" });
    expect(new TextDecoder().decode(init.body as Uint8Array)).toBe("flow: {}");
  });

  it("returns binary content as base64 and caps uploads", async () => {
    const wav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0xff, 0xfe]);
    const { requester } = setup({
      respond: (url) => (url.hostname === "api.mypurecloud.de" ? Response.json({ downloadUrl: S3_URL }) : new Response(wav, { headers: { "content-type": "audio/wav" } })),
    });
    await requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/j1" });
    expect(await requester.fetchSigned({ url: S3_URL })).toEqual({ status: 200, contentType: "audio/wav", base64: Buffer.from(wav).toString("base64") });
    const big = "x".repeat(REQUEST_LIMITS.maxUploadBytes + 1);
    expect((await rejection(requester.fetchSigned({ url: S3_URL, method: "PUT", body: big }))).message).toMatch(/larger/);
  });

  it("counts against the call limit", async () => {
    const { requester } = setup({ mode: "read", maxCalls: 2, respond: exportJob });
    await requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/j1" });
    await requester.fetchSigned({ url: S3_URL });
    expect((await rejection(requester.fetchSigned({ url: S3_URL }))).message).toMatch(/2 API calls/);
  });

  it("is reachable from the sandbox as genesys.fetchSigned(url, options)", async () => {
    const { requester } = setup({ mode: "read", respond: exportJob });
    const r = await runInSandbox({
      request: requester.request,
      fetchSigned: requester.fetchSigned,
      code: `const job = await genesys.request({ method: "GET", path: "/api/v2/flows/export/jobs/j1" });
             const file = await genesys.fetchSigned(job.body.downloadUrl, { method: "GET" });
             return file.text.split("\\n")[0];`,
    });
    expect(r.value).toBe("flow:");
  });
});

describe("paginate", () => {
  const run = (respond: Respond, code: string, maxCalls?: number) => {
    const t = setup({ mode: "read", respond, maxCalls });
    return { t, result: runInSandbox({ request: t.requester.request, code }) };
  };

  it("follows pageNumber and pageCount, a page per call", async () => {
    const { t, result } = run(
      (url) => {
        const page = Number(url.searchParams.get("pageNumber") ?? 1);
        return Response.json({ entities: [{ id: `q${page}` }], pageNumber: page, pageCount: 3 });
      },
      `return await genesys.paginate({ path: "/api/v2/routing/queues", query: { pageSize: 1 } })`,
    );
    expect((await result).value).toEqual([{ id: "q1" }, { id: "q2" }, { id: "q3" }]);
    expect(t.requester.calls).toHaveLength(3);
    expect(String(t.fetchImpl.mock.calls[2]![0])).toContain("pageSize=1&pageNumber=3");
  });

  it("follows nextUri", async () => {
    const { result } = run(
      (url) =>
        url.searchParams.get("after") === "2"
          ? Response.json({ entities: [{ id: "b" }] })
          : Response.json({ entities: [{ id: "a" }], nextUri: "/api/v2/users?pageSize=1&after=2" }),
      `return await genesys.paginate({ path: "/api/v2/users" })`,
    );
    expect((await result).value).toEqual([{ id: "a" }, { id: "b" }]);
  });

  it("follows a cursor and stops at maxItems", async () => {
    const { t, result } = run(
      (url) => {
        const n = Number(url.searchParams.get("cursor") ?? 0);
        return Response.json({ conversations: [{ id: `c${n}a` }, { id: `c${n}b` }], cursor: String(n + 1) });
      },
      `return await genesys.paginate({ path: "/api/v2/analytics/conversations/details/jobs/j1/results", maxItems: 5 })`,
    );
    expect((await result).value).toEqual(["c0a", "c0b", "c1a", "c1b", "c2a"].map((id) => ({ id })));
    expect(t.requester.calls).toHaveLength(3);
  });

  it("stops at the call limit and reports errors", async () => {
    const endless = run(() => Response.json({ entities: [{}], cursor: `${Math.random()}` }), `try { await genesys.paginate({ path: "/api/v2/users" }) } catch (e) { return e.message }`, 4);
    expect((await endless.result).value).toMatch(/4 API calls/);
    const failing = run(() => Response.json({ message: "nope" }, { status: 403 }), `try { await genesys.paginate({ path: "/api/v2/users" }) } catch (e) { return e.message }`);
    expect((await failing.result).value).toBe("genesys.paginate: GET /api/v2/users answered 403: nope");
  });
});

describe("sleep", () => {
  const noRequest = async () => ({});
  it("waits, up to 5000 ms per call", async () => {
    const t0 = Date.now();
    const r = await runInSandbox({ request: noRequest, code: `await genesys.sleep(50); try { await genesys.sleep(5001) } catch (e) { return e.message }` });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(45);
    expect(r.value).toBe("genesys.sleep: at most 5000 ms per call");
  });

  it("never passes the run's time limit", async () => {
    const r = await runInSandbox({ request: noRequest, timeoutMs: 1000, code: `try { await genesys.sleep(2000) } catch (e) { return e.message }` });
    expect(r.value).toMatch(/time limit/);
  });
});

describe("waitFor", () => {
  /** A job that answers each state in turn, then the last one for ever. */
  const job = (states: Record<string, unknown>[]): Respond => {
    let n = 0;
    return () => Response.json(states[Math.min(n++, states.length - 1)]);
  };
  const run = (respond: Respond, code: string, opts: { maxCalls?: number; timeoutMs?: number } = {}) => {
    const t = setup({ mode: "read", respond, maxCalls: opts.maxCalls });
    return { t, result: runInSandbox({ request: t.requester.request, code, timeoutMs: opts.timeoutMs }) };
  };

  it("polls until a terminal status and returns the last body, a poll per call", async () => {
    const { t, result } = run(
      job([{ status: "Registered" }, { status: "Started" }, { status: "Success", downloadUrl: "https://x" }]),
      `return await genesys.waitFor({ path: "/api/v2/flows/export/jobs/j1", intervalMs: 10 })`,
    );
    expect((await result).value).toEqual({ status: "Success", downloadUrl: "https://x" });
    expect(t.requester.calls.map((c) => `${c.method} ${c.path}`)).toEqual(Array(3).fill("GET /api/v2/flows/export/jobs/j1"));
  });

  it.each<[Record<string, unknown>, string]>([
    [{ state: "FULFILLED" }, "analytics job"],
    [{ state: "Succeeded" }, "audit query"],
    [{ status: "Failed" }, "data table import"],
    [{ state: "CANCELLED" }, "recording job"],
    [{ status: "Complete" }, "bulk job"],
    [{ succeeded: true, url: "https://x" }, "script upload"],
    [{ succeeded: false, message: "invalid script" }, "failed script upload"],
  ])("knows %j as done (%s)", async (last) => {
    const { result } = run(job([{ state: "QUEUED", status: "InProgress" }, last]), `return await genesys.waitFor({ path: "/api/v2/flows/jobs/j1", intervalMs: 0 })`);
    expect((await result).value).toEqual(last);
  });

  it("takes a done function and a query", async () => {
    const { t, result } = run(
      (url) => Response.json({ percentComplete: url.searchParams.get("n") === "1" ? 100 : 0 }),
      `return await genesys.waitFor({ path: "/api/v2/outbound/contactlists/c1/importstatus", query: { n: 1 }, done: (b) => b.percentComplete === 100 })`,
    );
    expect((await result).value).toEqual({ percentComplete: 100 });
    expect(String(t.fetchImpl.mock.calls[0]![0])).toContain("importstatus?n=1");
  });

  it("throws a clear error at timeoutMs, with the last state", async () => {
    const { t, result } = run(job([{ status: "Started" }]), `try { await genesys.waitFor({ path: "/api/v2/flows/jobs/j1", intervalMs: 20, timeoutMs: 100 }) } catch (e) { return e.message }`);
    expect((await result).value).toMatch(/^genesys\.waitFor: GET \/api\/v2\/flows\/jobs\/j1 was not done after \d+ polls in [\d.]+ s \(last state Started\)\. Return the job id and poll again in another run\.$/);
    expect(t.requester.calls.length).toBeGreaterThan(1);
    expect(t.requester.calls.length).toBeLessThanOrEqual(6);
  });

  it("never runs past the run's end, without timeoutMs", async () => {
    const t0 = Date.now();
    const { result } = run(job([{ status: "Started" }]), `try { await genesys.waitFor({ path: "/api/v2/flows/jobs/j1", intervalMs: 200 }) } catch (e) { return e.message }`, { timeoutMs: 2000 });
    const r = await result;
    expect(r.ok).toBe(true);
    expect(r.value).toMatch(/was not done after/);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("gives up on a poll still unanswered when the time is up, so the code can catch it", async () => {
    let n = 0;
    const hanging = async () => (++n === 1 ? { status: 200, body: { status: "Started" }, headers: {} } : new Promise(() => {}));
    const t0 = Date.now();
    const near = await runInSandbox({
      request: hanging,
      timeoutMs: 2500,
      code: `try { await genesys.waitFor({ path: "/api/v2/flows/jobs/j1", intervalMs: 100 }) } catch (e) { return { message: e.message, at: Date.now() } }`,
    });
    expect(near.ok).toBe(true);
    expect((near.value as { message: string }).message).toMatch(/was not done after 1 polls in 1\.\d s \(last state Started\)/);
    expect((near.value as { at: number }).at - t0).toBeLessThan(2000);
    expect(n).toBe(2);
    n = 0;
    const own = await runInSandbox({ request: hanging, code: `try { await genesys.waitFor({ path: "/api/v2/flows/jobs/j1", intervalMs: 0, timeoutMs: 300 }) } catch (e) { return e.message }` });
    expect(own.value).toMatch(/was not done after 1 polls in 0\.3 s/);
  });

  it("sleeps no longer than the time left, and throws only once it is up", async () => {
    const t0 = Date.now();
    const { t, result } = run(job([{ status: "Started" }]), `try { await genesys.waitFor({ path: "/api/v2/flows/jobs/j1", timeoutMs: 500 }) } catch (e) { return e.message }`);
    expect((await result).value).toMatch(/was not done after 1 polls in 0\.5 s/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(480);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(t.requester.calls).toHaveLength(1);
  });

  it("counts against the call limit, and throws on an error answer or bad options", async () => {
    const limited = run(job([{ status: "Started" }]), `try { await genesys.waitFor({ path: "/api/v2/flows/jobs/j1", intervalMs: 0 }) } catch (e) { return e.message }`, { maxCalls: 3 });
    expect((await limited.result).value).toMatch(/3 API calls/);
    const gone = run(() => Response.json({ message: "job not found" }, { status: 404 }), `try { await genesys.waitFor({ path: "/api/v2/flows/jobs/j1" }) } catch (e) { return e.message }`);
    expect((await gone.result).value).toBe("genesys.waitFor: GET /api/v2/flows/jobs/j1 answered 404: job not found");
    const bad = run(job([{}]), `const out = []; for (const o of [{}, { path: "/x", done: true }, { path: "/x", intervalMs: 6000 }, { path: "/x", timeoutMs: -1 }]) { try { await genesys.waitFor(o) } catch (e) { out.push(e.message) } } return out`);
    expect((await bad.result).value).toEqual([
      "genesys.waitFor: pass { path, query?, done?, intervalMs?, timeoutMs? }",
      "genesys.waitFor: done must be a function (body) => boolean",
      "genesys.waitFor: intervalMs must be a number from 0 to 5000",
      "genesys.waitFor: timeoutMs must be a positive number",
    ]);
    expect(bad.t.requester.calls).toHaveLength(0);
  });
});

describe("request headers", () => {
  it("reads a data action's velocity template as text with Accept: text/plain", async () => {
    const template = '{"query": "$esc.jsonString(${input.query})"}';
    const t = setup({
      mode: "read",
      respond: (_url, init) =>
        (init.headers as Record<string, string>).Accept === "text/plain"
          ? new Response(template, { headers: { "content-type": "text/plain" } })
          : Response.json({ message: "not acceptable", code: "not.acceptable", status: 406 }, { status: 406 }),
    });
    const r = await runInSandbox({
      request: t.requester.request,
      code: `const path = "/api/v2/integrations/actions/a1/templates/requesttemplate.vm";
             const before = await genesys.request({ method: "GET", path });
             const after = await genesys.request({ method: "GET", path, headers: { Accept: "text/plain" } });
             return [before.status, after.status, after.body];`,
    });
    expect(r.value).toEqual([406, 200, template]);
  });
});

describe("audit log", () => {
  it("keeps the status of an answer whose body fails to arrive", async () => {
    const broken = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"code":'));
        c.error(new TypeError("terminated"));
      },
    });
    const { requester, audit } = setup({ mode: "read", respond: () => new Response(broken, { status: 401, headers: { "content-type": "application/json" } }) });
    expect((await rejection(requester.request({ method: "GET", path: "/api/v2/users/abc" }))).message).toBe("network error calling Genesys Cloud");
    expect(requester.calls[0]).toMatchObject({ status: 401, error: "network error calling Genesys Cloud" });
    expect(audit()[0]).toMatchObject({ method: "GET", status: 401 });
  });

  it("writes one line per call with who, where and what, never a body, query or header", async () => {
    const { requester, audit, lines } = setup();
    await requester.request({ method: "PATCH", path: "/api/v2/users/abc", query: { secretQuery: "q-value" }, body: { title: "body-value" } });
    expect(lines).toHaveLength(2);
    expect(audit()[0]).toMatchObject({ method: "GET", path: "/api/v2/users/:id", beforeState: true });
    expect(audit()[1]).toEqual({
      time: expect.any(String),
      tool: "execute_write",
      userId: "user-1",
      homeOrgId: "org-home",
      orgId: "org-target",
      kind: "request",
      method: "PATCH",
      path: "/api/v2/users/:id",
      status: 200,
      durationMs: expect.any(Number),
    });
    for (const banned of ["q-value", "secretQuery", "body-value", TOKEN, "Bearer", "person@example.com"]) expect(lines.join("\n")).not.toContain(banned);
  });

  it("never logs a phone number, email or name placed in a path", async () => {
    const { requester, lines } = setup({ mode: "read" });
    await requester.request({ method: "GET", path: "/api/v2/externalcontacts/contacts/+436641234567" });
    await requester.request({ method: "GET", path: "/api/v2/users/jane.doe@example.com" });
    await rejection(requester.request({ method: "GET", path: "/api/v2/users/search/Jane%20Doe" }));
    await rejection(requester.request({ method: "GET", path: "/api/v2/nothing/+436641234567/jane.doe@example.com/Jane" }));
    await rejection(requester.request({ method: "GET", path: "/api/v2/users/Jane Doe" }));
    const all = lines.join("\n");
    for (const banned of ["436641234567", "jane", "Jane", "example.com", "Doe"]) expect(all).not.toContain(banned);
    expect(lines.map((l) => JSON.parse(l).path)).toEqual([
      "/api/v2/externalcontacts/contacts/:id",
      "/api/v2/users/:id",
      "/api/v2/users/search/:id",
      "/api/v2/:id/:id/:id/:id",
      "/api/v2/users/:id",
    ]);
  });

  it("records refusals with a reason code, uploads as their own kind", async () => {
    const { requester, audit } = setup({ mode: "read" });
    await rejection(requester.request({ method: "PATCH", path: "/api/v2/users/abc", body: {} }));
    await rejection(requester.request({ method: "POST", path: "/uploads/v2/scripter", form: { file: { filename: "a", contentType: "a/b", text: "x" } } }));
    await rejection(requester.fetchSigned({ url: S3_URL }));
    expect(audit()).toEqual([
      expect.objectContaining({ kind: "request", path: "/api/v2/users/:id", status: null, refused: true, reason: "read_only" }),
      expect.objectContaining({ kind: "upload", path: "/uploads/v2/scripter", refused: true, reason: "read_only" }),
      expect.objectContaining({ kind: "fetchSigned", host: "bucket-1.s3.eu-central-1.amazonaws.com", refused: true, reason: "url_not_seen" }),
    ]);
  });
});

describe("audit log from execute", () => {
  beforeEach(() => {
    setEnv();
    resetState();
    const g = new FakeGenesys();
    g.extra = (url) => (url.pathname === "/api/v2/users/u-9" ? Response.json({ id: "u-9", email: "someone@example.com" }) : undefined);
    g.install();
  });
  afterEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it("goes to console.log with the person's id and orgs, never their email", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const out = await executeCode(
      { ...session, gat: "gat-x" },
      `return (await genesys.request({ method: "GET", path: "/api/v2/users/u-9" })).body.email`,
      "read",
      { tool: "execute", userId: "user-1", homeOrgId: "org-home" },
    );
    expect(out.value).toBe("someone@example.com");
    const audits = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"kind"'));
    expect(audits).toHaveLength(1);
    expect(JSON.parse(audits[0]!)).toMatchObject({ tool: "execute", userId: "user-1", homeOrgId: "org-home", orgId: "org-target", path: "/api/v2/users/:id", status: 200 });
    expect(audits[0]).not.toContain("example.com");
  });
});
