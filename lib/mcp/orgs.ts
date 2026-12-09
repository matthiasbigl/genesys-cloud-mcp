import type { AccessClaims } from "@/lib/session";

export type OrgChoice = { id: string; name: string; home: boolean };

/** The orgs this connection can act in: the home org first, then the orgs that trust it. */
export function orgChoices(s: AccessClaims): OrgChoice[] {
  return [{ id: s.orgId, name: s.orgName, home: true }, ...(s.orgs ?? []).map((o) => ({ id: o.id, name: o.name, home: false }))];
}

const norm = (v: string) => v.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * The session as it acts in one org, picked by id or name: an exact id, then a name equal
 * after ignoring case, spaces and punctuation, then a name containing it if only one does.
 * No org: the home org.
 */
export function actIn(s: AccessClaims, org: string | undefined): { ok: true; session: AccessClaims } | { ok: false; error: string } {
  const home: AccessClaims = { ...s, orgs: undefined };
  const wanted = org?.trim();
  if (!wanted) return { ok: true, session: home };
  const all = [{ id: s.orgId, name: s.orgName, gat: s.gat }, ...(s.orgs ?? [])];
  const key = norm(wanted);
  const byId = all.filter((o) => o.id === wanted);
  const byName = key ? all.filter((o) => norm(o.name) === key) : [];
  const partial = key ? all.filter((o) => norm(o.name).includes(key)) : [];
  const hits = byId.length ? byId : byName.length ? byName : partial;
  const list = all.map((o) => `${o.name} (${o.id})`).join("; ");
  if (hits.length === 1) {
    const o = hits[0]!;
    return { ok: true, session: { ...home, orgId: o.id, orgName: o.name, gat: o.gat } };
  }
  if (hits.length > 1) return { ok: false, error: `"${wanted}" matches more than one org: ${hits.map((o) => `${o.name} (${o.id})`).join("; ")}. Pass the id.` };
  return { ok: false, error: `No org "${wanted}" in this connection. It can act in: ${list}. If it was there before, it may have dropped out at the last token refresh: reconnect the connector to collect the orgs again.` };
}
