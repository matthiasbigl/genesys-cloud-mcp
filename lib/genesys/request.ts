import { z } from "zod";
import { findRegion } from "@/lib/regions";
import type { AccessClaims } from "@/lib/session";

export type OperationMatch = { operationId: string; readOnly: boolean; template: string };
export type MatchOperation = (method: string, path: string) => OperationMatch | null;

export type GenesysResponse = { status: number; body: unknown; headers: Record<string, string> };

export type CallLogEntry = {
  method: string;
  path: string;
  operationId: string;
  status: number | null;
  attempts: number;
  durationMs: number;
  error?: string;
};

export type GenesysRequester = {
  request(input: unknown): Promise<GenesysResponse>;
  readonly calls: readonly CallLogEntry[];
};

export const REQUEST_LIMITS = {
  maxCalls: 50,
  maxConcurrent: 4,
  maxPathLength: 2048,
  maxQueryKeys: 50,
  maxQueryArrayLength: 100,
  maxQueryValueLength: 2048,
  maxBodyBytes: 1024 * 1024,
  maxResponseBytes: 5 * 1024 * 1024,
  timeoutMs: 20_000,
  maxRetries: 2,
  maxRetryAfterMs: 5_000,
  defaultRetryAfterMs: 1_000,
} as const;

const RETRYABLE_STATUS = new Set([429, 503]);
const SAFE_RESPONSE_HEADERS = ["content-type", "inin-correlation-id", "retry-after"] as const;

/** An error whose message is safe to show to the sandboxed code and the agent. */
export class GenesysRequestError extends Error {
  override name = "GenesysRequestError";
}

const scalar = z.union([z.string().max(REQUEST_LIMITS.maxQueryValueLength), z.number().finite(), z.boolean()]);

const RequestInput = z
  .object({
    method: z
      .string()
      .transform((m) => m.toUpperCase())
      .pipe(z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"])),
    path: z.string().min(1).max(REQUEST_LIMITS.maxPathLength),
    query: z
      .record(z.string().min(1).max(200), z.union([scalar, z.array(scalar).max(REQUEST_LIMITS.maxQueryArrayLength)]))
      .optional(),
    body: z.unknown().optional(),
  })
  .strict();

type ValidInput = z.infer<typeof RequestInput>;

// RFC 3986 pchar without the percent sign, plus "/" as the segment separator.
const PATH_CHARS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/%]+$/;
// Percent-encodings that could change how a path is routed: "/", ".", "\", "%", NUL and control bytes.
const FORBIDDEN_ENCODING = /%(2f|2e|5c|25|0[0-9a-f]|1[0-9a-f]|7f)/i;

export function validatePath(path: string): string | null {
  if (!path.startsWith("/api/v2/")) return "path must start with /api/v2/";
  if (path.length > REQUEST_LIMITS.maxPathLength) return `path is longer than ${REQUEST_LIMITS.maxPathLength} characters`;
  if (path.includes("?") || path.includes("#")) return "path must not contain a query string or fragment; pass query parameters in `query`";
  if (path.includes("\\")) return "path must not contain a backslash";
  if (path.includes("//")) return "path must not contain an empty segment (//)";
  if (path.includes("..")) return "path must not contain ..";
  if (path.split("/").some((segment) => segment === ".")) return "path must not contain a . segment";
  if (!PATH_CHARS.test(path)) return "path contains characters that must be percent-encoded (use encodeURIComponent on ids and names)";
  if (/%(?![0-9a-fA-F]{2})/.test(path)) return "path contains a malformed percent-encoding";
  if (FORBIDDEN_ENCODING.test(path)) return "path must not percent-encode /, ., \\, % or control characters";
  return null;
}

function fail(message: string): never {
  throw new GenesysRequestError(message);
}

function parseInput(input: unknown): ValidInput {
  const parsed = RequestInput.safeParse(input);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.length ? i.path.join(".") : "input"}: ${i.message}`)
      .join("; ");
    fail(`Invalid genesys.request input (${issues}). Expected { method, path, query?, body? }.`);
  }
  return parsed.data;
}

function encodeBody(method: string, body: unknown): string | undefined {
  if (body === undefined) return undefined;
  if (method === "GET") fail("GET requests cannot have a body");
  let text: string | undefined;
  try {
    text = JSON.stringify(body);
  } catch {
    fail("body must be JSON-serializable");
  }
  if (text === undefined) fail("body must be JSON-serializable");
  if (new TextEncoder().encode(text).byteLength > REQUEST_LIMITS.maxBodyBytes) {
    fail(`body is larger than ${REQUEST_LIMITS.maxBodyBytes / 1024 / 1024} MB`);
  }
  return text;
}

function buildUrl(apiHost: string, path: string, query: ValidInput["query"]): URL {
  const url = new URL(path, `https://${apiHost}`);
  if (
    url.protocol !== "https:" ||
    url.host !== apiHost ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== path ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    fail("path does not resolve to a Genesys Cloud API URL");
  }
  if (query) {
    const keys = Object.keys(query);
    if (keys.length > REQUEST_LIMITS.maxQueryKeys) fail(`query has more than ${REQUEST_LIMITS.maxQueryKeys} keys`);
    const params = new URLSearchParams();
    for (const key of keys) {
      const value = query[key]!;
      for (const v of Array.isArray(value) ? value : [value]) params.append(key, String(v));
    }
    const search = params.toString();
    if (search) url.search = search;
  }
  return url;
}

function retryDelayMs(header: string | null): number {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, REQUEST_LIMITS.maxRetryAfterMs);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), REQUEST_LIMITS.maxRetryAfterMs);
  }
  return REQUEST_LIMITS.defaultRetryAfterMs;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new GenesysRequestError("request was cancelled"));
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GenesysRequestError("request was cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > REQUEST_LIMITS.maxResponseBytes) {
    await response.body?.cancel().catch(() => {});
    tooLarge();
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > REQUEST_LIMITS.maxResponseBytes) {
      await reader.cancel().catch(() => {});
      tooLarge();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function tooLarge(): never {
  fail(
    `Response is larger than ${REQUEST_LIMITS.maxResponseBytes / 1024 / 1024} MB; request less (smaller pageSize, fewer expands, or a narrower query).`,
  );
}

function parseBody(text: string, contentType: string): unknown {
  if (text === "") return null;
  if (/\bjson\b/i.test(contentType)) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  return text;
}

function safeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SAFE_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

function describeFetchError(error: unknown): string {
  if (error instanceof GenesysRequestError) return error.message;
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return `Genesys Cloud did not answer within ${REQUEST_LIMITS.timeoutMs / 1000} s`;
  if (name === "AbortError") return "request was cancelled";
  return "network error calling Genesys Cloud";
}

function redact(message: string, secrets: readonly string[]): string {
  let out = message;
  for (const secret of secrets) if (secret) out = out.split(secret).join("[redacted]");
  return out;
}

function createLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

export function createGenesysRequester(opts: {
  session: AccessClaims;
  mode: "read" | "write";
  matchOperation: MatchOperation;
  fetchImpl?: typeof fetch;
  maxCalls?: number;
  maxConcurrent?: number;
  signal?: AbortSignal;
}): GenesysRequester {
  const { session, mode, matchOperation } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxCalls = opts.maxCalls ?? REQUEST_LIMITS.maxCalls;
  const limit = createLimiter(opts.maxConcurrent ?? REQUEST_LIMITS.maxConcurrent);
  const calls: CallLogEntry[] = [];
  let started = 0;

  async function send(input: unknown): Promise<GenesysResponse> {
    const { method, path, query, body } = parseInput(input);
    const pathProblem = validatePath(path);
    if (pathProblem) fail(`Invalid path "${path.slice(0, 200)}": ${pathProblem}`);

    const match = matchOperation(method, path);
    if (!match) {
      fail(`${method} ${path} is not a documented Genesys Cloud API operation. Search the catalog for the right method and path.`);
    }
    if (mode === "read" && !match.readOnly) {
      fail(
        `${method} ${match.template} (${match.operationId}) can change data; it is not allowed in execute. Use execute_write for operations that change data.`,
      );
    }

    const region = findRegion(session.region);
    if (!region) fail("the session's Genesys Cloud region is unknown");
    const url = buildUrl(region.apiHost, path, query);
    const payload = encodeBody(method, body);

    if (started >= maxCalls) fail(`This run already made ${maxCalls} API calls, the most one run may make. Return what you have, or do the rest in another run.`);
    started++;

    const entry: CallLogEntry = { method, path, operationId: match.operationId, status: null, attempts: 0, durationMs: 0 };
    calls.push(entry);
    const t0 = performance.now();
    try {
      return await limit(async () => {
        for (;;) {
          entry.attempts++;
          const headers: Record<string, string> = {
            Authorization: `Bearer ${session.gat}`,
            Accept: "application/json",
          };
          if (payload !== undefined) headers["Content-Type"] = "application/json";
          const timeout = AbortSignal.timeout(REQUEST_LIMITS.timeoutMs);
          const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
          let response: Response;
          try {
            response = await fetchImpl(url, { method, headers, body: payload, redirect: "error", signal, cache: "no-store" });
          } catch (error) {
            fail(describeFetchError(error));
          }
          const retryable = match.readOnly ? RETRYABLE_STATUS.has(response.status) : response.status === 429;
          if (retryable && entry.attempts <= REQUEST_LIMITS.maxRetries) {
            await response.body?.cancel().catch(() => {});
            await sleep(retryDelayMs(response.headers.get("retry-after")), opts.signal);
            continue;
          }
          let text: string;
          try {
            text = await readCapped(response);
          } catch (error) {
            fail(describeFetchError(error));
          }
          entry.status = response.status;
          return {
            status: response.status,
            body: parseBody(text, response.headers.get("content-type") ?? ""),
            headers: safeHeaders(response.headers),
          };
        }
      });
    } catch (error) {
      entry.error = redact(error instanceof GenesysRequestError ? error.message : "request failed", [session.gat]);
      throw error;
    } finally {
      entry.durationMs = Math.round(performance.now() - t0);
    }
  }

  return {
    calls,
    async request(input: unknown): Promise<GenesysResponse> {
      try {
        return await send(input);
      } catch (error) {
        const message = error instanceof GenesysRequestError ? error.message : "request failed";
        throw new GenesysRequestError(redact(message, [session.gat]));
      }
    },
  };
}
