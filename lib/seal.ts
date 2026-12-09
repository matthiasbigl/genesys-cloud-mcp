import { EncryptJWT, jwtDecrypt, errors } from "jose";

export type Purpose = "client" | "state" | "code" | "access" | "refresh" | "secret" | "secret-ticket" | "grant" | "transfer";

const keyCache = new WeakMap<Uint8Array, Map<Purpose, Promise<Uint8Array>>>();

async function derive(master: Uint8Array, purpose: Purpose): Promise<Uint8Array> {
  let perKey = keyCache.get(master);
  if (!perKey) keyCache.set(master, (perKey = new Map()));
  let key = perKey.get(purpose);
  if (!key) {
    key = (async () => {
      const base = await crypto.subtle.importKey("raw", new Uint8Array(master), "HKDF", false, ["deriveBits"]);
      const bits = await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("genesys-cloud-mcp/seal/v1"), info: new TextEncoder().encode(purpose) },
        base,
        256,
      );
      return new Uint8Array(bits);
    })();
    perKey.set(purpose, key);
  }
  return key;
}

export async function seal(keys: Uint8Array[], purpose: Purpose, payload: Record<string, unknown>, ttlSeconds: number): Promise<string> {
  const [current] = keys;
  if (!current) throw new Error("no seal key");
  return new EncryptJWT({ ...payload, pur: purpose })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM", typ: `gcm+${purpose}` })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .encrypt(await derive(current, purpose));
}

export async function unseal<T extends Record<string, unknown>>(keys: Uint8Array[], purpose: Purpose, token: string): Promise<(T & { exp: number; iat: number }) | null> {
  if (typeof token !== "string" || token.length === 0 || token.length > 16384) return null;
  for (const master of keys) {
    try {
      const { payload, protectedHeader } = await jwtDecrypt(token, await derive(master, purpose), {
        keyManagementAlgorithms: ["dir"],
        contentEncryptionAlgorithms: ["A256GCM"],
      });
      if (protectedHeader.typ !== `gcm+${purpose}` || payload.pur !== purpose) return null;
      return payload as T & { exp: number; iat: number };
    } catch (e) {
      if (e instanceof errors.JWTExpired || e instanceof errors.JWTClaimValidationFailed) return null;
    }
  }
  return null;
}
