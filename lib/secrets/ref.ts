import { config, type Config } from "@/lib/config";
import { seal, unseal } from "@/lib/seal";

export const SECRET_NAME = /^[a-z0-9_-]{1,40}$/;
export const SECRET_MAX_BYTES = 8192;
export const SECRET_MIN_LENGTH = 8;
export const REF_PREFIX = "gcsecret.";
// unseal refuses tokens over 16384 characters; a value that seals longer than that could never be resolved.
const REF_MAX_LENGTH = 16384;

export type SecretScope = { sub: string; orgId: string };

export class SecretError extends Error {}

export function assertSecretName(name: unknown): asserts name is string {
  if (typeof name !== "string" || !SECRET_NAME.test(name)) {
    throw new SecretError("A secret name is 1 to 40 characters of a-z, 0-9, _ and -.");
  }
}

type SealedSecret = { sub: string; org: string; n: string; v: string };

/** Seals a value into a reference the agent can carry but not read: only this server, for this person and org, opens it. */
export async function sealSecretRef(scope: SecretScope, name: string, value: string, cfg: Config = config()): Promise<{ ref: string; expiresAt: string }> {
  assertSecretName(name);
  if (!scope.sub || !scope.orgId) throw new SecretError("No signed-in person to seal a secret for.");
  if (typeof value !== "string" || value.length === 0) throw new SecretError("The secret is empty.");
  if ([...value].length < SECRET_MIN_LENGTH) {
    throw new SecretError(`A secret is at least ${SECRET_MIN_LENGTH} characters: a shorter one could be guessed from where it is blanked out.`);
  }
  if (new TextEncoder().encode(value).length > SECRET_MAX_BYTES) throw new SecretError(`A secret is at most ${SECRET_MAX_BYTES} bytes.`);
  const payload: SealedSecret = { sub: scope.sub, org: scope.orgId, n: name, v: value };
  const token = await seal(cfg.sealKeys, "secret", payload, cfg.secretTtlSeconds);
  if (token.length > REF_MAX_LENGTH) throw new SecretError("The secret is too long to seal.");
  return { ref: REF_PREFIX + token, expiresAt: new Date(Date.now() + cfg.secretTtlSeconds * 1000).toISOString() };
}

export type OpenedRef =
  | { ok: true; name: string; value: string; expiresAt: string }
  | { ok: false; reason: "invalid_or_expired" | "other_person_or_org" };

export function isSecretRefShape(ref: unknown): ref is string {
  return typeof ref === "string" && ref.startsWith(REF_PREFIX) && ref.length <= REF_PREFIX.length + REF_MAX_LENGTH;
}

export async function openSecretRef(ref: unknown, scope: SecretScope, cfg: Config = config()): Promise<OpenedRef> {
  if (!isSecretRefShape(ref)) return { ok: false, reason: "invalid_or_expired" };
  const p = await unseal<SealedSecret>(cfg.sealKeys, "secret", ref.slice(REF_PREFIX.length));
  if (!p || typeof p.v !== "string" || typeof p.n !== "string" || typeof p.sub !== "string" || typeof p.org !== "string") {
    return { ok: false, reason: "invalid_or_expired" };
  }
  if (!scope.sub || p.sub !== scope.sub || p.org !== scope.orgId) return { ok: false, reason: "other_person_or_org" };
  return { ok: true, name: p.n, value: p.v, expiresAt: new Date(p.exp * 1000).toISOString() };
}
