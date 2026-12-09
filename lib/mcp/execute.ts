import { matchOperation as catalogMatch } from "@/lib/catalog";
import { createGenesysRequester, type MatchOperation } from "@/lib/genesys/request";
import { runInSandbox } from "@/lib/sandbox";
import { redactSecrets, resolveSecretRefs } from "@/lib/secrets/resolve";
import type { AccessClaims } from "@/lib/session";

const SIDE_EFFECT_READS = new Set(["getJourneyDeploymentCustomerPing"]);

export const matchOperation: MatchOperation = (method, path) => {
  const match = catalogMatch(method, path);
  if (!match) return null;
  if (match.readOnly && (SIDE_EFFECT_READS.has(match.operationId) || /callback/i.test(match.operationId))) {
    return { ...match, readOnly: false };
  }
  return match;
};

export type ExecuteOutcome = {
  ok: boolean;
  value?: unknown;
  error?: string;
  logs: string[];
  calls: { method: string; path: string; status: number | null }[];
  durationMs: number;
};

export async function executeCode(session: AccessClaims, code: string, mode: "read" | "write"): Promise<ExecuteOutcome> {
  const abort = new AbortController();
  const requester = createGenesysRequester({ session, mode, matchOperation, signal: abort.signal });
  const usedSecrets: string[] = [];

  const request = async (input: unknown): Promise<unknown> => {
    const { resolved, used } = await resolveSecretRefs(input, session);
    usedSecrets.push(...used);
    try {
      const response = await requester.request(resolved);
      return used.length ? JSON.parse(redactSecrets(JSON.stringify(response), usedSecrets)) : response;
    } catch (e) {
      throw new Error(redactSecrets(e instanceof Error ? e.message : String(e), usedSecrets));
    }
  };

  const result = await runInSandbox({ code, request }).finally(() => abort.abort());
  const redact = (s: string) => (usedSecrets.length ? redactSecrets(s, usedSecrets) : s);
  return {
    ok: result.ok,
    value: result.value === undefined || !usedSecrets.length ? result.value : JSON.parse(redact(JSON.stringify(result.value))),
    error: result.error === undefined ? undefined : redact(result.error),
    logs: result.logs.map(redact),
    calls: requester.calls.map((c) => ({ method: c.method, path: c.path, status: c.status })),
    durationMs: result.durationMs,
  };
}
