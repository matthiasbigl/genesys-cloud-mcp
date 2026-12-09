export type Identity = {
  sub: string;
  email: string;
  /** The home org: the one the person signed in to. */
  orgId: string;
  orgName: string;
  region: string;
  clientId: string;
};

/** An org that trusts the home org (Genesys "authorized organizations"), with a token for it. */
export type TrustedOrgAccess = { id: string; name: string; gat: string };
export type TrustedOrgRefresh = { id: string; name: string; grt: string };

/** gat: the Genesys token of the home org. orgs: the trusted orgs collected at sign-in. */
export type AccessClaims = Identity & { gat: string; orgs?: TrustedOrgAccess[] };
/** sat: when the person signed in (Unix seconds). Refreshing never moves it, so a session ends SESSION_MAX_SECONDS after sign-in. */
export type RefreshClaims = Identity & { grt: string; sat: number; orgs?: TrustedOrgRefresh[] };
