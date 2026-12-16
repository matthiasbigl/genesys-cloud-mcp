import { z } from "zod";
import { findRegion, type Region } from "@/lib/regions";
import { seal, unseal } from "@/lib/seal";
import type { AccessClaims } from "@/lib/session";

export type OperationMatch = { operationId: string; readOnly: boolean; template: string };
export type MatchOperation = (method: string, path: string) => OperationMatch | null;

export type GenesysResponse = { status: number; body: unknown; headers: Record<string, string> };
export type SignedResponse = { status: number; contentType: string; text?: string; base64?: string };
export type TransferResponse = { status: number; bytes: number };

export type CallLogEntry = {
  method: string;
  path: string;
  operationId: string;
  status: number | null;
  attempts: number;
  durationMs: number;
  error?: string;
  /** The `code` of a Genesys error answer (status 400 or more), such as bad.credentials. */
  code?: string;
  /** A GET the bridge sent on its own, before a PUT, PATCH or DELETE, to read what the write replaces. */
  beforeState?: true;
};

/**
 * What a PUT, PATCH or DELETE replaced: the write's method, path and operationId, and the status
 * and body of a GET on the same path just before it. before is a string when there is none to give.
 */
export type BeforeState = { method: string; path: string; operationId: string; status: number | null; before: unknown };

/**
 * How much execute_write reads before each PUT, PATCH and DELETE. full: the object. summary: its
 * version and name only, for bulk changes. off: nothing, so no GET and no call spent.
 */
export const BEFORE_STATE_MODES = ["full", "summary", "off"] as const;
export type BeforeStateMode = (typeof BEFORE_STATE_MODES)[number];

/** Who a run acts for, for the audit log. The org it acts in is the session's orgId. */
export type AuditContext = { tool: string; userId: string; homeOrgId: string };

/** One JSON line per bridge call. Never a body, query string, header, token, signed URL or personal data. */
export type AuditLine = {
  time: string;
  tool: string;
  userId: string;
  homeOrgId: string;
  orgId: string;
  kind: "request" | "upload" | "fetchSigned" | "transfer" | "handle";
  method: string | null;
  path?: string | null;
  host?: string | null;
  /** transfer: the hosts read from and written to, the org the source belongs to, and the bytes moved. */
  fromHost?: string | null;
  toHost?: string | null;
  sourceOrgId?: string | null;
  bytes?: number | null;
  status: number | null;
  durationMs: number;
  refused?: true;
  reason?: string;
  /** A GET the bridge sent itself to read the state a write replaces; the code never asked for it. */
  beforeState?: true;
};

export type GenesysRequester = {
  request(input: unknown): Promise<GenesysResponse>;
  fetchSigned(input: unknown): Promise<SignedResponse>;
  transfer(input: unknown): Promise<TransferResponse>;
  handle(input: unknown): Promise<string>;
  readonly calls: readonly CallLogEntry[];
  /** In execute_write, one entry per PUT, PATCH or DELETE that was sent, in call order. */
  readonly beforeStates: readonly BeforeState[];
};

export const REQUEST_LIMITS = {
  maxCalls: 100,
  maxConcurrent: 4,
  maxPathLength: 2048,
  maxQueryKeys: 50,
  maxQueryArrayLength: 100,
  maxQueryValueLength: 2048,
  maxBodyBytes: 1024 * 1024,
  maxUploadBytes: 1024 * 1024,
  maxFormFields: 20,
  maxResponseBytes: 5 * 1024 * 1024,
  maxSignedUrlLength: 4096,
  maxSeenUrls: 5_000,
  transferMaxBytes: 50 * 1024 * 1024,
  transferTimeoutMs: 50_000,
  handleTtlSeconds: 15 * 60,
  maxBeforeStateBytes: 50 * 1024,
  timeoutMs: 20_000,
  maxRetries: 2,
  maxRetryAfterMs: 5_000,
  defaultRetryAfterMs: 1_000,
} as const;

/**
 * Write targets that could raise someone's rights or plant a lasting way in. Any method but GET
 * to these is refused before it reaches Genesys, in execute_write too. `*` is one path segment.
 * WRITE_DENY_EXTRA adds to this list; nothing removes from it.
 */
export const WRITE_DENYLIST = [
  "/api/v2/oauth",
  "/api/v2/authorization/roles",
  "/api/v2/authorization/subjects",
  "/api/v2/authorization/policies",
  "/api/v2/authorization/settings",
  "/api/v2/users/*/roles",
  "/api/v2/users/*/password",
  "/api/v2/orgauthorization",
  "/api/v2/integrations/credentials",
  "/api/v2/identityproviders",
  "/api/v2/organizations/authentication",
  "/api/v2/organizations/ipaddressauthentication",
  "/api/v2/organizations/whitelist",
  "/api/v2/tokens/timeout",
] as const;

const RETRYABLE_STATUS = new Set([429, 503]);
const SAFE_RESPONSE_HEADERS = ["content-type", "inin-correlation-id", "retry-after", "etag"] as const;
/**
 * Request headers code may set: Accept, and the header parameters the spec declares that have
 * nothing to do with sign-in. Authorization, cookies, Host and proxy headers are never passed.
 */
const REQUEST_HEADERS: Record<string, string> = {
  accept: "Accept",
  "accept-language": "Accept-Language",
  "if-match": "If-Match",
  "if-none-match": "If-None-Match",
  "idempotency-key": "Idempotency-Key",
};
const UPLOAD_PREFIX = "/uploads/v2/";
/** Writes whose target the bridge reads first, so the agent and the person can see what was there and put it back. */
const BEFORE_STATE_METHODS = new Set(["PUT", "PATCH", "DELETE"]);
/** What genesys.handle returns: a sealed source URL for genesys.transfer in a later run. */
export const HANDLE_PREFIX = "gctransfer.";

/** An error whose message is safe to show to the sandboxed code and the agent. reason is a short code for the audit log. */
export class GenesysRequestError extends Error {
  override name = "GenesysRequestError";
  constructor(
    message: string,
    readonly reason = "invalid",
  ) {
    super(message);
  }
}

const scalar = z.union([z.string().max(REQUEST_LIMITS.maxQueryValueLength), z.number().finite(), z.boolean()]);

const FormInput = z
  .object({
    file: z
      .object({
        field: z.string().regex(/^[A-Za-z0-9_-]{1,50}$/).optional(),
        filename: z
          .string()
          .min(1)
          .max(200)
          .regex(/^[^"\\\x00-\x1f\x7f]+$/, "filename must not contain quotes, backslashes or control characters"),
        contentType: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/, "contentType must look like type/subtype"),
        text: z.string().optional(),
        base64: z.string().optional(),
      })
      .strict()
      .refine((f) => (f.text === undefined) !== (f.base64 === undefined), "give exactly one of file.text or file.base64"),
    fields: z.record(z.string().min(1).max(100), z.string().max(REQUEST_LIMITS.maxQueryValueLength)).optional(),
  })
  .strict();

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
    form: FormInput.optional(),
    headers: z.record(z.string().max(100), z.string().max(1024)).optional(),
  })
  .strict();

const SignedInput = z
  .object({
    url: z.string().min(1).max(REQUEST_LIMITS.maxSignedUrlLength),
    method: z
      .string()
      .transform((m) => m.toUpperCase())
      .pipe(z.enum(["GET", "PUT", "POST"]))
      .optional(),
    body: z.string().optional(),
    bodyBase64: z.string().optional(),
    contentType: z
      .string()
      .max(100)
      .regex(/^[\w.+-]+\/[\w.+-]+(;[ \w=.+-]*)?$/)
      .optional(),
    headers: z.record(z.string().max(100), z.string().max(2048)).optional(),
  })
  .strict();

const TransferInput = z
  .object({
    from: z.string().min(1).max(16_384),
    to: z.string().min(1).max(REQUEST_LIMITS.maxSignedUrlLength),
    method: z
      .string()
      .transform((m) => m.toUpperCase())
      .pipe(z.enum(["PUT", "POST"]))
      .optional(),
    contentType: SignedInput.shape.contentType,
    headers: SignedInput.shape.headers,
  })
  .strict();

const HandleInput = z.object({ url: z.string().min(1).max(REQUEST_LIMITS.maxSignedUrlLength) }).strict();

/** What a transfer handle seals: who may use it, the org and region the URL came from, and the URL. */
type SealedHandle = { sub: string; home: string; src: string; reg: string; u: string };

type ValidInput = z.infer<typeof RequestInput>;
type ValidForm = z.infer<typeof FormInput>;
type Line = Partial<AuditLine> & { sent?: boolean };

/** When a presigned URL stops working, in Unix seconds, if it says so: S3 v4 (X-Amz-Date + X-Amz-Expires) or v2 (Expires). */
export function signedUrlExpiry(url: URL): number | null {
  const date = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(url.searchParams.get("X-Amz-Date") ?? "");
  const expires = url.searchParams.get("X-Amz-Expires");
  if (date && expires && /^\d{1,7}$/.test(expires)) {
    const [, y, mo, d, h, mi, se] = date.map(Number) as number[];
    return Date.UTC(y!, mo! - 1, d!, h!, mi!, se!) / 1000 + Number(expires);
  }
  const v2 = url.searchParams.get("Expires");
  if (v2 && /^\d{9,11}$/.test(v2)) return Number(v2);
  return null;
}

// RFC 3986 pchar without the percent sign, plus "/" as the segment separator.
const PATH_CHARS = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/%]+$/;
// Percent-encodings that could change how a path is routed: "/", ".", "\", "%", NUL and control bytes.
const FORBIDDEN_ENCODING = /%(2f|2e|5c|25|0[0-9a-f]|1[0-9a-f]|7f)/i;

export function validatePath(path: string): string | null {
  if (!path.startsWith("/api/v2/") && !path.startsWith(UPLOAD_PREFIX)) return "path must start with /api/v2/ (or /uploads/v2/ for a file upload)";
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

/** Segments as a server may route them: percent-decoded, lowercased, without ;matrix parameters, no empty ones. */
function routeSegments(path: string): string[] {
  let decoded = path;
  try {
    decoded = decodeURIComponent(path);
  } catch {}
  return decoded
    .toLowerCase()
    .split("/")
    .map((s) => s.split(";")[0]!)
    .filter(Boolean);
}

/** The denylist entry a write to this path falls under, or null. Matched by whole segments on the normalised, lowercased path. */
export function deniedWrite(path: string, extra: readonly string[] = []): string | null {
  const segments = routeSegments(path);
  for (const entry of [...WRITE_DENYLIST, ...extra]) {
    const want = routeSegments(entry);
    if (want.length && want.length <= segments.length && want.every((w, i) => w === "*" || w === segments[i])) return entry;
  }
  return null;
}

/** A host a signed URL may point at: a Genesys Cloud region's domain, or AWS S3. */
export function isSignedUrlHost(host: string, regions: readonly Region[]): boolean {
  const h = host.toLowerCase();
  if (regions.some((r) => h === r.id || h.endsWith(`.${r.id}`))) return true;
  return /^(?:[a-z0-9][a-z0-9.-]*\.)?s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com$/.test(h);
}

/**
 * The path as the audit log shows it: the catalog template with each parameter as :id, or,
 * without one, every segment that is not a fixed catalog word as :id. So no phone number,
 * email, name or external id in a path reaches the log.
 */
export function auditPath(path: string, template: string | undefined, words: ReadonlySet<string>): string {
  if (template) return template.replace(/\{[^}]*\}/g, ":id");
  const segments = path.split("/").filter(Boolean);
  return `/${segments.map((s) => (words.has(s) ? s : ":id")).join("/")}`;
}

function fail(message: string, reason = "invalid"): never {
  throw new GenesysRequestError(message, reason);
}

function issues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((i) => `${i.path.length ? i.path.join(".") : "input"}: ${i.message}`)
    .join("; ");
}

function parseInput(input: unknown): ValidInput {
  const parsed = RequestInput.safeParse(input);
  if (!parsed.success) fail(`Invalid genesys.request input (${issues(parsed.error)}). Expected { method, path, query?, body?, form?, headers? }.`, "invalid_input");
  return parsed.data;
}

/** The headers code asked for, by their canonical names; any header outside REQUEST_HEADERS is refused. */
function requestHeaders(extra: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(extra ?? {})) {
    const canonical = REQUEST_HEADERS[name.toLowerCase()];
    if (!canonical) {
      fail(`header ${name.slice(0, 100)} is not passed; genesys.request takes only ${Object.values(REQUEST_HEADERS).join(", ")}`, "header_not_allowed");
    }
    if (!/^[\t\x20-\x7e]*$/.test(value)) fail(`header ${canonical} must be printable ASCII on one line`, "header_not_allowed");
    out[canonical] = value;
  }
  return out;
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
    fail(`body is larger than ${REQUEST_LIMITS.maxBodyBytes / 1024 / 1024} MB`, "too_large");
  }
  return text;
}

function fileBytes(text: string | undefined, base64: string | undefined, what: string): Uint8Array<ArrayBuffer> {
  let bytes: Uint8Array<ArrayBuffer>;
  if (base64 !== undefined) {
    const clean = base64.replace(/\s+/g, "");
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) fail(`${what} is not valid base64`);
    bytes = new Uint8Array(Buffer.from(clean, "base64"));
  } else {
    bytes = new TextEncoder().encode(text ?? "");
  }
  if (bytes.byteLength > REQUEST_LIMITS.maxUploadBytes) fail(`${what} is larger than ${REQUEST_LIMITS.maxUploadBytes / 1024 / 1024} MB`, "too_large");
  return bytes;
}

function encodeForm(form: ValidForm): FormData {
  const fields = Object.entries(form.fields ?? {});
  if (fields.length > REQUEST_LIMITS.maxFormFields) fail(`form has more than ${REQUEST_LIMITS.maxFormFields} fields`);
  const data = new FormData();
  for (const [name, value] of fields) data.append(name, value);
  const { file } = form;
  const bytes = fileBytes(file.text, file.base64, "the file");
  data.append(file.field ?? "file", new Blob([bytes], { type: file.contentType }), file.filename);
  return data;
}

function buildUrl(host: string, path: string, query: ValidInput["query"]): URL {
  const url = new URL(path, `https://${host}`);
  if (
    url.protocol !== "https:" ||
    url.host !== host ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== path ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    fail("path does not resolve to a Genesys Cloud API URL", "invalid_path");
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

async function readCapped(response: Response): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > REQUEST_LIMITS.maxResponseBytes) {
    await response.body?.cancel().catch(() => {});
    tooLarge();
  }
  if (!response.body) return new Uint8Array(0);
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
  return bytes;
}

function tooLarge(): never {
  fail(
    `Response is larger than ${REQUEST_LIMITS.maxResponseBytes / 1024 / 1024} MB; request less (smaller pageSize, fewer expands, or a narrower query).`,
    "too_large",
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

/** The `code` of a Genesys error body ({ message, code, status }), also when it came back as text. */
function errorCode(body: unknown): string | undefined {
  let value = body;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  const code = value && typeof value === "object" ? (value as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[\w.-]{1,100}$/.test(code) ? code : undefined;
}

/** What beforeState "summary" keeps of an object: its version and name, when it has them. */
function versionAndName(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!body || typeof body !== "object" || Array.isArray(body)) return out;
  const { version, name } = body as Record<string, unknown>;
  if (typeof version === "number" || typeof version === "string") out.version = version;
  if (typeof name === "string") out.name = name;
  return out;
}

/** Text when the bytes are UTF-8 without NUL characters, else base64. */
function textOrBase64(bytes: Uint8Array): { text: string } | { base64: string } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.includes("\0")) return { text };
  } catch {}
  return { base64: Buffer.from(bytes).toString("base64") };
}

/** Every https URL in a response body's strings, so fetchSigned takes only what Genesys handed out. */
function collectUrls(value: unknown, into: Set<string>, depth = 0): void {
  if (into.size >= REQUEST_LIMITS.maxSeenUrls || depth > 64) return;
  if (typeof value === "string") {
    if (!value.includes("https://")) return;
    if (value.startsWith("https://") && !/\s/.test(value)) into.add(value);
    for (const m of value.matchAll(/https:\/\/[^\s"'<>\\]+/g)) into.add(m[0]);
  } else if (Array.isArray(value)) {
    for (const v of value) collectUrls(v, into, depth + 1);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectUrls(v, into, depth + 1);
  }
}

function safeHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of SAFE_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

function describeFetchError(error: unknown, who = "Genesys Cloud"): string {
  if (error instanceof GenesysRequestError) return error.message;
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") return `${who} did not answer within ${REQUEST_LIMITS.timeoutMs / 1000} s`;
  if (name === "AbortError") return "request was cancelled";
  return `network error calling ${who}`;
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

const PASSED_SIGNED_HEADER = /^(x-amz-[a-z0-9-]+|content-md5)$/;

function signedHeaders(what: string, extra: Record<string, string> | undefined, contentType: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(extra ?? {})) {
    const lower = name.toLowerCase();
    if (!PASSED_SIGNED_HEADER.test(lower)) {
      fail(`${what}: header ${name.slice(0, 100)} is not passed; only x-amz-* and content-md5 are`, "header_not_allowed");
    }
    headers[lower] = value;
  }
  if (contentType) headers["content-type"] = contentType;
  return headers;
}

export function createGenesysRequester(opts: {
  session: AccessClaims;
  mode: "read" | "write";
  matchOperation: MatchOperation;
  fetchImpl?: typeof fetch;
  maxCalls?: number;
  maxConcurrent?: number;
  /** The most bytes of before-state one run gives back, over all entries. */
  maxBeforeStateBytes?: number;
  signal?: AbortSignal;
  /** Extra denylist prefixes (WRITE_DENY_EXTRA). The built-in list always applies. */
  denyExtra?: readonly string[];
  /** Fixed path words (the catalog's) the audit log keeps when a path has no template; every other segment is logged as :id. */
  pathWords?: ReadonlySet<string>;
  /** Who the run acts for. Without it no audit line is written. */
  audit?: { context: AuditContext; write?: (line: string) => void };
  /** Seals and opens transfer handles, bound to this person and home org. Without it genesys.handle and handles in transfer fail. */
  handles?: { keys: Uint8Array[]; userId: string; homeOrgId: string };
  /** The most bytes one transfer moves (TRANSFER_MAX_MB). */
  transferMaxBytes?: number;
  /** What execute_write reads before each PUT, PATCH and DELETE; full when not given. */
  beforeState?: BeforeStateMode;
}): GenesysRequester {
  const { session, mode, matchOperation } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxCalls = opts.maxCalls ?? REQUEST_LIMITS.maxCalls;
  const limit = createLimiter(opts.maxConcurrent ?? REQUEST_LIMITS.maxConcurrent);
  const words = opts.pathWords ?? new Set<string>();
  const calls: CallLogEntry[] = [];
  const beforeStates: BeforeState[] = [];
  const beforeMode = opts.beforeState ?? "full";
  const beforeBudget = opts.maxBeforeStateBytes ?? REQUEST_LIMITS.maxBeforeStateBytes;
  let beforeBytes = 0;
  const seenUrls = new Set<string>();
  const transferMax = opts.transferMaxBytes ?? REQUEST_LIMITS.transferMaxBytes;
  let started = 0;

  function region(): Region {
    const r = findRegion(session.region);
    if (!r) fail("the session's Genesys Cloud region is unknown");
    return r;
  }

  /** Counts a call that is about to go out; from here on a failure is not a refusal. */
  function start(line: Line) {
    if (started >= maxCalls) {
      fail(`This run already made ${maxCalls} API calls, the most one run may make. Return what you have, or do the rest in another run.`, "call_limit");
    }
    started++;
    line.sent = true;
  }

  function writeAudit(kind: AuditLine["kind"], line: Line, durationMs: number) {
    if (!opts.audit) return;
    const { context } = opts.audit;
    const out: AuditLine = {
      time: new Date().toISOString(),
      tool: context.tool,
      userId: context.userId,
      homeOrgId: context.homeOrgId,
      orgId: session.orgId,
      kind,
      method: line.method ?? null,
      ...(kind === "transfer"
        ? { fromHost: line.fromHost ?? null, toHost: line.toHost ?? null, sourceOrgId: line.sourceOrgId ?? null, bytes: line.bytes ?? null }
        : kind === "fetchSigned" || kind === "handle"
          ? { host: line.host ?? null }
          : { path: line.path ?? null }),
      status: line.status ?? null,
      durationMs,
      ...(line.beforeState ? { beforeState: true as const } : {}),
      ...(line.refused ? { refused: true as const, reason: line.reason } : {}),
    };
    (opts.audit.write ?? ((l: string) => console.log(l)))(JSON.stringify(out));
  }

  /** Runs one bridge call and writes its audit line: refused (never sent), failed, or answered. */
  async function audited<T>(kind: AuditLine["kind"], fn: (line: Line) => Promise<T>): Promise<T> {
    const t0 = performance.now();
    const line: Line = {};
    try {
      return await fn(line);
    } catch (error) {
      if (!line.sent) {
        line.refused = true;
        line.reason = error instanceof GenesysRequestError ? error.reason : "invalid";
      }
      throw error;
    } finally {
      writeAudit(kind, line, Math.round(performance.now() - t0));
    }
  }

  async function send(input: unknown, line: Line): Promise<GenesysResponse> {
    const { method, path, query, body, form, headers: asked } = parseInput(input);
    line.method = method;
    line.path = auditPath(path, undefined, words);
    const pathProblem = validatePath(path);
    if (pathProblem) fail(`Invalid path "${path.slice(0, 200)}": ${pathProblem}`, "invalid_path");
    const extraHeaders = requestHeaders(asked);

    const upload = path.startsWith(UPLOAD_PREFIX);
    let match: OperationMatch;
    if (upload) {
      if (mode === "read") fail("A /uploads/v2/ file upload is allowed only in execute_write.", "read_only");
      if (method !== "POST" || !form || body !== undefined) {
        fail("A /uploads/v2/ path takes a POST with form: { file: { filename, contentType, text | base64 }, fields? } and no body.");
      }
      match = { operationId: "upload", readOnly: false, template: "" };
    } else {
      if (form) fail("form is only for /uploads/v2/ paths; send JSON in body.");
      const found = matchOperation(method, path);
      if (!found) {
        fail(`${method} ${path} is not a documented Genesys Cloud API operation. Search the catalog for the right method and path.`, "not_documented");
      }
      match = found;
      line.path = auditPath(path, match.template, words);
      if (mode === "read" && !match.readOnly) {
        fail(
          `${method} ${match.template} (${match.operationId}) can change data; it is not allowed in execute. Use execute_write for operations that change data.`,
          "read_only",
        );
      }
    }
    if (method !== "GET") {
      const denied = deniedWrite(path, opts.denyExtra);
      if (denied) {
        fail(`${method} ${match.template || line.path} is refused: this server never sends writes under ${denied}, because they can change who may do what.`, "denylisted");
      }
    }

    const r = region();
    const url = buildUrl(upload ? `apps.${r.id}` : r.apiHost, path, query);
    const payload = form ? encodeForm(form) : encodeBody(method, body);

    start(line);
    const before = mode === "write" && !upload && BEFORE_STATE_METHODS.has(method) ? planBeforeState(method, path, match) : null;
    const entry: CallLogEntry = { method, path, operationId: match.operationId, status: null, attempts: 0, durationMs: 0 };
    calls.push(entry);
    let t0 = performance.now();
    try {
      return await limit(async () => {
        if (before) {
          await readBeforeState(before, path, r);
          t0 = performance.now();
        }
        const response = await exchange(url, method, payload, match.readOnly, entry, extraHeaders);
        line.status = response.status;
        collectUrls(response.body, seenUrls);
        return response;
      });
    } catch (error) {
      entry.error = redact(error instanceof GenesysRequestError ? error.message : "request failed", [session.gat]);
      throw error;
    } finally {
      entry.durationMs = Math.round(performance.now() - t0);
    }
  }

  /** One HTTP exchange with the API, retried on 429 (and 503 for a read). Sets entry's attempts and status. */
  async function exchange(
    url: URL,
    method: string,
    payload: string | FormData | undefined,
    readOnly: boolean,
    entry: CallLogEntry,
    extra: Record<string, string> = {},
  ): Promise<GenesysResponse> {
    for (;;) {
      entry.attempts++;
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...extra,
        Authorization: `Bearer ${session.gat}`,
      };
      if (typeof payload === "string") headers["Content-Type"] = "application/json";
      const timeout = AbortSignal.timeout(REQUEST_LIMITS.timeoutMs);
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
      let response: Response;
      try {
        response = await fetchImpl(url, { method, headers, body: payload, redirect: "error", signal, cache: "no-store" });
      } catch (error) {
        fail(describeFetchError(error));
      }
      const retryable = readOnly ? RETRYABLE_STATUS.has(response.status) : response.status === 429;
      if (retryable && entry.attempts <= REQUEST_LIMITS.maxRetries) {
        await response.body?.cancel().catch(() => {});
        await sleep(retryDelayMs(response.headers.get("retry-after")), opts.signal);
        continue;
      }
      let text: string;
      try {
        text = new TextDecoder().decode(await readCapped(response));
      } catch (error) {
        fail(describeFetchError(error));
      }
      entry.status = response.status;
      const body = parseBody(text, response.headers.get("content-type") ?? "");
      if (response.status >= 400) entry.code = errorCode(body);
      return { status: response.status, body, headers: safeHeaders(response.headers) };
    }
  }

  /**
   * Takes the write's place in the before-state list and decides whether a GET can read what it
   * replaces: a read-only GET with the same path template, and a call left under the run's limit.
   * The write itself is already counted, so skipping the read never blocks it.
   */
  function planBeforeState(method: string, path: string, write: OperationMatch): { state: BeforeState; get: OperationMatch; entry: CallLogEntry } | null {
    const state: BeforeState = { method, path, operationId: write.operationId, status: null, before: null };
    beforeStates.push(state);
    if (beforeMode === "off") {
      state.before = "not read: beforeState off";
      return null;
    }
    const get = matchOperation("GET", path);
    if (!get || get.template !== write.template) {
      state.before = "no before-state: no GET for this path";
      return null;
    }
    if (!get.readOnly) {
      state.before = `no before-state: the GET for this path (${get.operationId}) is not read-only`;
      return null;
    }
    if (started >= maxCalls) {
      state.before = `no before-state: skipped, this run reached its limit of ${maxCalls} calls`;
      return null;
    }
    started++;
    const entry: CallLogEntry = { method: "GET", path, operationId: get.operationId, status: null, attempts: 0, durationMs: 0, beforeState: true };
    calls.push(entry);
    return { state, get, entry };
  }

  /** The GET before a write: same path, no query, same token. It writes its own audit line; a failure is recorded, never thrown. */
  async function readBeforeState(plan: { state: BeforeState; get: OperationMatch; entry: CallLogEntry }, path: string, r: Region): Promise<void> {
    const { state, get, entry } = plan;
    const line: Line = { method: "GET", path: auditPath(path, get.template, words), sent: true, beforeState: true };
    const t0 = performance.now();
    try {
      const response = await exchange(buildUrl(r.apiHost, path, undefined), "GET", undefined, true, entry);
      state.status = line.status = response.status;
      const kept = beforeMode === "summary" ? versionAndName(response.body) : response.body;
      state.before = response.status >= 400 ? `no before-state: the GET answered ${response.status}` : keepBefore(kept);
    } catch (error) {
      const message = redact(error instanceof GenesysRequestError ? error.message : "request failed", [session.gat]);
      entry.error = message;
      state.before = `no before-state: ${message}`;
    } finally {
      entry.durationMs = Math.round(performance.now() - t0);
      writeAudit("request", line, entry.durationMs);
    }
  }

  /** The body, while the run's before-state stays under its byte budget; past it, only the size. */
  function keepBefore(body: unknown): unknown {
    const size = new TextEncoder().encode(JSON.stringify(body) ?? "null").byteLength;
    if (beforeBytes + size > beforeBudget) return `too large: ${size} bytes`;
    beforeBytes += size;
    return body;
  }

  /** A URL a Genesys response gave earlier in this run, on a Genesys host of the region or S3. note gets the host before any check. */
  function seenSignedUrl(what: string, field: string, raw: string, note: (host: string) => void): URL {
    const url = signedUrl(what, field, raw, region(), note);
    if (!seenUrls.has(raw)) {
      fail(`${what}: this ${field} did not appear in a Genesys Cloud API response earlier in this run. Pass the exact string the API returned.`, "url_not_seen");
    }
    return url;
  }

  function handleOwner() {
    if (!opts.handles) fail("Transfer handles are not available here.", "no_handles");
    return opts.handles;
  }

  async function makeHandle(input: unknown, line: Line): Promise<string> {
    const parsed = HandleInput.safeParse(input);
    if (!parsed.success) fail(`Invalid genesys.handle input (${issues(parsed.error)}). Expected handle(url).`, "invalid_input");
    line.method = "GET";
    const url = seenSignedUrl("handle", "url", parsed.data.url, (host) => (line.host = host));
    const owner = handleOwner();
    const now = Math.floor(Date.now() / 1000);
    const urlExpiry = signedUrlExpiry(url);
    const ttl = Math.min(REQUEST_LIMITS.handleTtlSeconds, urlExpiry === null ? Infinity : urlExpiry - now);
    if (ttl <= 0) fail("handle: this url has already expired; start the export again.", "expired");
    const payload: SealedHandle = { sub: owner.userId, home: owner.homeOrgId, src: session.orgId, reg: session.region, u: parsed.data.url };
    return HANDLE_PREFIX + (await seal(owner.keys, "transfer", payload, ttl));
  }

  async function openHandle(handle: string): Promise<{ url: URL; sourceOrgId: string; region: Region }> {
    const owner = handleOwner();
    const p = await unseal<SealedHandle>(owner.keys, "transfer", handle.slice(HANDLE_PREFIX.length));
    if (!p || [p.sub, p.home, p.src, p.reg, p.u].some((v) => typeof v !== "string")) {
      fail("transfer: the handle is invalid or has expired (a handle works for 15 minutes); make a new one with genesys.handle.", "handle_invalid");
    }
    if (p.sub !== owner.userId || p.home !== owner.homeOrgId) fail("transfer: this handle was made by another person or home org.", "handle_other_owner");
    const r = findRegion(p.reg);
    if (!r) fail("transfer: the handle names an unknown region.", "handle_invalid");
    return { url: signedUrl("transfer", "from", p.u, r, () => {}), sourceOrgId: p.src, region: r };
  }

  async function sendTransfer(input: unknown, line: Line): Promise<TransferResponse> {
    const parsed = TransferInput.safeParse(input);
    if (!parsed.success) {
      fail(`Invalid genesys.transfer input (${issues(parsed.error)}). Expected { from: url | handle, to: url, method?, headers?, contentType? }.`, "invalid_input");
    }
    const { from, to: rawTo, contentType, headers: extra } = parsed.data;
    const method = parsed.data.method ?? "PUT";
    line.method = method;
    line.sourceOrgId = session.orgId;
    if (mode === "read") fail("transfer writes a file; it is allowed only in execute_write.", "read_only");

    let source: URL;
    if (from.startsWith(HANDLE_PREFIX)) {
      const opened = await openHandle(from);
      source = opened.url;
      line.sourceOrgId = opened.sourceOrgId;
    } else {
      source = seenSignedUrl("transfer", "from", from, () => {});
    }
    line.fromHost = source.hostname.toLowerCase();
    const target = seenSignedUrl("transfer", "to", rawTo, (host) => (line.toHost = host));
    const headers = signedHeaders("transfer", extra, contentType);

    start(line);
    const entry: CallLogEntry = { method, path: `${line.fromHost} -> ${line.toHost}`, operationId: "transfer", status: null, attempts: 1, durationMs: 0 };
    calls.push(entry);
    const t0 = performance.now();
    const capMessage = `transfer: the file is larger than ${transferMax / 1024 / 1024} MB, the most one transfer moves (TRANSFER_MAX_MB).`;
    try {
      return await limit(async () => {
        const timeout = AbortSignal.timeout(REQUEST_LIMITS.transferTimeoutMs);
        const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
        let got: Response;
        try {
          got = await fetchImpl(source, { method: "GET", headers: {}, redirect: "error", signal, cache: "no-store", credentials: "omit" });
        } catch (error) {
          fail(describeFetchError(error, source.hostname));
        }
        if (!got.ok) {
          await got.body?.cancel().catch(() => {});
          fail(`transfer: the source answered ${got.status}; its URL may have expired.`, "source_failed");
        }
        const declared = Number(got.headers.get("content-length") ?? NaN);
        const length = Number.isSafeInteger(declared) && declared >= 0 ? declared : null;
        if (length !== null && length > transferMax) {
          await got.body?.cancel().catch(() => {});
          fail(capMessage, "too_large");
        }
        if (length !== null) headers["content-length"] = String(length);

        // Pulled one chunk at a time, only when the upload asks for more: nothing is read ahead or kept.
        const reader = got.body?.getReader();
        let bytes = 0;
        let overCap = false;
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              const next = reader ? await reader.read() : { done: true as const, value: undefined };
              if (next.done) return controller.close();
              bytes += next.value.byteLength;
              if (bytes > transferMax) {
                overCap = true;
                await reader?.cancel().catch(() => {});
                return controller.error(new GenesysRequestError(capMessage, "too_large"));
              }
              controller.enqueue(next.value);
            },
            cancel: (reason) => reader?.cancel(reason).catch(() => {}),
          },
          { highWaterMark: 0 },
        );

        let put: Response;
        try {
          put = await fetchImpl(target, {
            method,
            headers,
            body,
            duplex: "half",
            redirect: "error",
            signal,
            cache: "no-store",
            credentials: "omit",
          } as RequestInit);
        } catch (error) {
          await reader?.cancel().catch(() => {});
          if (overCap) fail(capMessage, "too_large");
          fail(describeFetchError(error, target.hostname));
        } finally {
          line.bytes = bytes;
        }
        await put.body?.cancel().catch(() => {});
        await reader?.cancel().catch(() => {});
        if (overCap) fail(capMessage, "too_large");
        entry.status = line.status = put.status;
        return { status: put.status, bytes };
      });
    } catch (error) {
      entry.error = error instanceof GenesysRequestError ? error.message : "request failed";
      throw error;
    } finally {
      entry.durationMs = Math.round(performance.now() - t0);
    }
  }

  async function sendSigned(input: unknown, line: Line): Promise<SignedResponse> {
    const parsed = SignedInput.safeParse(input);
    if (!parsed.success) {
      fail(`Invalid genesys.fetchSigned input (${issues(parsed.error)}). Expected (url, { method?, body?, bodyBase64?, contentType?, headers? }).`, "invalid_input");
    }
    const { url: raw, body, bodyBase64, contentType, headers: extra } = parsed.data;
    const method = parsed.data.method ?? "GET";
    line.method = method;
    const url = seenSignedUrl("fetchSigned", "url", raw, (host) => (line.host = host));
    if (mode === "read" && method !== "GET") fail(`fetchSigned: ${method} sends a file; it is allowed only in execute_write.`, "read_only");
    if (method === "GET" && (body !== undefined || bodyBase64 !== undefined)) fail("fetchSigned: a GET has no body");
    if (body !== undefined && bodyBase64 !== undefined) fail("fetchSigned: give body or bodyBase64, not both");

    const headers = signedHeaders("fetchSigned", extra, contentType);
    const payload = method === "GET" ? undefined : fileBytes(body, bodyBase64, "the body");

    start(line);
    const entry: CallLogEntry = { method, path: url.hostname, operationId: "fetchSigned", status: null, attempts: 1, durationMs: 0 };
    calls.push(entry);
    const t0 = performance.now();
    try {
      return await limit(async () => {
        const timeout = AbortSignal.timeout(REQUEST_LIMITS.timeoutMs);
        const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
        let response: Response;
        try {
          response = await fetchImpl(url, { method, headers, body: payload, redirect: "error", signal, cache: "no-store", credentials: "omit" });
        } catch (error) {
          fail(describeFetchError(error, url.hostname));
        }
        let bytes: Uint8Array;
        try {
          bytes = await readCapped(response);
        } catch (error) {
          fail(describeFetchError(error, url.hostname));
        }
        entry.status = line.status = response.status;
        return { status: response.status, contentType: response.headers.get("content-type") ?? "", ...textOrBase64(bytes) };
      });
    } catch (error) {
      entry.error = error instanceof GenesysRequestError ? error.message : "request failed";
      throw error;
    } finally {
      entry.durationMs = Math.round(performance.now() - t0);
    }
  }

  async function safely<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof GenesysRequestError ? error.message : "request failed";
      throw new GenesysRequestError(redact(message, [session.gat]));
    }
  }

  return {
    calls,
    beforeStates,
    request: (input: unknown) => safely(() => audited(isUpload(input) ? "upload" : "request", (line) => send(input, line))),
    fetchSigned: (input: unknown) => safely(() => audited("fetchSigned", (line) => sendSigned(input, line))),
    transfer: (input: unknown) => safely(() => audited("transfer", (line) => sendTransfer(input, line))),
    handle: (input: unknown) => safely(() => audited("handle", (line) => makeHandle(input, line))),
  };
}

/** A plain https URL on a Genesys host of the region or on S3. note gets the host before the host check. */
function signedUrl(what: string, field: string, raw: string, region: Region, note: (host: string) => void): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail(`${what}: ${field} is not a URL`, "invalid_url");
  }
  note(url.hostname.toLowerCase());
  if (url.protocol !== "https:" || url.username || url.password || url.port) fail(`${what}: the ${field} must be plain https, with no port or user`, "invalid_url");
  if (!isSignedUrlHost(url.hostname, [region])) {
    fail(`${what}: ${url.hostname} is neither a Genesys Cloud host of this region nor an AWS S3 host.`, "host_not_allowed");
  }
  return url;
}

function isUpload(input: unknown): boolean {
  const path = input && typeof input === "object" ? (input as { path?: unknown }).path : undefined;
  return typeof path === "string" && path.startsWith(UPLOAD_PREFIX);
}
