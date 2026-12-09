export type Identity = {
  sub: string;
  email: string;
  orgId: string;
  orgName: string;
  region: string;
  clientId: string;
};

export type AccessClaims = Identity & { gat: string };
export type RefreshClaims = Identity & { grt: string };
