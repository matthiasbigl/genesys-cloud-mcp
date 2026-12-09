const MAX_ENTRIES = 50_000;
const used = new Map<string, number>();

/**
 * Marks a one-time value as used; false when it was used before or the store is
 * full. This is per serverless instance only: a code replayed against another
 * instance within its 60 s lifetime is not caught, PKCE still binds it.
 */
export function consumeOnce(key: string, expiresAtSeconds: number): boolean {
  const now = Date.now();
  const seen = used.get(key);
  if (seen !== undefined && seen > now) return false;
  if (used.size >= MAX_ENTRIES) {
    for (const [k, exp] of used) if (exp <= now) used.delete(k);
    if (used.size >= MAX_ENTRIES) return false;
  }
  used.set(key, expiresAtSeconds * 1000 + 5000);
  return true;
}

export function clearReplayStore(): void {
  used.clear();
}
