// Builds catalog/{operations,schemas,meta}.json from the Swagger 2.0 spec Genesys publishes.
// Usage: node --experimental-strip-types scripts/build-catalog.ts [path-or-url]
// The spec is untrusted input: only paths and definitions are read, every string is
// stripped of control characters and capped, and names that do not look like
// identifiers or /api/v2 paths are dropped.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isReadOnlyOperation } from "../lib/catalog-rules.ts";

const DEFAULT_SOURCE = "https://api.mypurecloud.de/api/v2/docs/swagger";
const METHODS = ["get", "head", "post", "put", "patch", "delete"] as const;
const MAX_SUMMARY = 200;
const MAX_OP_DESCRIPTION = 300;
const MAX_PARAM_DESCRIPTION = 120;
const MAX_PROP_DESCRIPTION = 120;
const MAX_SCHEMA_DESCRIPTION = 300;
const MAX_ENUM = 40;
const MAX_ENUM_VALUE = 80;
const MAX_SCALAR = 120;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Obj = { [key: string]: Json };

const NAME_RE = /^[A-Za-z0-9_.\-]{1,200}$/;
const OP_ID_RE = /^[A-Za-z][A-Za-z0-9_]{0,199}$/;
const PATH_RE = /^\/api\/v2(\/(?!\.+(\/|$))([A-Za-z0-9_\-.]+|\{[A-Za-z][A-Za-z0-9_]*\}))+$/;
const SCOPE_RE = /^[A-Za-z0-9_\-:.]{1,100}$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function clean(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // Control characters (C0, DEL, C1) and bidi/zero-width format characters become spaces.
  const text = value
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1).trimEnd() + "…";
}

function scalar(value: unknown): Json | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return clean(value, MAX_SCALAR);
  return undefined;
}

function refName(ref: unknown): string | undefined {
  if (typeof ref !== "string" || !ref.startsWith("#/definitions/")) return undefined;
  const name = ref.slice("#/definitions/".length);
  return NAME_RE.test(name) ? name : undefined;
}

function enumOf(values: unknown): Json[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const out: Json[] = [];
  for (const v of values.slice(0, MAX_ENUM)) {
    const s = typeof v === "string" ? clean(v, MAX_ENUM_VALUE) : scalar(v);
    if (s !== undefined) out.push(s);
  }
  return out.length ? out : undefined;
}

// Sentences repeated on thousands of properties that the type or name already say.
const BOILERPLATE = [
  /Date ?time is represented as an ISO-8601 string\. For example: yyyy-MM-ddTHH:mm:ss(\[\.mmm\])?Z/gi,
  /^The globally unique identifier for the object\.$/,
  /^The URI for this object\.?$/,
];

function withoutBoilerplate(value: unknown): string {
  if (typeof value !== "string") return "";
  return BOILERPLATE.reduce((text, re) => text.replace(re, ""), value);
}

/** A schema reduced to what an agent needs; $ref stays a reference by name. */
function slimSchema(raw: unknown, descMax: number, depth = 0): Obj {
  if (!isObj(raw) || depth > 8) return {};
  const ref = refName(raw.$ref);
  if (ref) {
    const out: Obj = { $ref: ref };
    const d = clean(raw.description, descMax);
    if (d) out.description = d;
    if (raw.readOnly === true) out.readOnly = true;
    return out;
  }
  const out: Obj = {};
  if (typeof raw.type === "string") out.type = clean(raw.type, 20);
  if (typeof raw.format === "string") out.format = clean(raw.format, 40);
  const d = clean(withoutBoilerplate(raw.description), descMax);
  if (d) out.description = d;
  const e = enumOf(raw.enum);
  if (e) out.enum = e;
  if (raw.readOnly === true) out.readOnly = true;
  for (const k of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"] as const) {
    if (typeof raw[k] === "number" && Number.isFinite(raw[k])) out[k] = raw[k] as number;
  }
  if (raw.items !== undefined) out.items = slimSchema(raw.items, descMax, depth + 1);
  if (raw.additionalProperties !== undefined) {
    out.additionalProperties =
      typeof raw.additionalProperties === "boolean"
        ? raw.additionalProperties
        : slimSchema(raw.additionalProperties, descMax, depth + 1);
  }
  if (isObj(raw.properties)) {
    const props: Obj = {};
    for (const name of Object.keys(raw.properties).sort()) {
      if (!NAME_RE.test(name)) continue;
      props[name] = slimSchema(raw.properties[name], MAX_PROP_DESCRIPTION, depth + 1);
    }
    out.properties = props;
  }
  if (Array.isArray(raw.required)) {
    const req = raw.required.filter((r): r is string => typeof r === "string" && NAME_RE.test(r)).sort();
    if (req.length) out.required = req;
  }
  if (Array.isArray(raw.allOf)) out.allOf = raw.allOf.map((s) => slimSchema(s, descMax, depth + 1));
  return out;
}

function squash(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function slimParameter(raw: unknown): Obj | undefined {
  if (!isObj(raw)) return undefined;
  const name = typeof raw.name === "string" ? clean(raw.name, 100) : "";
  const where = raw.in;
  if (!name || !["path", "query", "header", "body", "formData"].includes(where as string)) return undefined;
  const out: Obj = { name, in: where as string };
  if (raw.required === true) out.required = true;
  const d = clean(raw.description, MAX_PARAM_DESCRIPTION);
  // "Queue ID" says nothing the name queueId does not.
  if (d && squash(d) !== squash(name)) out.description = d;
  if (where === "body") {
    out.schema = slimSchema(raw.schema, MAX_PARAM_DESCRIPTION);
    return out;
  }
  if (typeof raw.type === "string") out.type = clean(raw.type, 20);
  if (typeof raw.format === "string") out.format = clean(raw.format, 40);
  const e = enumOf(raw.enum);
  if (e) out.enum = e;
  if (raw.items !== undefined) out.items = slimSchema(raw.items, MAX_PARAM_DESCRIPTION);
  if (typeof raw.collectionFormat === "string") out.collectionFormat = clean(raw.collectionFormat, 10);
  const def = scalar(raw.default);
  if (def !== undefined) out.default = def;
  for (const k of ["minimum", "maximum"] as const) {
    if (typeof raw[k] === "number" && Number.isFinite(raw[k])) out[k] = raw[k] as number;
  }
  return out;
}

function scopesOf(security: unknown): string[] {
  const set = new Set<string>();
  if (Array.isArray(security)) {
    for (const entry of security) {
      if (!isObj(entry)) continue;
      for (const list of Object.values(entry)) {
        if (!Array.isArray(list)) continue;
        for (const s of list) if (typeof s === "string" && SCOPE_RE.test(s)) set.add(s);
      }
    }
  }
  return [...set].sort();
}

function permissionsOf(raw: unknown): Obj | undefined {
  if (!isObj(raw) || !Array.isArray(raw.permissions)) return undefined;
  const perms = raw.permissions
    .filter((p): p is string => typeof p === "string")
    .map((p) => clean(p, 120))
    .filter(Boolean)
    .slice(0, 30);
  if (!perms.length) return undefined;
  return raw.type === "ALL" ? { all: perms } : { any: perms };
}

/** The schema of the first 2xx response that has one; none when every 2xx is empty. */
function successResponse(responses: unknown): Obj | undefined {
  if (!isObj(responses)) return undefined;
  for (const code of Object.keys(responses).filter((c) => /^2\d\d$/.test(c)).sort()) {
    const r = responses[code];
    if (isObj(r) && r.schema !== undefined) return slimSchema(r.schema, MAX_PARAM_DESCRIPTION);
  }
  return undefined;
}

export function buildCatalog(spec: unknown): { operations: Obj[]; schemas: Obj; skipped: string[] } {
  if (!isObj(spec) || !isObj(spec.paths) || !isObj(spec.definitions)) throw new Error("not a Swagger 2.0 document with paths and definitions");
  const operations: Obj[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const path of Object.keys(spec.paths).sort()) {
    const item = spec.paths[path];
    if (!PATH_RE.test(path) || !isObj(item)) {
      skipped.push(`path ${clean(path, 200)}`);
      continue;
    }
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      const operationId = typeof op.operationId === "string" ? op.operationId : "";
      if (!OP_ID_RE.test(operationId) || seen.has(operationId)) {
        skipped.push(`${method.toUpperCase()} ${path} (operationId ${clean(operationId, 100) || "missing"})`);
        continue;
      }
      seen.add(operationId);
      const params = [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]
        .map(slimParameter)
        .filter((p): p is Obj => p !== undefined);
      const bodyParam = params.find((p) => p.in === "body");
      const scopes = scopesOf(op.security);
      const record: Obj = {
        operationId,
        method: method.toUpperCase(),
        path,
        summary: clean(op.summary, MAX_SUMMARY),
        tags: Array.isArray(op.tags) ? op.tags.map((t) => clean(t, 60)).filter(Boolean).slice(0, 5) : [],
        scopes,
        readOnly: isReadOnlyOperation(method, path, scopes),
      };
      const description = clean(op.description, MAX_OP_DESCRIPTION);
      if (description && description !== record.summary) record.description = description;
      if (op.deprecated === true) record.deprecated = true;
      // Grouped by location ({ path: [...], query: [...] }) rather than repeating `in` on each.
      const parameters: Obj = {};
      for (const p of params) {
        if (p.in === "body") continue;
        const { in: where, ...rest } = p;
        const list = (parameters[where as string] ??= []) as Json[];
        list.push(rest);
      }
      if (Object.keys(parameters).length) record.parameters = parameters;
      if (bodyParam) {
        record.body = bodyParam.schema ?? {};
        if (bodyParam.required === true) record.bodyRequired = true;
      }
      const response = successResponse(op.responses);
      if (response) record.response = response;
      const permissions = permissionsOf(op["x-inin-requires-permissions"]);
      if (permissions) record.permissions = permissions;
      operations.push(record);
    }
  }
  operations.sort((a, b) => (a.operationId as string).localeCompare(b.operationId as string, "en"));

  const schemas: Obj = {};
  for (const name of Object.keys(spec.definitions).sort()) {
    if (!NAME_RE.test(name)) {
      skipped.push(`definition ${clean(name, 200)}`);
      continue;
    }
    schemas[name] = slimSchema(spec.definitions[name], MAX_SCHEMA_DESCRIPTION);
  }
  return { operations, schemas, skipped };
}

/** One entry per line: compact, yet a weekly diff shows exactly which operations changed. */
function linesArray(items: Json[]): string {
  return "[\n" + items.map((i) => JSON.stringify(i)).join(",\n") + "\n]\n";
}

function linesObject(obj: Obj): string {
  const keys = Object.keys(obj);
  return "{\n" + keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(obj[k])}`).join(",\n") + "\n}\n";
}

async function readSpec(source: string): Promise<{ text: string; source: string }> {
  if (/^https:\/\//.test(source)) {
    const res = await fetch(source, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`fetch ${source}: HTTP ${res.status}`);
    return { text: await res.text(), source };
  }
  return { text: readFileSync(source, "utf8"), source: "file" };
}

async function main(): Promise<void> {
  const arg = process.argv[2] ?? DEFAULT_SOURCE;
  const { text, source } = await readSpec(arg);
  const spec: unknown = JSON.parse(text);
  const { operations, schemas, skipped } = buildCatalog(spec);
  const outDir = join(dirname(fileURLToPath(import.meta.url)), "..", "catalog");
  mkdirSync(outDir, { recursive: true });
  const opsText = linesArray(operations);
  const schemasText = linesObject(schemas);
  writeFileSync(join(outDir, "operations.json"), opsText);
  writeFileSync(join(outDir, "schemas.json"), schemasText);
  const info = isObj(spec) && isObj(spec.info) ? spec.info : {};
  const meta = {
    source: source === "file" ? DEFAULT_SOURCE + " (local copy)" : source,
    specVersion: clean(info.version, 40),
    counts: {
      operations: operations.length,
      readOnly: operations.filter((o) => o.readOnly === true).length,
      deprecated: operations.filter((o) => o.deprecated === true).length,
      schemas: Object.keys(schemas).length,
      skipped: skipped.length,
    },
    skipped: skipped.slice(0, 50),
  };
  writeFileSync(join(outDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  console.log(
    `operations.json ${(Buffer.byteLength(opsText) / 1e6).toFixed(2)} MB, schemas.json ${(Buffer.byteLength(schemasText) / 1e6).toFixed(2)} MB`,
    meta.counts,
  );
  for (const s of skipped) console.warn("skipped:", s);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
