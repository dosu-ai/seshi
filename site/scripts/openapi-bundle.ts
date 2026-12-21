// Folds spec/schemas/*.schema.json into spec/openapi.yaml, so starlight-openapi gets one
// self-contained document. Its ref parser resolves a ref inside an external schema
// (`#/$defs/Timestamp`, `common.schema.json#/$defs/Timestamp`) against openapi.yaml rather than
// the schema's own file, and fails on every one.
//
// Each schema's $defs become components named after the schema's title ("Common.Timestamp"),
// since some def names repeat component names (Continuation, Labels). A component that refers to
// a whole schema file gets that schema's root inlined, keeping the component's own keys.
//
// The descriptions name design decisions by ID, such as "(X5.10)". Those help whoever changes the
// server and mean nothing to a reader of the API reference, so the bundle leaves them out.

import { posix } from "node:path";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function mapRefs(value: Json, ref: (target: string) => string): Json {
  if (Array.isArray(value)) return value.map((item) => mapRefs(item, ref));
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = key === "$ref" && typeof item === "string" ? ref(item) : mapRefs(item, ref);
  }
  return out;
}

// Only F and X: the spec's prose also says "(S3, R2)".
const DECISION = String.raw`[FX]\d+(?:\.\d+)?`;
const DECISIONS = String.raw`${DECISION}(?:, ${DECISION})*`;

/** Takes "(X5.10)", "(F3.4: why)" and "(why, F3.4)" out of a description. */
export function withoutDecisionIds(text: string): string {
  return text
    .replace(new RegExp(String.raw`\s*\(${DECISIONS}\)`, "g"), "")
    .replace(new RegExp(String.raw`\(${DECISIONS}: `, "g"), "(")
    .replace(new RegExp(String.raw`,\s+${DECISIONS}\)`, "g"), ")");
}

function describe(value: Json): Json {
  if (Array.isArray(value)) return value.map(describe);
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    const prose = (key === "description" || key === "summary") && typeof item === "string";
    out[key] = prose ? withoutDecisionIds(item) : describe(item);
  }
  return out;
}

/** @param openapi the parsed spec/openapi.yaml
 *  @param schemas the parsed spec/schemas files, by file name ("common.schema.json") */
export function bundleOpenAPI(openapi: JsonObject, schemas: Record<string, JsonObject>): JsonObject {
  const titleOf = (file: string): string => {
    const title = schemas[file]?.title;
    if (typeof title !== "string") throw new Error(`spec/schemas/${file}: no such schema, or no title`);
    return title;
  };

  // A ref inside spec/schemas/<file>: to a def in the same file or in a sibling file.
  const schemaRef = (file: string) => (target: string) => {
    const match = target.match(/^([^#]*)#\/\$defs\/([^/]+)$/);
    if (!match) throw new Error(`spec/schemas/${file}: cannot bundle the $ref ${target}`);
    const owner = match[1] ? posix.basename(match[1]) : file;
    return `#/components/schemas/${titleOf(owner)}.${match[2]}`;
  };

  const bundledRoot = (file: string): JsonObject => {
    const { $defs: _, $id: __, $schema: ___, ...root } = schemas[file] ?? {};
    return mapRefs(root, schemaRef(file)) as JsonObject;
  };

  // Components that point at a whole file under ./schemas/ get its root, keeping their own keys.
  const inline = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(inline);
    if (!isObject(value)) return value;
    const { $ref, ...rest } = value;
    const fromFile = typeof $ref === "string" && /^(\.\/)?schemas\//.test($ref);
    const out: JsonObject = fromFile ? { ...bundledRoot(posix.basename($ref)) } : {};
    if (!fromFile && $ref !== undefined) out.$ref = $ref;
    for (const [key, item] of Object.entries(rest)) out[key] = inline(item);
    return out;
  };

  const bundled = inline(openapi) as JsonObject;
  const components = bundled.components;
  if (!isObject(components) || !isObject(components.schemas)) {
    throw new Error("spec/openapi.yaml: no components.schemas to add the schemas' $defs to");
  }
  for (const [file, schema] of Object.entries(schemas)) {
    const defs = schema.$defs;
    if (!isObject(defs)) continue;
    for (const [name, def] of Object.entries(defs)) {
      const key = `${titleOf(file)}.${name}`;
      if (key in components.schemas) throw new Error(`spec/openapi.yaml: ${key} already exists`);
      components.schemas[key] = mapRefs(def, schemaRef(file));
    }
  }
  return describe(bundled) as JsonObject;
}
