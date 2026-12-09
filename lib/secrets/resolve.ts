import { config, type Config } from "@/lib/config";
import type { AccessClaims } from "@/lib/session";
import { openSecretRef, SecretError } from "./ref";

const MAX_DEPTH = 32;
const MAX_NODES = 10000;
const MAX_REFS = 50;

function isMarker(v: object): v is { $secret: unknown } {
  return Object.prototype.hasOwnProperty.call(v, "$secret");
}

/**
 * Replaces each `{ "$secret": "<secretRef>" }` in a request body or query with the value the ref seals.
 * `used` holds the substituted values, for redactSecrets; `names` their names. Call it only right before the fetch.
 */
export async function resolveSecretRefs(
  value: unknown,
  session: AccessClaims,
  cfg: Config = config(),
): Promise<{ resolved: unknown; used: string[]; names: string[] }> {
  const refs = new Set<string>();
  let nodes = 0;
  const collect = (v: unknown, depth: number): void => {
    if (++nodes > MAX_NODES) throw new SecretError(`The request is too large to scan for secrets (over ${MAX_NODES} values).`);
    if (depth > MAX_DEPTH) throw new SecretError(`The request nests deeper than ${MAX_DEPTH} levels.`);
    if (v === null || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => collect(x, depth + 1));
    if (isMarker(v)) {
      if (Object.keys(v).length !== 1 || typeof v.$secret !== "string") {
        throw new SecretError('A secret marker is exactly { "$secret": "<secretRef>" }, with the reference the person pasted.');
      }
      refs.add(v.$secret);
      return;
    }
    for (const x of Object.values(v)) collect(x, depth + 1);
  };
  collect(value, 0);
  if (refs.size === 0) return { resolved: value, used: [], names: [] };
  if (refs.size > MAX_REFS) throw new SecretError(`At most ${MAX_REFS} secrets per request.`);

  const opened = new Map<string, { name: string; value: string }>();
  for (const ref of refs) {
    const r = await openSecretRef(ref, session, cfg);
    if (!r.ok) {
      throw new SecretError(
        r.reason === "other_person_or_org"
          ? "A secret reference belongs to another person or Genesys Cloud org and cannot be used here. Call request_secret to ask this person for the secret."
          : "A secret reference is invalid or expired. Call request_secret to ask the person for the secret again, then use the new reference.",
      );
    }
    opened.set(ref, { name: r.name, value: r.value });
  }

  const replace = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(replace);
    if (isMarker(v)) return opened.get(v.$secret as string)!.value;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replace(x)]));
  };
  const values = [...opened.values()];
  return {
    resolved: replace(value),
    used: [...new Set(values.map((o) => o.value))],
    names: [...new Set(values.map((o) => o.name))],
  };
}

function base64(s: string): string {
  return Buffer.from(s, "utf8").toString("base64");
}

function asciiJsonEscape(s: string): string {
  return JSON.stringify(s)
    .slice(1, -1)
    .replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** The forms a value can take in a response or error: raw, JSON-escaped (also \u- and \/-escaped), URL-encoded, base64. */
function variants(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const ascii = asciiJsonEscape(value);
  const asciiUpper = ascii.replace(/\\u([0-9a-f]{4})/g, (_, h: string) => `\\u${h.toUpperCase()}`);
  const escaped = [json, ascii, asciiUpper].flatMap((f) => [f, f.replaceAll("/", "\\/")]);
  const forms = [
    value,
    ...escaped,
    JSON.stringify(json).slice(1, -1),
    encodeURIComponent(value),
    encodeURIComponent(value).replaceAll("%20", "+"),
    base64(value),
    base64(value).replace(/=+$/, ""),
    base64(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
  ];
  return forms;
}

export function redactSecrets(text: string, values: string[]): string {
  if (typeof text !== "string" || values.length === 0) return text;
  const forms = [...new Set(values.filter((v) => typeof v === "string" && v.length > 0).flatMap(variants))]
    .filter((f) => f.length > 0)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const f of forms) out = out.split(f).join("[secret]");
  return out;
}
