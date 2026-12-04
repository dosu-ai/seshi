import { lettaAdapter } from "@seshi/formats";
import type { FormatAdapter, JsonObject } from "@seshi/kit";
import { cursorToolSizes } from "./tool-sizes";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const CURSOR_FORMAT: FormatAdapter = lettaAdapter({
  source: "cursor",
  // `{ role, message: { content } }`, no `type`.
  detect: {
    record: (row) =>
      (row.role === "user" || row.role === "assistant") &&
      isObject(row.message) &&
      !("type" in row),
  },
  // What the hooks cut from a result before normalization cut it again.
  toolSizes: (transcript) => cursorToolSizes(transcript),
});
