// Which operations `execute` (no confirmation) may call. Imported by scripts/build-catalog.ts,
// which runs under plain Node, so this file uses only erasable TypeScript and no imports.

const QUERY_SEGMENTS = new Set(["query", "search", "suggest"]);
const AFTER_QUERY = new Set(["me", "realtime", "related", "jobs", "counts", "suggestions"]);
const ASYNC_QUERY_PARENTS = new Set(["aggregates", "details"]);

/** The path ends in a query or search: `.../query`, `.../search/suggestions`, `.../query/jobs`,
 * an analytics `.../aggregates/jobs` or `.../details/jobs`, or `/analytics/agents/status/counts`. */
function isQueryPath(path: string): boolean {
  const segs = path.split("/").filter(Boolean);
  const last = segs[segs.length - 1];
  const prev = segs[segs.length - 2];
  if (!last || !prev || last.startsWith("{")) return false;
  if (last === "jobs" && ASYNC_QUERY_PARENTS.has(prev)) return true;
  if (last === "counts" && prev === "status") return true;
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i] as string;
    if (QUERY_SEGMENTS.has(seg)) return true;
    if (!AFTER_QUERY.has(seg)) return false;
  }
  return false;
}

/**
 * GET and HEAD are reads. A POST is a read only when Genesys accepts a `:readonly` scope for it
 * AND its path is a query or search: the scope alone is not enough, since the spec grants
 * `:readonly` scopes to POSTs that send chat messages, barge into calls or start imports.
 * PUT, PATCH and DELETE never are.
 */
export function isReadOnlyOperation(method: string, path: string, scopes: readonly string[]): boolean {
  const m = method.toLowerCase();
  if (m === "get" || m === "head") return true;
  if (m !== "post") return false;
  return scopes.some((s) => s.endsWith(":readonly")) && isQueryPath(path);
}
