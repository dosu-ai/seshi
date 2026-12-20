import { lettaAdapter } from "@seshi/formats";
import type { FormatAdapter, JsonObject } from "@seshi/kit";
import { withCursorUsage } from "./calls";
import { cursorRecordTime } from "./timestamp";
import { cursorToolSizes } from "./tool-sizes";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const LETTA: FormatAdapter = lettaAdapter({
  source: "cursor",
  // 2: real times from user messages' `<timestamp>` tags, not the library's 2026-01-01 ones.
  // 3: the usage lines the `stop` hook adds are LLM calls (`./calls`).
  revision: 3,
  // `{ role, message: { content } }`, no `type`.
  detect: {
    record: (row) =>
      (row.role === "user" || row.role === "assistant") &&
      isObject(row.message) &&
      !("type" in row),
  },
  // What the hooks cut from a result before normalization cut it again.
  toolSizes: (transcript) => cursorToolSizes(transcript),
  // The log records no times; user messages carry the wall-clock time they were sent.
  timeOf: cursorRecordTime,
});

/** Cursor's transcripts, with the usage lines the `stop` hook added made LLM calls
 * (`./calls`). */
export const CURSOR_FORMAT: FormatAdapter = {
  ...LETTA,
  normalize: (transcript, chunk, hints) =>
    withCursorUsage(LETTA.normalize(transcript, chunk, hints), transcript),
};
