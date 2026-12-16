import { matchOperation as catalogMatch, pathWords } from "@/lib/catalog";
import { config } from "@/lib/config";
import { type AuditContext, type BeforeState, type BeforeStateMode, createGenesysRequester, type MatchOperation } from "@/lib/genesys/request";
import { runInSandbox } from "@/lib/sandbox";
import { redactSecrets, resolveSecretRefs } from "@/lib/secrets/resolve";
import type { AccessClaims } from "@/lib/session";
import { runNotes } from "./notes";

const SIDE_EFFECT_READS = new Set(["getJourneyDeploymentCustomerPing"]);

export const matchOperation: MatchOperation = (method, path) => {
  const match = catalogMatch(method, path);
  if (!match) return null;
  if (match.readOnly && (SIDE_EFFECT_READS.has(match.operationId) || /callback/i.test(match.operationId))) {
    return { ...match, readOnly: false };
  }
  return match;
};

/**
 * Redacts secrets inside the string leaves of a value (and keys, and numbers or booleans
 * equal to a secret), never in its serialized text: replacing in JSON text breaks the JSON.
 */
export function redactValue(value: unknown, secrets: string[], depth = 0): unknown {
  if (depth > 64) return "[redacted]";
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return secrets.includes(String(value)) ? "[secret]" : value;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, secrets, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[redactSecrets(k, secrets)] = redactValue(v, secrets, depth + 1);
    return out;
  }
  return value;
}

export type ExecuteOutcome = {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs: string[];
  calls: { method: string; path: string; status: number | null; beforeState?: true }[];
  /** execute_write: what each PUT, PATCH and DELETE replaced, in call order. Never part of value, never seen by the code. */
  beforeState: BeforeState[] | BeforeStateSummary[];
  beforeStateMode: BeforeStateMode;
  /** What the answers mean beyond their status, such as a sign-in Genesys rejected. */
  notes: string[];
  durationMs: number;
};

/** beforeState "summary": a write and the version and name of what it replaced, or why there is none. */
export type BeforeStateSummary = { method: string; path: string; status: number | null; version?: unknown; name?: unknown; before?: string };

function summarize(states: readonly BeforeState[]): BeforeStateSummary[] {
  return states.map(({ method, path, status, before }) =>
    typeof before === "string" ? { method, path, status, before } : { method, path, status, ...(before as { version?: unknown; name?: unknown }) },
  );
}

/**
 * audit names the tool and the person; without it the run writes no audit lines. beforeState sets
 * what execute_write reads before each PUT, PATCH and DELETE.
 */
export async function executeCode(
  session: AccessClaims,
  code: string,
  mode: "read" | "write",
  audit?: AuditContext,
  opts: { beforeState?: BeforeStateMode } = {},
): Promise<ExecuteOutcome> {
  const beforeStateMode = opts.beforeState ?? "full";
  const abort = new AbortController();
  const requester = createGenesysRequester({
    session,
    mode,
    matchOperation,
    signal: abort.signal,
    denyExtra: config().writeDenyExtra,
    pathWords: pathWords(),
    audit: audit && { context: audit },
    handles: audit && { keys: config().sealKeys, userId: audit.userId, homeOrgId: audit.homeOrgId },
    transferMaxBytes: config().transferMaxBytes,
    beforeState: beforeStateMode,
  });
  const usedSecrets: string[] = [];

  // Every response after the first secret is redacted, so code cannot write a secret
  // into a readable field and read it back later in the same run.
  const request = async (input: unknown): Promise<unknown> => {
    const { resolved, used } = await resolveSecretRefs(input, session);
    usedSecrets.push(...used);
    try {
      const response = await requester.request(resolved);
      return usedSecrets.length ? redactValue(response, usedSecrets) : response;
    } catch (e) {
      throw new Error(redactSecrets(e instanceof Error ? e.message : String(e), usedSecrets));
    }
  };

  const guarded =
    (call: (input: unknown) => Promise<unknown>) =>
    async (input: unknown): Promise<unknown> => {
      try {
        const response = await call(input);
        return usedSecrets.length ? redactValue(response, usedSecrets) : response;
      } catch (e) {
        throw new Error(redactSecrets(e instanceof Error ? e.message : String(e), usedSecrets));
      }
    };

  const result = await runInSandbox({
    code,
    request,
    fetchSigned: guarded(requester.fetchSigned),
    transfer: guarded(requester.transfer),
    handle: guarded(requester.handle),
  }).finally(() => abort.abort());
  const redact = (s: string) => (usedSecrets.length ? redactSecrets(s, usedSecrets) : s);
  const states = usedSecrets.length ? (redactValue(requester.beforeStates, usedSecrets) as BeforeState[]) : [...requester.beforeStates];
  return {
    ok: result.ok,
    value: usedSecrets.length ? redactValue(result.value, usedSecrets) : result.value,
    error: result.error === undefined ? undefined : redact(result.error),
    logs: result.logs.map(redact),
    calls: requester.calls.map((c) => ({ method: c.method, path: c.path, status: c.status, ...(c.beforeState ? { beforeState: true as const } : {}) })),
    beforeState: beforeStateMode === "summary" ? summarize(states) : states,
    beforeStateMode,
    notes: runNotes(requester.calls, { name: session.orgName, customer: audit !== undefined && audit.homeOrgId !== session.orgId }),
    durationMs: result.durationMs,
  };
}
