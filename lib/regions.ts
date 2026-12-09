export type Region = { id: string; label: string; loginHost: string; apiHost: string };

export const REGIONS: readonly Region[] = [
  { id: "mypurecloud.de", label: "EU (Frankfurt)", loginHost: "login.mypurecloud.de", apiHost: "api.mypurecloud.de" },
  { id: "mypurecloud.ie", label: "EU (Ireland)", loginHost: "login.mypurecloud.ie", apiHost: "api.mypurecloud.ie" },
  { id: "euw2.pure.cloud", label: "EU (London)", loginHost: "login.euw2.pure.cloud", apiHost: "api.euw2.pure.cloud" },
  { id: "euc2.pure.cloud", label: "EU (Zurich)", loginHost: "login.euc2.pure.cloud", apiHost: "api.euc2.pure.cloud" },
  { id: "mypurecloud.com", label: "US East (Virginia)", loginHost: "login.mypurecloud.com", apiHost: "api.mypurecloud.com" },
  { id: "use2.us-gov-pure.cloud", label: "US East 2 (FedRAMP)", loginHost: "login.use2.us-gov-pure.cloud", apiHost: "api.use2.us-gov-pure.cloud" },
  { id: "usw2.pure.cloud", label: "US West (Oregon)", loginHost: "login.usw2.pure.cloud", apiHost: "api.usw2.pure.cloud" },
  { id: "cac1.pure.cloud", label: "Canada (Central)", loginHost: "login.cac1.pure.cloud", apiHost: "api.cac1.pure.cloud" },
  { id: "sae1.pure.cloud", label: "South America (São Paulo)", loginHost: "login.sae1.pure.cloud", apiHost: "api.sae1.pure.cloud" },
  { id: "mec1.pure.cloud", label: "Middle East (UAE)", loginHost: "login.mec1.pure.cloud", apiHost: "api.mec1.pure.cloud" },
  { id: "aps1.pure.cloud", label: "Asia Pacific (Mumbai)", loginHost: "login.aps1.pure.cloud", apiHost: "api.aps1.pure.cloud" },
  { id: "apne2.pure.cloud", label: "Asia Pacific (Seoul)", loginHost: "login.apne2.pure.cloud", apiHost: "api.apne2.pure.cloud" },
  { id: "apne3.pure.cloud", label: "Asia Pacific (Osaka)", loginHost: "login.apne3.pure.cloud", apiHost: "api.apne3.pure.cloud" },
  { id: "mypurecloud.jp", label: "Asia Pacific (Tokyo)", loginHost: "login.mypurecloud.jp", apiHost: "api.mypurecloud.jp" },
  { id: "mypurecloud.com.au", label: "Asia Pacific (Sydney)", loginHost: "login.mypurecloud.com.au", apiHost: "api.mypurecloud.com.au" },
];

export function findRegion(id: string): Region | undefined {
  return REGIONS.find((r) => r.id === id);
}
