import { describe, expect, it } from "vitest";
import { ARCHITECT_FLOW_TYPES, appsHost, flowSegment, UI_LINK_KIND_NAMES, type UiLinkInput, type UiLinkKind, uiLinks } from "@/lib/genesys/ui-links";
import { REGIONS } from "@/lib/regions";

const HOME = { id: "org-1", name: "Contoso", home: true };
const CUSTOMER = { id: "org-bawag", name: "BAWAG Group", home: false };

async function links(input: Omit<Partial<UiLinkInput>, "kind"> & { kind: string; ids: string[] }) {
  return uiLinks({ region: "mypurecloud.de", org: HOME, ...input, kind: input.kind as UiLinkKind } as UiLinkInput);
}

describe("appsHost", () => {
  it.each([
    ["mypurecloud.de", "apps.mypurecloud.de"],
    ["mypurecloud.com", "apps.mypurecloud.com"],
    ["mypurecloud.ie", "apps.mypurecloud.ie"],
    ["mypurecloud.com.au", "apps.mypurecloud.com.au"],
    ["mypurecloud.jp", "apps.mypurecloud.jp"],
    ["euw2.pure.cloud", "apps.euw2.pure.cloud"],
    ["usw2.pure.cloud", "apps.usw2.pure.cloud"],
    ["use2.us-gov-pure.cloud", "apps.use2.us-gov-pure.cloud"],
  ])("%s → %s", (region, host) => {
    expect(appsHost(region)).toBe(host);
  });

  it("has an apps host for every region", () => {
    for (const r of REGIONS) expect(appsHost(r.id)).toBe(`apps.${r.id}`);
  });

  it("refuses an unknown region", () => {
    expect(() => appsHost("example.com")).toThrow(/Unknown region/);
  });
});

describe("flowSegment", () => {
  it.each([
    ["INBOUNDCALL", "inboundcall"],
    ["INBOUNDSHORTMESSAGE", "inboundshortmessage"],
    ["INQUEUECALL", "inqueuecall"],
    ["COMMONMODULE", "commonmodule"],
    ["WORKFLOW", "workflow"],
    ["BOT", "bot"],
    ["DIGITALBOT", "digitalbot"],
    ["workitem", "workitem"],
  ])("%s → %s", (type, seg) => {
    expect(flowSegment(type)).toBe(seg);
  });

  it("has a segment for every Architect type and none for the retired SPEECH type", () => {
    for (const t of ARCHITECT_FLOW_TYPES) expect(flowSegment(t)).toBe(t.toLowerCase());
    expect(flowSegment("SPEECH")).toBeNull();
  });
});

describe("uiLinks", () => {
  it.each([
    ["trigger", "/directory/#/admin/triggers/edit/ID"],
    ["outbound_ruleset", "/directory/#/admin/outbound/admin/ruleManagement/ruleSets/update/ID"],
    ["digital_ruleset", "/directory/#/admin/outbound/admin/ruleManagement/digitalRuleSets/update/ID"],
    ["campaign", "/directory/#/admin/outbound/admin/campaignManagement/campaigns/update/ID"],
    ["messaging_campaign", "/directory/#/admin/outbound/admin/campaignManagement/messagingCampaigns/update/ID"],
    ["contact_list", "/directory/#/admin/outbound/admin/lists/contactLists/update/ID"],
    ["dnc_list", "/directory/#/admin/outbound/admin/lists/dncLists/update/ID"],
    ["script", "/directory/#/admin/scripts/ID"],
    ["queue", "/directory/#/admin/organization/queues/ID"],
    ["user", "/directory/#/admin/directory/peopleV2/ID"],
    ["datatable", "/directory/#/admin/routing/datatables/ID"],
    ["data_action", "/directory/#/admin/integrations/actions/ID/summary"],
    ["integration", "/directory/#/admin/integrations/apps/ID"],
  ])("%s links to %s", async (kind, path) => {
    const r = await links({ kind, ids: ["ID"] });
    expect(r.ok).toBe(true);
    expect(r.text).toContain(`- ID: https://apps.mypurecloud.de${path}`);
  });

  it("covers every kind in the tests above plus flow", () => {
    expect(UI_LINK_KIND_NAMES).toHaveLength(14);
  });

  it("uses the region's apps host", async () => {
    expect((await links({ kind: "queue", ids: ["q1"], region: "mypurecloud.com" })).text).toContain("https://apps.mypurecloud.com/directory/#/admin/organization/queues/q1");
    expect((await links({ kind: "queue", ids: ["q1"], region: "mypurecloud.ie" })).text).toContain("https://apps.mypurecloud.ie/directory/");
    expect((await links({ kind: "queue", ids: ["q1"], region: "mypurecloud.com.au" })).text).toContain("https://apps.mypurecloud.com.au/directory/");
  });

  it("encodes ids", async () => {
    const r = await links({ kind: "data_action", ids: ["custom_-_a b/c#d"] });
    expect(r.text).toContain("/integrations/actions/custom_-_a%20b%2Fc%23d/summary");
  });

  it("links a list, one line per id, without duplicates", async () => {
    const r = await links({ kind: "trigger", ids: ["t1", "t2", " t1 ", "t3"] });
    expect(r.text.match(/^- t\d: /gm)).toEqual(["- t1: ", "- t2: ", "- t3: "]);
  });

  it("takes at most 50 ids and at least one", async () => {
    expect((await links({ kind: "queue", ids: Array.from({ length: 51 }, (_, i) => `q${i}`) })).ok).toBe(false);
    expect((await links({ kind: "queue", ids: Array.from({ length: 50 }, (_, i) => `q${i}`) })).ok).toBe(true);
    expect((await links({ kind: "queue", ids: [" "] })).ok).toBe(false);
  });

  it("refuses an unknown kind, naming the kinds", async () => {
    const r = await links({ kind: "wallpaper", ids: ["x"] });
    expect(r.ok).toBe(false);
    expect(r.text).toContain("Unknown kind wallpaper");
    expect(r.text).toContain("outbound_ruleset");
    expect((await links({ kind: "toString", ids: ["x"] })).ok).toBe(false);
  });

  it("maps each flow's type to its Architect path, from one lookup", async () => {
    const asked: string[][] = [];
    const r = await links({
      kind: "flow",
      ids: ["f1", "f2", "f3", "f4", "f5"],
      lookupFlows: async (ids) => {
        asked.push(ids);
        return new Map([
          ["f1", { name: "Main IVR", type: "INBOUNDCALL" }],
          ["f2", { name: "Sync", type: "WORKFLOW" }],
          ["f3", { name: "Hold", type: "INQUEUECALL" }],
          ["f4", { name: "Old", type: "SPEECH" }],
        ]);
      },
    });
    expect(asked).toEqual([["f1", "f2", "f3", "f4", "f5"]]);
    expect(r.text).toContain("- f1 (Main IVR, inboundcall): https://apps.mypurecloud.de/architect/#/inboundcall/flows/f1/latest");
    expect(r.text).toContain("- f2 (Sync, workflow): https://apps.mypurecloud.de/architect/#/workflow/flows/f2/latest");
    expect(r.text).toContain("/architect/#/inqueuecall/flows/f3/latest");
    expect(r.text).toContain("- f4 (Old, speech): Architect does not open flows of type SPEECH");
    expect(r.text).toContain("- f5: no flow with this id in Contoso");
    expect(r.text).not.toContain("inferred");
  });

  it("takes the flow type from the input without a lookup", async () => {
    const r = await links({
      kind: "flow",
      ids: ["m1"],
      flowType: "COMMONMODULE",
      lookupFlows: async () => {
        throw new Error("no lookup expected");
      },
    });
    expect(r.text).toContain("https://apps.mypurecloud.de/architect/#/commonmodule/flows/m1/latest");
  });

  it("says when a format is inferred, and not when it is confirmed", async () => {
    expect((await links({ kind: "trigger", ids: ["t1"] })).text).toContain("process automation trigger URL format is inferred");
    expect((await links({ kind: "datatable", ids: ["d1"] })).text).not.toContain("inferred");
  });

  it("names the org, and tells the person to switch to a customer org first", async () => {
    const home = await links({ kind: "queue", ids: ["q1"] });
    expect(home.text).toContain("these objects are in Contoso");
    expect(home.text).not.toContain("switch");
    const customer = await links({ kind: "queue", ids: ["q1"], org: CUSTOMER });
    expect(customer.text).toContain("BAWAG Group, a customer org: switch to BAWAG Group in Genesys Cloud first");
  });
});
