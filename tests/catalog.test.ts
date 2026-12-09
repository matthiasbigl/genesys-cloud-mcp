import { describe, expect, it } from "vitest";
import { describeOperation, describeSchema, matchOperation, searchOperations, stem } from "@/lib/catalog";

const ids = (query: string, opts?: Parameters<typeof searchOperations>[1]) =>
  searchOperations(query, opts).map((r) => r.operationId);

describe("searchOperations", () => {
  it("finds the list of queues first", () => {
    expect(ids("list queues")[0]).toBe("getRoutingQueues");
  });

  it("finds queue members", () => {
    expect(ids("queue members").slice(0, 3)).toContain("getRoutingQueueMembers");
  });

  it("finds the conversation details query", () => {
    expect(ids("conversation details query")[0]).toBe("postAnalyticsConversationsDetailsQuery");
  });

  it("finds user search", () => {
    expect(ids("users search").slice(0, 2)).toContain("postUsersSearch");
  });

  it("finds audit queries", () => {
    expect(ids("audit").slice(0, 3)).toContain("postAuditsQuery");
  });

  it("meets words Genesys joins in paths", () => {
    expect(ids("skill groups")[0]).toBe("getRoutingSkillgroups");
  });

  it("reads a verb as the method", () => {
    expect(ids("create queue")[0]).toBe("postRoutingQueues");
    expect(ids("delete user")[0]).toBe("deleteUser");
  });

  it("answers an exact path with its operations", () => {
    expect(ids("/api/v2/routing/queues").sort()).toEqual(["getRoutingQueues", "postRoutingQueues"]);
    expect(ids("/api/v2/routing/queues/abc-123/members")).toContain("getRoutingQueueMembers");
  });

  it("answers an operationId with that operation first", () => {
    expect(ids("getRoutingQueue")[0]).toBe("getRoutingQueue");
    expect(ids("postanalyticsconversationsdetailsquery")[0]).toBe("postAnalyticsConversationsDetailsQuery");
  });

  it("filters by method, tag and readOnly and honours the limit", () => {
    const rows = searchOperations("queues", { method: "get", tag: "Routing", readOnly: true, limit: 5 });
    expect(rows).toHaveLength(5);
    for (const r of rows) expect(r).toMatchObject({ method: "GET", readOnly: true });
    expect(searchOperations("queues", { limit: 500 }).length).toBeLessThanOrEqual(50);
    expect(searchOperations("queues").length).toBe(15);
  });

  it("ranks deprecated operations below current ones", () => {
    // GET /api/v2/languages is deprecated in favour of GET /api/v2/routing/languages.
    const rows = searchOperations("list languages", { limit: 50 });
    const current = rows.findIndex((r) => r.operationId === "getRoutingLanguages");
    const deprecated = rows.findIndex((r) => r.operationId === "getLanguages");
    expect(rows[deprecated]?.deprecated).toBe(true);
    expect(current).toBeGreaterThanOrEqual(0);
    expect(current).toBeLessThan(deprecated);
  });

  it("returns nothing for nonsense", () => {
    expect(searchOperations("zzqqxx")).toEqual([]);
  });

  it("stems plurals", () => {
    expect(stem("queues")).toBe("queue");
    expect(stem("policies")).toBe("policy");
    expect(stem("searches")).toBe("search");
    expect(stem("status")).toBe("status");
  });
});

describe("describeOperation", () => {
  it("resolves the body schema to the requested depth", () => {
    const op = describeOperation("postRoutingQueues");
    expect(op).not.toBeNull();
    expect(op?.readOnly).toBe(false);
    expect(op?.scopes).toContain("routing");
    expect(op?.body?.required).toBe(true);
    const schema = op?.body?.schema as { title: string; required: string[]; properties: Record<string, Record<string, unknown>> };
    expect(schema.title).toBe("CreateQueueRequest");
    expect(schema.required).toContain("name");
    expect(schema.properties.name?.type).toBe("string");
    // depth 2: the queue's ACW settings are expanded, their own refs are not.
    expect(schema.properties.acwSettings?.title).toBe("AcwSettings");
    const shallow = describeOperation("postRoutingQueues", 1)?.body?.schema as typeof schema;
    expect(shallow.properties.acwSettings).toMatchObject({ $ref: "AcwSettings" });
    expect(describeOperation("postRoutingQueues", 0)?.body?.schema).toMatchObject({ $ref: "CreateQueueRequest" });
  });

  it("lists parameters with their location and the success response", () => {
    const op = describeOperation("getRoutingQueueMembers", 1);
    expect(op?.parameters.find((p) => p.name === "queueId")).toMatchObject({ in: "path", required: true });
    expect(op?.parameters.find((p) => p.name === "pageSize")).toMatchObject({ in: "query", type: "integer" });
    expect(op?.response).toMatchObject({ title: "QueueMemberEntityListing" });
    expect(op?.readOnly).toBe(true);
  });

  it("answers null for an unknown id", () => {
    expect(describeOperation("noSuchOperation")).toBeNull();
    expect(describeOperation("__proto__")).toBeNull();
  });

  it("describes a schema by name", () => {
    expect(describeSchema("Queue")).toMatchObject({ title: "Queue", type: "object" });
    expect(describeSchema("NoSuchSchema")).toBeNull();
    expect(describeSchema("__proto__")).toBeNull();
  });
});

describe("matchOperation", () => {
  it("matches a concrete path to its template", () => {
    expect(matchOperation("get", "/api/v2/routing/queues/abc-123/members")).toEqual({
      operationId: "getRoutingQueueMembers",
      readOnly: true,
      template: "/api/v2/routing/queues/{queueId}/members",
    });
    expect(matchOperation("DELETE", "/api/v2/routing/queues/abc-123")).toMatchObject({ operationId: "deleteRoutingQueue", readOnly: false });
  });

  it("prefers literal segments over parameters", () => {
    expect(matchOperation("GET", "/api/v2/users/me")?.operationId).toBe("getUsersMe");
    expect(matchOperation("GET", "/api/v2/users/0d9c-11")?.operationId).toBe("getUser");
    expect(matchOperation("GET", "/api/v2/routing/queues/me")?.operationId).toBe("getRoutingQueuesMe");
  });

  it("requires the method to be documented for the path", () => {
    expect(matchOperation("PUT", "/api/v2/routing/queues")).toBeNull();
    expect(matchOperation("TRACE", "/api/v2/routing/queues")).toBeNull();
  });

  it("rejects traversal, encodings and foreign paths", () => {
    for (const path of [
      "/api/v2/routing/queues/../../users",
      "/api/v2/routing/queues/%2e%2e/members",
      "/api/v2/routing/queues/a%2Fb/members",
      "/api/v2/routing/queues/a%5cb/members",
      "/api/v2/routing/queues/a%252fb/members",
      "/api/v2/routing//queues",
      "/api/v2/routing/queues/a\\b/members",
      "/api/v2/routing/queues/",
      "/api/v2/routing/queues?pageSize=1",
      "/api/v2/routing/queues/./members",
      "/api/v1/routing/queues",
      "/oauth/token",
      "https://api.mypurecloud.de/api/v2/routing/queues",
      "api/v2/routing/queues",
      "/api/v2/routing/queues/a b/members",
    ]) {
      expect(matchOperation("GET", path), path).toBeNull();
    }
  });

  it("lets a parameter match exactly one non-empty segment", () => {
    expect(matchOperation("GET", "/api/v2/routing/queues/a/b/members")).toBeNull();
    expect(matchOperation("GET", "/api/v2/routing/queues/a%20b/members")?.operationId).toBe("getRoutingQueueMembers");
  });
});

describe("upload endpoints", () => {
  it("search finds them, and describe shows the form and execute_write", () => {
    expect(searchOperations("upload scripter")[0]?.path).toBe("/uploads/v2/scripter");
    const uploads = searchOperations("upload", { limit: 50 }).map((o) => o.operationId);
    expect(uploads).toEqual(expect.arrayContaining(["postUploadsScripter", "postUploadsContactlist", "postUploadsDnclist", "postUploadsPromptResource"]));
    expect(searchOperations("/uploads/v2/contactlist").map((o) => o.operationId).sort()).toEqual(["postUploadsContactlist", "postUploadsDnclist"]);
    const op = describeOperation("postUploadsScripter");
    expect(op).toMatchObject({ method: "POST", path: "/uploads/v2/scripter", readOnly: false });
    expect(op?.description).toContain('genesys.request({ method: "POST", path: "/uploads/v2/scripter", form: { file: { filename, contentType, text | base64, field? }, fields: { ... } } })');
    expect(op?.description).toContain("execute_write");
    expect(describeOperation("postUploadsDnclist")?.description).toContain('fileType: "dnclist"');
  });

  it("are never matched as an /api/v2 operation", () => {
    expect(matchOperation("POST", "/uploads/v2/scripter")).toBeNull();
  });
});
