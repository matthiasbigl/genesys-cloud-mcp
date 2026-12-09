import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UPLOAD_OPERATIONS } from "./catalog-uploads";

export type Schema = { [key: string]: unknown };

export type Parameter = {
  name: string;
  in: "path" | "query" | "header" | "formData";
  required?: boolean;
  description?: string;
  type?: string;
  format?: string;
  enum?: unknown[];
  items?: Schema;
  collectionFormat?: string;
  default?: unknown;
  minimum?: number;
  maximum?: number;
};

type OperationRecord = {
  operationId: string;
  method: string;
  path: string;
  summary: string;
  description?: string;
  tags: string[];
  scopes: string[];
  readOnly: boolean;
  deprecated?: boolean;
  parameters?: Partial<Record<Parameter["in"], Omit<Parameter, "in">[]>>;
  body?: Schema;
  bodyRequired?: boolean;
  response?: Schema;
  permissions?: { any?: string[]; all?: string[] };
};

export type OperationSummary = {
  operationId: string;
  method: string;
  path: string;
  summary: string;
  readOnly: boolean;
  deprecated: boolean;
};

export type OperationDescription = OperationSummary & {
  description?: string;
  tags: string[];
  scopes: string[];
  permissions?: { any?: string[]; all?: string[] };
  parameters: Parameter[];
  body?: { required: boolean; schema: Schema };
  response?: Schema;
};

export type SearchOptions = { limit?: number; tag?: string; method?: string; readOnly?: boolean };

export type OperationMatch = { operationId: string; readOnly: boolean; template: string };

type Template = { segments: (string | null)[]; op: OperationRecord };

type Indexed = {
  op: OperationRecord;
  id: Set<string>;
  path: Set<string>;
  summary: Set<string>;
  tags: Set<string>;
  description: Set<string>;
  area: string | undefined;
  lastLiteral: string | undefined;
  collection: boolean;
};

type Catalog = {
  ops: OperationRecord[];
  byId: Map<string, OperationRecord>;
  byIdLower: Map<string, OperationRecord>;
  byTemplate: Map<string, OperationRecord[]>;
  templates: Map<string, Template[]>;
  index: Indexed[];
  schemas: Map<string, Schema>;
};

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const MAX_DEPTH = 5;

let catalog: Catalog | undefined;

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(join(process.cwd(), "catalog", name), "utf8"));
}

function load(): Catalog {
  if (catalog) return catalog;
  const ops = [...(readJson("operations.json") as OperationRecord[]), ...UPLOAD_OPERATIONS];
  const byId = new Map<string, OperationRecord>();
  const byIdLower = new Map<string, OperationRecord>();
  const byTemplate = new Map<string, OperationRecord[]>();
  const templates = new Map<string, Template[]>();
  for (const op of ops) {
    byId.set(op.operationId, op);
    byIdLower.set(op.operationId.toLowerCase(), op);
    const same = byTemplate.get(op.path) ?? [];
    same.push(op);
    byTemplate.set(op.path, same);
    const segments = op.path.split("/").slice(1).map((s) => (s.startsWith("{") ? null : s));
    const key = `${op.method} ${segments.length}`;
    const list = templates.get(key) ?? [];
    list.push({ segments, op });
    templates.set(key, list);
  }
  const schemas = new Map(Object.entries(readJson("schemas.json") as Record<string, Schema>));
  catalog = { ops, byId, byIdLower, byTemplate, templates, index: ops.map(indexOperation), schemas };
  return catalog;
}

// ---------------------------------------------------------------- search

const STOP_WORDS = new Set(["a", "an", "the", "of", "for", "in", "on", "to", "by", "with", "and", "or", "all", "api", "v2", "is", "do", "how", "i"]);

/** Plural and simple suffix stemming, so "queues", "queue" and "queued" meet. */
export function stem(word: string): string {
  let w = word.toLowerCase();
  if (w.length > 4 && w.endsWith("ies")) w = w.slice(0, -3) + "y";
  else if (w.length > 4 && /(ches|shes|sses|xes|zes)$/.test(w)) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) w = w.slice(0, -1);
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  return w;
}

function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP_WORDS.has(w));
}

function stems(text: string): Set<string> {
  return new Set(words(text).map(stem));
}

function indexOperation(op: OperationRecord): Indexed {
  const literals = op.path.split("/").filter((s) => s && !s.startsWith("{"));
  const idWords = words(op.operationId).slice(1); // the leading verb is the method
  return {
    op,
    id: new Set(idWords.map(stem)),
    path: new Set(literals.flatMap((s) => words(s)).map(stem)),
    summary: stems(op.summary),
    tags: stems(op.tags.join(" ")),
    description: stems(op.description ?? ""),
    area: literals[2] === undefined ? undefined : stem(literals[2]),
    lastLiteral: literals.length ? stem(literals[literals.length - 1] as string) : undefined,
    collection: !op.path.endsWith("}"),
  };
}

const VERB_METHODS: Record<string, string[]> = {
  list: ["GET"],
  get: ["GET"],
  fetch: ["GET"],
  read: ["GET"],
  show: ["GET"],
  create: ["POST"],
  add: ["POST", "PUT"],
  new: ["POST"],
  update: ["PUT", "PATCH"],
  edit: ["PUT", "PATCH"],
  change: ["PUT", "PATCH"],
  set: ["PUT", "PATCH"],
  delete: ["DELETE"],
  remove: ["DELETE"],
};

function tokenScore(entry: Indexed, token: string): number {
  if (entry.path.has(token) || entry.id.has(token)) return 3;
  if (entry.tags.has(token)) return 2;
  if (entry.summary.has(token)) return 2;
  if (entry.description.has(token)) return 0.75;
  if (token.length >= 4) {
    // Genesys joins words in path segments: "skillgroups", "externalcontacts".
    for (const set of [entry.path, entry.id]) {
      for (const t of set) if (t.length > token.length && (t.startsWith(token) || t.endsWith(token))) return 1.5;
    }
  }
  return 0;
}

function summarize(op: OperationRecord): OperationSummary {
  return {
    operationId: op.operationId,
    method: op.method,
    path: op.path,
    summary: op.summary,
    readOnly: op.readOnly === true,
    deprecated: op.deprecated === true,
  };
}

function exactMatches(c: Catalog, query: string): OperationRecord[] {
  const q = query.trim();
  if (q.startsWith("/")) {
    const path = (q.split(/[?#]/)[0] ?? "").replace(/\/+$/, "");
    const direct = c.byTemplate.get(path);
    if (direct) return direct;
    const found: OperationRecord[] = [];
    for (const method of METHODS) {
      const m = matchOperation(method, path);
      if (m) found.push(c.byId.get(m.operationId) as OperationRecord);
    }
    if (found.length) return found;
    return c.ops.filter((op) => op.path.startsWith(path + "/")).sort((a, b) => a.path.length - b.path.length);
  }
  if (/^[A-Za-z][A-Za-z0-9_]*$/.test(q)) {
    const op = c.byIdLower.get(q.toLowerCase());
    if (op) return [op];
  }
  return [];
}

/** Rank operations by plain words over operationId, summary, tags and path segments. */
export function searchOperations(query: string, opts: SearchOptions = {}): OperationSummary[] {
  const c = load();
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 15)));
  const method = opts.method?.toUpperCase();
  const tag = opts.tag?.toLowerCase();
  const keep = (op: OperationRecord) =>
    (!method || op.method === method) &&
    (!tag || op.tags.some((t) => t.toLowerCase() === tag)) &&
    (opts.readOnly === undefined || (op.readOnly === true) === opts.readOnly);

  const text = typeof query === "string" ? query.slice(0, 500) : "";
  const exact = exactMatches(c, text).filter(keep);
  if (exact.length && text.trim().startsWith("/")) return exact.slice(0, limit).map(summarize);

  const raw = words(text);
  const intended = new Set(raw.flatMap((w) => VERB_METHODS[w] ?? []));
  const listIntent = raw.includes("list");
  const tokens = [...new Set(raw.filter((w) => !(w in VERB_METHODS)).map(stem))];
  const content = tokens;
  // "skill groups" also tries "skillgroup", the way Genesys spells it in paths.
  const joined = raw.slice(1).map((w, i) => stem((raw[i] as string) + w));

  const scored: { op: OperationRecord; score: number }[] = [];
  if (tokens.length || intended.size) {
    for (const entry of c.index) {
      if (!keep(entry.op)) continue;
      let score = 0;
      let matched = 0;
      for (const t of content) {
        const s = tokenScore(entry, t);
        if (s > 0) matched++;
        score += s;
      }
      if (content.length && matched === 0) continue;
      if (content.length) score *= (matched / content.length) ** 2;
      for (const j of joined) if (entry.path.has(j) || entry.id.has(j)) score += 3;
      if (listIntent && entry.summary.has("list")) score += 1;
      if (intended.has(entry.op.method)) score += 1.5;
      if (listIntent && entry.op.method === "GET" && entry.collection) score += 1;
      if (entry.lastLiteral && tokens.includes(entry.lastLiteral)) score += 1;
      if (entry.area && tokens.includes(entry.area)) score += 1;
      score -= entry.op.path.split("/").length * 0.05;
      if (entry.op.deprecated) score *= 0.4;
      if (score > 0) scored.push({ op: entry.op, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.op.path.length - b.op.path.length || a.op.operationId.localeCompare(b.op.operationId));
  const out: OperationRecord[] = [...exact];
  for (const { op } of scored) {
    if (out.length >= limit) break;
    if (!out.includes(op)) out.push(op);
  }
  return out.slice(0, limit).map(summarize);
}

// ---------------------------------------------------------------- describe

function resolve(c: Catalog, node: unknown, depth: number): unknown {
  if (Array.isArray(node)) return node.map((n) => resolve(c, n, depth));
  if (typeof node !== "object" || node === null) return node;
  const obj = node as Schema;
  if (typeof obj.$ref === "string") {
    const target = c.schemas.get(obj.$ref);
    if (depth <= 0 || !target) return obj;
    const expanded = resolve(c, target, depth - 1) as Schema;
    const out: Schema = { title: obj.$ref, ...expanded };
    if (typeof obj.description === "string") out.description = obj.description;
    if (obj.readOnly === true) out.readOnly = true;
    return out;
  }
  const out: Schema = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "properties" && typeof value === "object" && value !== null) {
      const props: Schema = {};
      for (const [name, prop] of Object.entries(value)) props[name] = resolve(c, prop, depth);
      out.properties = props;
    } else if (key === "items" || key === "additionalProperties" || key === "allOf") {
      out[key] = resolve(c, value, depth);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function clampDepth(depth: number): number {
  return Number.isFinite(depth) ? Math.max(0, Math.min(MAX_DEPTH, Math.floor(depth))) : 2;
}

/** One operation in full; schemas expanded `depth` refs deep, deeper ones left as { $ref }. */
export function describeOperation(operationId: string, depth = 2): OperationDescription | null {
  const c = load();
  const op = typeof operationId === "string" ? c.byId.get(operationId) : undefined;
  if (!op) return null;
  const d = clampDepth(depth);
  const parameters: Parameter[] = [];
  for (const where of ["path", "query", "header", "formData"] as const) {
    for (const p of op.parameters?.[where] ?? []) parameters.push({ ...p, in: where });
  }
  const out: OperationDescription = { ...summarize(op), tags: op.tags, scopes: op.scopes, parameters };
  if (op.description) out.description = op.description;
  if (op.permissions) out.permissions = op.permissions;
  if (op.body) out.body = { required: op.bodyRequired === true, schema: resolve(c, op.body, d) as Schema };
  if (op.response) out.response = resolve(c, op.response, d) as Schema;
  return out;
}

/** A definition by name, expanded `depth` refs deep (the definition itself is the first). */
export function describeSchema(name: string, depth = 1): Schema | null {
  const c = load();
  if (typeof name !== "string" || !c.schemas.has(name)) return null;
  return resolve(c, { $ref: name }, Math.max(1, clampDepth(depth))) as Schema;
}

// ---------------------------------------------------------------- match

const SEGMENT = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@]|%[0-9A-Fa-f]{2})+$/;
const DANGEROUS_ESCAPE = /%(?:2e|2f|5c|25|00)/i;

function pathSegments(path: string): string[] | null {
  if (typeof path !== "string" || path.length > 2048 || !path.startsWith("/api/v2/")) return null;
  if (path.includes("..") || path.includes("//") || path.includes("\\") || DANGEROUS_ESCAPE.test(path)) return null;
  const segments = path.split("/").slice(1);
  for (const s of segments) if (!SEGMENT.test(s) || s === ".") return null;
  return segments;
}

/**
 * The documented operation a concrete request path belongs to, or null. A `{param}` segment
 * matches exactly one non-empty segment; where several templates match, the one with a literal
 * at the first place they differ wins (/users/me over /users/{userId}).
 */
export function matchOperation(method: string, path: string): OperationMatch | null {
  if (typeof method !== "string") return null;
  const m = method.toUpperCase();
  if (!METHODS.has(m)) return null;
  const segments = pathSegments(path);
  if (!segments) return null;
  const candidates = load().templates.get(`${m} ${segments.length}`) ?? [];
  let best: Template | undefined;
  for (const t of candidates) {
    if (!t.segments.every((s, i) => s === null || s === segments[i])) continue;
    if (!best || moreSpecific(t, best)) best = t;
  }
  return best ? { operationId: best.op.operationId, readOnly: best.op.readOnly === true, template: best.op.path } : null;
}

function moreSpecific(a: Template, b: Template): boolean {
  for (let i = 0; i < a.segments.length; i++) {
    const al = a.segments[i] !== null;
    const bl = b.segments[i] !== null;
    if (al !== bl) return al;
  }
  return false;
}

let pathWordSet: Set<string> | undefined;

/** Every fixed path segment of the catalog ("api", "users", "search"), never a parameter. */
export function pathWords(): ReadonlySet<string> {
  if (pathWordSet) return pathWordSet;
  pathWordSet = new Set(["uploads", "scripter", "contactlist"]);
  for (const op of load().ops) for (const s of op.path.split("/")) if (s && !s.startsWith("{")) pathWordSet.add(s);
  return pathWordSet;
}
