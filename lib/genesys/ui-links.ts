import { findRegion } from "@/lib/regions";

/**
 * Where an object opens in the Genesys Cloud web app. Every link is on the region's apps host.
 * Admin pages live in the directory shell (`/directory/#/admin/...`), which hands the rest of the
 * route to the embedded page; Architect is its own app and needs the flow type in the path.
 */
type KindSpec = {
  label: string;
  /** The part after https://apps.<region>, with the id already encoded. */
  path: (id: string, flowSegment?: string) => string;
  /** Seen in a published link or in Genesys code (true), or read from the web app's route table (false). */
  confirmed: boolean;
};

const outbound = (route: string) => (id: string) => `/directory/#/admin/outbound/admin/${route}/${id}`;

export const UI_LINK_KINDS = {
  flow: { label: "Architect flow", path: (id, seg) => `/architect/#/${seg}/flows/${id}/latest`, confirmed: true },
  trigger: { label: "process automation trigger", path: (id) => `/directory/#/admin/triggers/edit/${id}`, confirmed: false },
  outbound_ruleset: { label: "outbound call rule set", path: outbound("ruleManagement/ruleSets/update"), confirmed: false },
  digital_ruleset: { label: "outbound digital rule set", path: outbound("ruleManagement/digitalRuleSets/update"), confirmed: false },
  campaign: { label: "outbound voice campaign", path: outbound("campaignManagement/campaigns/update"), confirmed: false },
  messaging_campaign: { label: "outbound messaging campaign", path: outbound("campaignManagement/messagingCampaigns/update"), confirmed: false },
  contact_list: { label: "contact list", path: outbound("lists/contactLists/update"), confirmed: false },
  dnc_list: { label: "DNC list", path: outbound("lists/dncLists/update"), confirmed: false },
  script: { label: "script", path: (id) => `/directory/#/admin/scripts/${id}`, confirmed: false },
  queue: { label: "queue", path: (id) => `/directory/#/admin/organization/queues/${id}`, confirmed: true },
  user: { label: "user", path: (id) => `/directory/#/admin/directory/peopleV2/${id}`, confirmed: true },
  datatable: { label: "data table", path: (id) => `/directory/#/admin/routing/datatables/${id}`, confirmed: true },
  data_action: { label: "data action", path: (id) => `/directory/#/admin/integrations/actions/${id}/summary`, confirmed: false },
  integration: { label: "integration", path: (id) => `/directory/#/admin/integrations/apps/${id}`, confirmed: false },
} as const satisfies Record<string, KindSpec>;

export type UiLinkKind = keyof typeof UI_LINK_KINDS;
export const UI_LINK_KIND_NAMES = Object.keys(UI_LINK_KINDS) as [UiLinkKind, ...UiLinkKind[]];
export const UI_LINK_MAX_IDS = 50;

/** The flow types Architect opens, as the API spells them (GET /api/v2/flows → type). SPEECH is a retired type it does not. */
export const ARCHITECT_FLOW_TYPES = [
  "BOT",
  "BUSINESSPROCESS",
  "COMMONMODULE",
  "DIGITALBOT",
  "EMAILSEND",
  "INBOUNDCALL",
  "INBOUNDCHAT",
  "INBOUNDEMAIL",
  "INBOUNDSHORTMESSAGE",
  "INQUEUECALL",
  "INQUEUEEMAIL",
  "INQUEUESHORTMESSAGE",
  "OUTBOUNDCALL",
  "SECURECALL",
  "SURVEYINVITE",
  "VOICE",
  "VOICEMAIL",
  "VOICESURVEY",
  "WORKFLOW",
  "WORKITEM",
] as const;
export type ArchitectFlowType = (typeof ARCHITECT_FLOW_TYPES)[number];

/** Architect's route segment for an API flow type: the type in lower case (INQUEUECALL → inqueuecall). */
export function flowSegment(type: string): string | null {
  const upper = type.toUpperCase();
  return (ARCHITECT_FLOW_TYPES as readonly string[]).includes(upper) ? upper.toLowerCase() : null;
}

/** The web app host of a region: api.mypurecloud.de → apps.mypurecloud.de. */
export function appsHost(regionId: string): string {
  const region = findRegion(regionId);
  if (!region) throw new Error(`Unknown region ${regionId}.`);
  return region.apiHost.replace(/^api\./, "apps.");
}

export type FlowInfo = { name?: string; type: string };
/** Reads the type (and name) of each flow id in the org; ids it does not return are missing. */
export type FlowLookup = (ids: string[]) => Promise<Map<string, FlowInfo>>;

export type UiLinkInput = {
  kind: UiLinkKind;
  ids: string[];
  region: string;
  /** The org the objects are in, and whether it is the person's home org. */
  org: { name: string; id: string; home: boolean };
  /** For kind flow: the type of every id, so no lookup is needed. */
  flowType?: string;
  lookupFlows?: FlowLookup;
};

function orgNote(org: UiLinkInput["org"]): string {
  return org.home
    ? `The links open in the org your browser is signed in to; these objects are in ${org.name}.`
    : `These objects are in ${org.name}, a customer org: switch to ${org.name} in Genesys Cloud first, since the links open in the org your browser is signed in to.`;
}

/** One line per id with its web link, the org note and, for an inferred format, a note saying so. */
export async function uiLinks(input: UiLinkInput): Promise<{ text: string; ok: boolean }> {
  const spec: KindSpec | undefined = Object.hasOwn(UI_LINK_KINDS, input.kind) ? UI_LINK_KINDS[input.kind] : undefined;
  if (!spec) return { ok: false, text: `Unknown kind ${input.kind}. Kinds: ${UI_LINK_KIND_NAMES.join(", ")}.` };
  const ids = [...new Set(input.ids.map((id) => id.trim()).filter(Boolean))];
  if (!ids.length) return { ok: false, text: "Give at least one id." };
  if (ids.length > UI_LINK_MAX_IDS) return { ok: false, text: `At most ${UI_LINK_MAX_IDS} ids per call.` };
  const base = `https://${appsHost(input.region)}`;
  const lines: string[] = [];

  if (input.kind === "flow") {
    let flows: Map<string, FlowInfo>;
    if (input.flowType) {
      flows = new Map(ids.map((id) => [id, { type: input.flowType as string }]));
    } else if (input.lookupFlows) {
      flows = await input.lookupFlows(ids);
    } else {
      return { ok: false, text: "A flow link needs the flow type: pass flowType." };
    }
    for (const id of ids) {
      const flow = flows.get(id);
      if (!flow) {
        lines.push(`- ${id}: no flow with this id in ${input.org.name} (deleted, or not visible to you)`);
        continue;
      }
      const seg = flowSegment(flow.type);
      const what = [flow.name, flow.type.toLowerCase()].filter(Boolean).join(", ");
      lines.push(seg ? `- ${id} (${what}): ${base}${spec.path(encodeURIComponent(id), seg)}` : `- ${id} (${what}): Architect does not open flows of type ${flow.type}`);
    }
  } else {
    for (const id of ids) lines.push(`- ${id}: ${base}${spec.path(encodeURIComponent(id))}`);
  }

  const parts = [`${spec.label} links:`, ...lines, "", orgNote(input.org)];
  if (!spec.confirmed) {
    parts.push(`The ${spec.label} URL format is inferred from the Genesys Cloud web app's routes, not seen in a published link; if it does not open the object, open the list page and search for it.`);
  }
  return { ok: true, text: parts.join("\n") };
}
