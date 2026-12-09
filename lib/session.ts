export type Identity = {
  sub: string;
  email: string;
  orgId: string;
  orgName: string;
  region: string;
  clientId: string;
};

export type AccessClaims = Identity & { gat: string };
/** sat: when the person signed in (Unix seconds). Refreshing never moves it, so a session ends SESSION_MAX_SECONDS after sign-in. */
export type RefreshClaims = Identity & { grt: string; sat: number };
