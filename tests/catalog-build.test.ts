import { describe, expect, it } from "vitest";
import { buildCatalog } from "../scripts/build-catalog.ts";

const op = (extra: Record<string, unknown> = {}) => ({
  operationId: "getThings",
  summary: "List things",
  tags: ["Things"],
  security: [{ "PureCloud OAuth": ["things", "things:readonly"] }],
  parameters: [],
  responses: { "200": { schema: { $ref: "#/definitions/Thing" } } },
  ...extra,
});

describe("buildCatalog", () => {
  it("reads only paths and definitions and drops what does not look like the API", () => {
    const { operations, schemas, skipped } = buildCatalog({
      "x-evil": { run: "rm -rf /" },
      paths: {
        "/api/v2/things": { get: op(), "x-extra": {} },
        "/api/v2/things/../admin": { get: op({ operationId: "getAdmin" }) },
        "/oauth/token": { post: op({ operationId: "postToken" }) },
        "/api/v2/other": { get: op({ operationId: "getThings" }), trace: op({ operationId: "traceOther" }) },
      },
      definitions: { Thing: { type: "object", properties: { id: { type: "string" } } }, "bad name<script>": {} },
    });
    expect(operations.map((o) => o.operationId)).toEqual(["getThings"]);
    expect(Object.keys(schemas)).toEqual(["Thing"]);
    expect(skipped).toHaveLength(4);
  });

  it("strips control and bidi characters and caps lengths", () => {
    const { operations } = buildCatalog({
      paths: { "/api/v2/things": { get: op({ summary: "List\u0000 things‮\nnow", description: "x".repeat(5000) }) } },
      definitions: {},
    });
    const rec = operations[0] as { summary: string; description: string; response: unknown; readOnly: boolean };
    expect(rec.summary).toBe("List things now");
    expect(rec.description.length).toBeLessThanOrEqual(300);
    expect(rec.response).toEqual({ $ref: "Thing" });
    expect(rec.readOnly).toBe(true);
  });

  it("keeps refs by name and never inlines them", () => {
    const { schemas } = buildCatalog({
      paths: {},
      definitions: {
        A: { type: "object", properties: { b: { $ref: "#/definitions/B" }, list: { type: "array", items: { $ref: "#/definitions/B" } } } },
        B: { type: "object", properties: { a: { $ref: "#/definitions/A" }, ext: { $ref: "http://evil.example/x" } } },
      },
    });
    expect(schemas.A).toEqual({ type: "object", properties: { b: { $ref: "B" }, list: { type: "array", items: { $ref: "B" } } } });
    expect((schemas.B as { properties: Record<string, unknown> }).properties.ext).toEqual({});
  });
});
