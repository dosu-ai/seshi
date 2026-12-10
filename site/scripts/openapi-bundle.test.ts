import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bundleOpenAPI } from "./openapi-bundle.ts";

const schemas = {
  "common.schema.json": {
    $id: "common.schema.json",
    title: "Common",
    $defs: { Timestamp: { type: "string" }, Labels: { type: "object" } },
  },
  "trace.schema.json": {
    $id: "trace.schema.json",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "Trace",
    type: "object",
    properties: {
      at: { $ref: "common.schema.json#/$defs/Timestamp" },
      events: { type: "array", items: { $ref: "#/$defs/TraceEvent" } },
    },
    $defs: { TraceEvent: { properties: { at: { $ref: "common.schema.json#/$defs/Timestamp" } } } },
  },
};

const openapi = {
  openapi: "3.1.0",
  components: {
    schemas: {
      Labels: { type: "object" },
      Trace: { description: "The stored trace.", $ref: "./schemas/trace.schema.json" },
      Page: { properties: { trace: { $ref: "#/components/schemas/Trace" } } },
    },
  },
};

describe("bundleOpenAPI", () => {
  const bundled = bundleOpenAPI(openapi, schemas) as {
    components: { schemas: Record<string, unknown> };
  };
  const components = bundled.components.schemas;

  it("inlines a whole-file schema, keeping the component's own description", () => {
    assert.deepEqual(components.Trace, {
      title: "Trace",
      type: "object",
      description: "The stored trace.",
      properties: {
        at: { $ref: "#/components/schemas/Common.Timestamp" },
        events: { type: "array", items: { $ref: "#/components/schemas/Trace.TraceEvent" } },
      },
    });
  });

  it("adds every def as a component named after its schema's title", () => {
    assert.deepEqual(components["Common.Labels"], { type: "object" });
    assert.deepEqual(components["Trace.TraceEvent"], {
      properties: { at: { $ref: "#/components/schemas/Common.Timestamp" } },
    });
  });

  it("leaves refs between components alone, and keeps a component a def's name repeats", () => {
    assert.deepEqual(components.Page, {
      properties: { trace: { $ref: "#/components/schemas/Trace" } },
    });
    assert.deepEqual(components.Labels, { type: "object" });
  });

  it("fails on a ref it cannot bundle", () => {
    const odd = { "x.schema.json": { title: "X", properties: { a: { $ref: "y.json" } } } };
    const doc = { components: { schemas: { X: { $ref: "./schemas/x.schema.json" } } } };
    assert.throws(() => bundleOpenAPI(doc, odd), /cannot bundle the \$ref y\.json/);
  });
});
