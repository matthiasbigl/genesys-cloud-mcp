import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isReadOnlyOperation } from "@/lib/catalog-rules";
import { describeOperation } from "@/lib/catalog";

const RO = ["analytics", "analytics:readonly"];

describe("isReadOnlyOperation", () => {
  it("treats GET and HEAD as reads", () => {
    expect(isReadOnlyOperation("GET", "/api/v2/routing/queues", ["routing", "routing:readonly"])).toBe(true);
    expect(isReadOnlyOperation("head", "/api/v2/tokens/me", ["user-basic-info"])).toBe(true);
  });

  it("treats a POST query or search with a :readonly scope as a read", () => {
    expect(isReadOnlyOperation("POST", "/api/v2/analytics/conversations/details/query", RO)).toBe(true);
    expect(isReadOnlyOperation("POST", "/api/v2/analytics/conversations/details/jobs", RO)).toBe(true);
    expect(isReadOnlyOperation("POST", "/api/v2/analytics/users/aggregates/jobs", RO)).toBe(true);
    expect(isReadOnlyOperation("POST", "/api/v2/users/search", ["users", "users:readonly"])).toBe(true);
    expect(isReadOnlyOperation("POST", "/api/v2/audits/query/realtime/related", ["audits", "audits:readonly"])).toBe(true);
    expect(isReadOnlyOperation("POST", "/api/v2/knowledge/knowledgebases/{id}/documents/search/suggestions", ["knowledge:readonly"])).toBe(true);
  });

  it("does not trust the :readonly scope alone", () => {
    // All of these carry a :readonly scope in the spec and change something.
    expect(isReadOnlyOperation("POST", "/api/v2/chats/rooms/{roomJid}/messages", ["chats", "chats:readonly"])).toBe(false);
    expect(isReadOnlyOperation("POST", "/api/v2/conversations/{conversationId}/barge", ["conversations:readonly"])).toBe(false);
    expect(isReadOnlyOperation("POST", "/api/v2/flows/datatables/{datatableId}/import/jobs", ["architect:readonly"])).toBe(false);
    expect(isReadOnlyOperation("POST", "/api/v2/workforcemanagement/historicaldata/bulk/remove/jobs", ["workforce-management:readonly"])).toBe(false);
    expect(isReadOnlyOperation("POST", "/api/v2/users/search/teams/assign", ["users:readonly"])).toBe(false);
    expect(isReadOnlyOperation("POST", "/api/v2/casemanagement/cases/{caseId}/terminate/jobs", ["casemanagement:readonly"])).toBe(false);
  });

  it("does not treat a query path without a :readonly scope as a read", () => {
    expect(isReadOnlyOperation("POST", "/api/v2/groups/search", ["groups"])).toBe(false);
  });

  it("never treats a create, PUT, PATCH or DELETE as a read", () => {
    expect(isReadOnlyOperation("POST", "/api/v2/routing/queues", ["routing"])).toBe(false);
    expect(isReadOnlyOperation("PUT", "/api/v2/routing/queues/{queueId}", ["routing", "routing:readonly"])).toBe(false);
    expect(isReadOnlyOperation("PATCH", "/api/v2/users/{userId}/query", ["users:readonly"])).toBe(false);
    expect(isReadOnlyOperation("DELETE", "/api/v2/routing/queues/{queueId}", ["routing:readonly"])).toBe(false);
  });
});

describe("the generated catalog", () => {
  it("carries the rule for the known examples", () => {
    expect(describeOperation("getRoutingQueues")?.readOnly).toBe(true);
    expect(describeOperation("postAnalyticsConversationsDetailsQuery")?.readOnly).toBe(true);
    expect(describeOperation("postRoutingQueues")?.readOnly).toBe(false);
    expect(describeOperation("postChatsRoomMessages")?.readOnly).toBe(false);
  });

  it("was built with the rule as it stands", () => {
    const ops = JSON.parse(readFileSync(join(process.cwd(), "catalog", "operations.json"), "utf8")) as {
      operationId: string;
      method: string;
      path: string;
      scopes: string[];
      readOnly: boolean;
    }[];
    const stale = ops.filter((o) => o.readOnly !== isReadOnlyOperation(o.method, o.path, o.scopes)).map((o) => o.operationId);
    expect(stale, "run npm run catalog").toEqual([]);
    for (const o of ops) if (["PUT", "PATCH", "DELETE"].includes(o.method)) expect(o.readOnly).toBe(false);
  });
});
