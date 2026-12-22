import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JSON_SCHEMA as CHANGE } from "../generated/change";
import { JSON_SCHEMA as COMMON } from "../generated/common";
import { JSON_SCHEMA as ENVELOPE } from "../generated/envelope";
import { JSON_SCHEMA as LAYOUT } from "../generated/layout";
import { JSON_SCHEMA as METADATA } from "../generated/metadata";
import { JSON_SCHEMA as TRACE } from "../generated/trace";
import { MAX_LABELS } from "../labels";
import { SUPPORTED_KEYWORDS, schemaProblems } from "./validate";

const OBJECTS = join(import.meta.dirname, "../../../../../spec/testdata/objects");
const metadata = JSON.parse(readFileSync(join(OBJECTS, "metadata.stored.json"), "utf8"));
const withLabels = (labels: unknown) =>
  schemaProblems("metadata.schema.json", { ...metadata, labels });

/** Keywords whose value is a schema, a list of schemas, or schemas by name. */
const ONE = new Set(["items", "additionalProperties", "propertyNames"]);
const LIST = new Set(["oneOf", "anyOf"]);
const NAMED = new Set(["$defs", "properties"]);

/** Every keyword a schema uses that the validator does not enforce, with where. */
function unsupported(schema: unknown, at: string): string[] {
  if (typeof schema !== "object" || schema === null) return [];
  return Object.entries(schema).flatMap(([keyword, value]) => {
    const here = `${at}/${keyword}`;
    if (!SUPPORTED_KEYWORDS.has(keyword)) return [here];
    if (ONE.has(keyword)) return unsupported(value, here);
    if (LIST.has(keyword) || NAMED.has(keyword)) {
      return Object.entries(value as object).flatMap(([k, v]) => unsupported(v, `${here}/${k}`));
    }
    return [];
  });
}

describe("schemaProblems", () => {
  it("knows every keyword the generated schemas use", () => {
    const schemas = [CHANGE, COMMON, ENVELOPE, LAYOUT, METADATA, TRACE];
    expect(schemas.flatMap((s) => unsupported(s, s.$id))).toEqual([]);
  });

  it("takes a session's labels", () => {
    expect(withLabels({ team: "payments", "dosu.project": "p-1" })).toEqual([]);
  });

  it("names a label whose key the contract does not allow", () => {
    expect(withLabels({ team: "payments", Team: "x" })).toEqual([
      "/labels/Team: is not an allowed name",
    ]);
  });

  it("names a label whose value the contract does not allow", () => {
    expect(withLabels({ team: "" })).toEqual(["/labels/team: must be at least 1 characters"]);
  });

  it("checks label keys that match Object.prototype properties", () => {
    expect(withLabels({ constructor: "" })).toEqual([
      "/labels/constructor: must be at least 1 characters",
    ]);
    expect(withLabels({ constructor: "ok" })).toEqual([]);
  });

  it("counts labels against the most the contract allows", () => {
    const labels = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, "v"]));
    expect(withLabels(labels(MAX_LABELS))).toEqual([]);
    expect(withLabels(labels(MAX_LABELS + 1))).toEqual([
      `/labels: must have at most ${MAX_LABELS} properties`,
    ]);
  });
});
