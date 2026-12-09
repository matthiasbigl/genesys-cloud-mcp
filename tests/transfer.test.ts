import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { matchOperation, pathWords } from "@/lib/catalog";
import { createGenesysRequester, HANDLE_PREFIX, signedUrlExpiry } from "@/lib/genesys/request";
import { runInSandbox } from "@/lib/sandbox";
import type { AccessClaims } from "@/lib/session";

const TOKEN_DEV = "SECRET-GAT-DEV-0123456789";
const TOKEN_PROD = "SECRET-GAT-PROD-0123456789";
const KEYS = [new Uint8Array(32).fill(9)];
const OWNER = { keys: KEYS, userId: "user-1", homeOrgId: "org-home" };
const base = { sub: "user-1", email: "person@example.com", orgName: "x", region: "mypurecloud.de", clientId: "c1" };
const DEV: AccessClaims = { ...base, orgId: "org-dev", gat: TOKEN_DEV };
const PROD: AccessClaims = { ...base, orgId: "org-prod", gat: TOKEN_PROD };

function amzDate(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}
function src(expires = 900, at = new Date()): string {
  return `https://export-bucket.s3.eu-central-1.amazonaws.com/flows/main.yaml?X-Amz-Date=${amzDate(at)}&X-Amz-Expires=${expires}&X-Amz-Signature=srcsig123`;
}
const DST = "https://import-bucket.s3.eu-central-1.amazonaws.com/upload/abc?X-Amz-Signature=dstsig456";
const UPLOAD_HEADERS = { "x-amz-server-side-encryption": "AES256" };

type Respond = (url: URL, init: RequestInit) => Response | Promise<Response>;

/** The Genesys API: the export job hands out the download URL, the import job the upload URL and its headers. */
function api(downloadUrl: string): Respond {
  return (url) =>
    url.pathname === "/api/v2/flows/jobs"
      ? Response.json({ id: "imp-1", presignedUrl: DST, headers: UPLOAD_HEADERS })
      : Response.json({ id: "exp-1", status: "Success", downloadUrl });
}

function setup(opts: {
  session: AccessClaims;
  mode?: "read" | "write";
  respond: Respond;
  handles?: { keys: Uint8Array[]; userId: string; homeOrgId: string } | null;
  transferMaxBytes?: number;
  fetchImpl?: typeof fetch;
}) {
  const lines: string[] = [];
  const fetchImpl = vi.fn(
    opts.fetchImpl ?? (async (input: string | URL | Request, init?: RequestInit) => opts.respond(new URL(String(input)), init ?? {})),
  );
  const requester = createGenesysRequester({
    session: opts.session,
    mode: opts.mode ?? "write",
    matchOperation,
    pathWords: pathWords(),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    handles: opts.handles === null ? undefined : (opts.handles ?? OWNER),
    transferMaxBytes: opts.transferMaxBytes,
    audit: { context: { tool: "execute_write", userId: "user-1", homeOrgId: "org-home" }, write: (l) => lines.push(l) },
  });
  return { requester, fetchImpl, audit: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>), lines };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

/** A source body made on demand: chunk n is produced only when someone reads it. */
function lazyBody(chunks: number, size: number, stats: { pulled: number; cancelled: boolean }) {
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (stats.pulled >= chunks) return controller.close();
        stats.pulled++;
        controller.enqueue(new Uint8Array(size).fill(stats.pulled % 251));
      },
      cancel() {
        stats.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
}

/** Reads an upload body the way a server would, chunk by chunk, noting how far the source ran ahead. */
async function drain(body: unknown, stats: { pulled: number }) {
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  let bytes = 0;
  let chunks = 0;
  let maxAhead = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks++;
    bytes += value.byteLength;
    maxAhead = Math.max(maxAhead, stats.pulled - chunks);
  }
  return { bytes, chunks, maxAhead };
}

/** DEV run 1 and the handle it returns. */
async function devHandle(url = src(), handles = OWNER) {
  const dev = setup({ session: DEV, mode: "read", respond: api(url), handles });
  await dev.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
  return { handle: await dev.requester.handle({ url }), dev };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("transfer", () => {
  it("streams the source into the upload chunk by chunk, never holding the file", async () => {
    const CHUNKS = 400;
    const SIZE = 64 * 1024;
    const stats = { pulled: 0, cancelled: false };
    let seen: Awaited<ReturnType<typeof drain>> | undefined;
    let pulledWhenUploadStarted = -1;
    let uploadInit: RequestInit | undefined;
    const url = src();
    const t = setup({
      session: PROD,
      respond: async (u, init) => {
        if (u.hostname.startsWith("api.")) return api(url)(u, init);
        if (u.hostname.startsWith("export-bucket")) {
          return new Response(lazyBody(CHUNKS, SIZE, stats), { headers: { "content-length": String(CHUNKS * SIZE) } });
        }
        uploadInit = init;
        pulledWhenUploadStarted = stats.pulled;
        seen = await drain(init.body, stats);
        return new Response(null, { status: 200 });
      },
    });
    await t.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    const res = await t.requester.transfer({ from: url, to: DST, headers: UPLOAD_HEADERS });

    expect(res).toEqual({ status: 200, bytes: CHUNKS * SIZE });
    expect(pulledWhenUploadStarted).toBe(0);
    expect(seen).toMatchObject({ bytes: CHUNKS * SIZE, chunks: CHUNKS });
    expect(seen!.maxAhead).toBeLessThanOrEqual(1);
    expect(uploadInit).toMatchObject({ method: "PUT", duplex: "half", redirect: "error", credentials: "omit" });
    expect(uploadInit!.headers).toEqual({ ...UPLOAD_HEADERS, "content-length": String(CHUNKS * SIZE) });
    expect(t.requester.calls.at(-1)).toMatchObject({ operationId: "transfer", status: 200 });
  });

  it("aborts once the stream passes the size cap", async () => {
    const stats = { pulled: 0, cancelled: false };
    let received = 0;
    const url = src();
    const t = setup({
      session: PROD,
      transferMaxBytes: 1024 * 1024,
      respond: async (u, init) => {
        if (u.hostname.startsWith("api.")) return api(url)(u, init);
        if (u.hostname.startsWith("export-bucket")) return new Response(lazyBody(48, 64 * 1024, stats));
        const reader = (init.body as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
        }
        return new Response(null);
      },
    });
    await t.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    const err = await rejection(t.requester.transfer({ from: url, to: DST }));
    expect(err.message).toMatch(/larger than 1 MB/);
    expect(received).toBeLessThanOrEqual(1024 * 1024);
    expect(stats.pulled).toBe(17);
    expect(stats.cancelled).toBe(true);
    expect(t.audit().at(-1)).toMatchObject({ kind: "transfer", status: null, bytes: 17 * 64 * 1024 });
  });

  it("refuses a source that declares more than the cap before uploading anything", async () => {
    const url = src();
    const t = setup({
      session: PROD,
      transferMaxBytes: 1024 * 1024,
      respond: (u, init) =>
        u.hostname.startsWith("api.") ? api(url)(u, init) : new Response("x", { headers: { "content-length": String(2 * 1024 * 1024) } }),
    });
    await t.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    expect((await rejection(t.requester.transfer({ from: url, to: DST }))).message).toMatch(/larger than 1 MB/);
    expect(t.fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("sends no Authorization or other credential to either side", async () => {
    const url = src();
    const t = setup({
      session: PROD,
      respond: async (u, init) => {
        if (u.hostname.startsWith("api.")) return api(url)(u, init);
        if (init.body) await new Response(init.body as ReadableStream).arrayBuffer();
        return new Response("flow: {}");
      },
    });
    await t.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    expect((await rejection(t.requester.transfer({ from: url, to: DST, headers: { Authorization: `Bearer ${TOKEN_PROD}` } }))).message).toMatch(
      /not passed/,
    );
    await t.requester.transfer({ from: url, to: DST, headers: UPLOAD_HEADERS });
    const [get, put] = t.fetchImpl.mock.calls.slice(-2).map((c) => c[1]!);
    for (const init of [get!, put!]) {
      const names = Object.keys(init.headers as Record<string, string>).map((n) => n.toLowerCase());
      expect(names).not.toContain("authorization");
      expect(names).not.toContain("cookie");
      expect(JSON.stringify(init.headers)).not.toContain("SECRET-GAT");
      expect(init.credentials).toBe("omit");
      expect(init.redirect).toBe("error");
    }
    expect(get!.headers).toEqual({});
  });

  it("refuses a to or from URL not seen in this run", async () => {
    const url = src();
    const t = setup({ session: PROD, respond: api(url) });
    await t.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    expect((await rejection(t.requester.transfer({ from: url, to: DST }))).message).toMatch(/this to did not appear/);
    const other = setup({ session: PROD, respond: api(url) });
    await other.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    expect((await rejection(other.requester.transfer({ from: url, to: DST }))).message).toMatch(/this from did not appear/);
    expect(t.fetchImpl).toHaveBeenCalledTimes(1);
    expect(other.fetchImpl).toHaveBeenCalledTimes(1);
    expect(t.audit().at(-1)).toMatchObject({ kind: "transfer", refused: true, reason: "url_not_seen" });
  });

  it("refuses a seen URL on a host that is neither Genesys nor S3", async () => {
    const evil = "https://evil.example/upload";
    const t = setup({ session: PROD, respond: () => Response.json({ presignedUrl: evil, downloadUrl: src() }) });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    expect((await rejection(t.requester.transfer({ from: src(), to: evil }))).message).toMatch(/neither/);
  });

  it("is refused in execute, in the bridge and from the sandbox", async () => {
    const url = src();
    const t = setup({ session: PROD, mode: "read", respond: api(url) });
    await t.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    expect((await rejection(t.requester.transfer({ from: url, to: url }))).message).toMatch(/only in execute_write/);
    const r = await runInSandbox({
      request: t.requester.request,
      transfer: t.requester.transfer,
      code: `const job = await genesys.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
             try { await genesys.transfer({ from: job.body.downloadUrl, to: job.body.downloadUrl }); return "sent" } catch (e) { return e.message }`,
    });
    expect(r.value).toMatch(/only in execute_write/);
    expect(t.fetchImpl).toHaveBeenCalledTimes(2);
    expect(t.audit().at(-1)).toMatchObject({ kind: "transfer", refused: true, reason: "read_only" });
  });
});

describe("transfer handles", () => {
  it("move a flow from DEV to PROD in two single-org runs, through the sandbox", async () => {
    const url = src();
    const dev = setup({ session: DEV, mode: "read", respond: api(url) });
    const run1 = await runInSandbox({
      request: dev.requester.request,
      handle: dev.requester.handle,
      code: `const job = await genesys.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
             return genesys.handle(job.body.downloadUrl);`,
    });
    expect(run1.ok).toBe(true);
    const handle = run1.value as string;
    expect(handle.startsWith(HANDLE_PREFIX)).toBe(true);

    let uploaded = "";
    const prod = setup({
      session: PROD,
      respond: async (u, init) => {
        if (u.hostname.startsWith("api.")) return api("https://unrelated.s3.amazonaws.com/x")(u, init);
        if (u.hostname.startsWith("export-bucket")) return new Response("flow:\n  name: Main\n");
        uploaded = await new Response(init.body as ReadableStream).text();
        return new Response(null, { status: 200 });
      },
    });
    const run2 = await runInSandbox({
      request: prod.requester.request,
      transfer: prod.requester.transfer,
      code: `const job = await genesys.request({ method: "POST", path: "/api/v2/flows/jobs", body: {} });
             return await genesys.transfer({ from: ${JSON.stringify(handle)}, to: job.body.presignedUrl, headers: job.body.headers });`,
    });
    expect(run2.value).toEqual({ status: 200, bytes: 19 });
    expect(uploaded).toBe("flow:\n  name: Main\n");
    expect(JSON.stringify(run2)).not.toContain("name: Main");
    expect(dev.fetchImpl.mock.calls.map((c) => new URL(String(c[0])).hostname)).toEqual(["api.mypurecloud.de"]);
    expect(prod.fetchImpl.mock.calls.every((c) => !String(c[0]).includes("org-dev"))).toBe(true);
  });

  it("never contain the URL in plaintext", async () => {
    const url = src();
    const { handle } = await devHandle(url);
    const decoded = handle
      .slice(HANDLE_PREFIX.length)
      .split(".")
      .map((part) => Buffer.from(part, "base64url").toString("latin1"))
      .join(" ");
    for (const piece of [url, "export-bucket", "amazonaws", "X-Amz", "srcsig123", "flows/main.yaml", "org-dev"]) {
      expect(handle).not.toContain(piece);
      expect(decoded).not.toContain(piece);
    }
  });

  it("are refused for another person or home org", async () => {
    const { handle } = await devHandle();
    for (const handles of [
      { ...OWNER, userId: "user-2" },
      { ...OWNER, homeOrgId: "org-other-home" },
    ]) {
      const t = setup({ session: PROD, respond: api("https://x.s3.amazonaws.com/y"), handles });
      await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
      expect((await rejection(t.requester.transfer({ from: handle, to: DST }))).message).toMatch(/another person or home org/);
      expect(t.fetchImpl).toHaveBeenCalledTimes(1);
      expect(t.audit().at(-1)).toMatchObject({ kind: "transfer", refused: true, reason: "handle_other_owner" });
    }
  });

  it("are refused after 15 minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const url = src(3600);
    const { handle } = await devHandle(url);
    const t = setup({ session: PROD, respond: api("https://x.s3.amazonaws.com/y") });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    vi.setSystemTime(Date.now() + 16 * 60 * 1000);
    expect((await rejection(t.requester.transfer({ from: handle, to: DST }))).message).toMatch(/invalid or has expired/);
    expect(t.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("expire with the URL when it says it expires sooner", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const url = src(120);
    expect(signedUrlExpiry(new URL(url))).toBe(Math.floor(Date.now() / 1000) + 120);
    const { handle } = await devHandle(url);
    const t = setup({ session: PROD, respond: api("https://x.s3.amazonaws.com/y") });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    vi.setSystemTime(Date.now() + 3 * 60 * 1000);
    expect((await rejection(t.requester.transfer({ from: handle, to: DST }))).message).toMatch(/invalid or has expired/);

    const old = src(60, new Date(Date.now() - 10 * 60 * 1000));
    const dev = setup({ session: DEV, mode: "read", respond: api(old) });
    await dev.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    expect((await rejection(dev.requester.handle({ url: old }))).message).toMatch(/already expired/);
  });

  it("are refused when tampered with", async () => {
    const { handle } = await devHandle();
    const body = handle.slice(HANDLE_PREFIX.length);
    const parts = body.split(".");
    const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);
    const tampered = [
      HANDLE_PREFIX + [parts[0], parts[1], parts[2], flip(parts[3]!, 5), parts[4]].join("."),
      HANDLE_PREFIX + [parts[0], parts[1], parts[2], parts[3], flip(parts[4]!, 3)].join("."),
      HANDLE_PREFIX + body.slice(0, -4),
      HANDLE_PREFIX + "x",
    ];
    for (const bad of tampered) {
      const t = setup({ session: PROD, respond: api("https://x.s3.amazonaws.com/y") });
      await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
      expect((await rejection(t.requester.transfer({ from: bad, to: DST }))).message).toMatch(/invalid or has expired/);
      expect(t.fetchImpl).toHaveBeenCalledTimes(1);
    }
    const otherKey = setup({ session: PROD, respond: api("https://x.s3.amazonaws.com/y"), handles: { ...OWNER, keys: [new Uint8Array(32).fill(1)] } });
    await otherKey.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    expect((await rejection(otherKey.requester.transfer({ from: handle, to: DST }))).message).toMatch(/invalid or has expired/);
  });

  it("are made only from a URL seen in this run, in execute too", async () => {
    const t = setup({ session: DEV, mode: "read", respond: api(src()) });
    expect((await rejection(t.requester.handle({ url: src() }))).message).toMatch(/did not appear/);
    const none = setup({ session: DEV, mode: "read", respond: api(src()), handles: null });
    const url = src();
    await none.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
    expect((await rejection(none.requester.handle({ url }))).message).toMatch(/not available/);
  });
});

describe("transfer audit", () => {
  it("logs hosts, the source org from the handle and the target org, never a URL", async () => {
    const url = src();
    const { handle, dev } = await devHandle(url);
    const t = setup({
      session: PROD,
      respond: async (u, init) => {
        if (u.hostname.startsWith("api.")) return api("https://x.s3.amazonaws.com/y")(u, init);
        if (u.hostname.startsWith("export-bucket")) return new Response("abc");
        await new Response(init.body as ReadableStream).arrayBuffer();
        return new Response(null);
      },
    });
    await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
    await t.requester.transfer({ from: handle, to: DST, headers: UPLOAD_HEADERS });

    const handleLine = dev.audit().at(-1)!;
    expect(handleLine).toMatchObject({ kind: "handle", orgId: "org-dev", host: "export-bucket.s3.eu-central-1.amazonaws.com" });
    const line = t.audit().at(-1)!;
    expect(line).toEqual({
      time: expect.any(String),
      tool: "execute_write",
      userId: "user-1",
      homeOrgId: "org-home",
      orgId: "org-prod",
      kind: "transfer",
      method: "PUT",
      fromHost: "export-bucket.s3.eu-central-1.amazonaws.com",
      toHost: "import-bucket.s3.eu-central-1.amazonaws.com",
      sourceOrgId: "org-dev",
      bytes: 3,
      status: 200,
      durationMs: expect.any(Number),
    });
    for (const text of [...t.lines, ...dev.lines]) {
      for (const piece of ["X-Amz", "Signature", "srcsig123", "dstsig456", "/flows/main.yaml", "/upload/abc", HANDLE_PREFIX, "SECRET-GAT"]) {
        expect(text).not.toContain(piece);
      }
    }
  });
});

describe("transfer over real sockets", () => {
  it("streams with fetch and passes the source's content-length to the upload", async () => {
    const SIZE = 5 * 1024 * 1024;
    let upload: { headers: IncomingMessage["headers"]; bytes: number; chunks: number } | undefined;
    const server = createServer((req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-length": String(SIZE), "content-type": "application/octet-stream" });
        const chunk = Buffer.alloc(64 * 1024, 7);
        let sent = 0;
        const pump = () => {
          while (sent < SIZE) {
            sent += chunk.length;
            if (!res.write(chunk)) return void res.once("drain", pump);
          }
          res.end();
        };
        return pump();
      }
      let bytes = 0;
      let chunks = 0;
      req.on("data", (c: Buffer) => {
        bytes += c.length;
        chunks++;
      });
      req.on("end", () => {
        upload = { headers: req.headers, bytes, chunks };
        res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const url = src();
      const local: typeof fetch = async (input, init) => {
        const u = new URL(String(input));
        if (u.hostname.startsWith("api.")) return api(url)(u, init ?? {});
        return fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
      };
      const t = setup({ session: PROD, respond: api(url), fetchImpl: local });
      await t.requester.request({ method: "GET", path: "/api/v2/flows/export/jobs/exp-1" });
      await t.requester.request({ method: "POST", path: "/api/v2/flows/jobs" });
      expect(await t.requester.transfer({ from: url, to: DST, headers: UPLOAD_HEADERS })).toEqual({ status: 200, bytes: SIZE });
      expect(upload!.bytes).toBe(SIZE);
      expect(upload!.chunks).toBeGreaterThan(1);
      expect(upload!.headers["content-length"]).toBe(String(SIZE));
      expect(upload!.headers["transfer-encoding"]).toBeUndefined();
      expect(upload!.headers["x-amz-server-side-encryption"]).toBe("AES256");
      expect(upload!.headers.authorization).toBeUndefined();
    } finally {
      server.close();
    }
  });
});
