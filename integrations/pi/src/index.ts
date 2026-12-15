import {
  type Injected,
  lettaAdapter,
  OMITTED_TEXT,
  omitRequested,
  type RecordLabels,
} from "@seshi/formats";
import { defineIntegration, type FormatAdapter, type JsonObject } from "@seshi/kit";
import { OMP_CAPTURE, PI_CAPTURE } from "./capture";
import { piCalls } from "./pi-calls";

export { OMP_CAPTURE, PI_CAPTURE } from "./capture";
export { piCalls, piUsage } from "./pi-calls";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function entry(line: string): JsonObject | undefined {
  if (!line.includes('"custom_message"')) return undefined;
  try {
    const row: unknown = JSON.parse(line);
    return isObject(row) && row.type === "custom_message" ? row : undefined;
  } catch {
    return undefined;
  }
}

/** pi keeps what an extension adds to the model's context (`pi.sendMessage`, a
 * `before_agent_start` message) as a `custom_message` entry, which the model sees as a user
 * message and the library does not read. Each becomes the user message the model saw, with the
 * same id and time, so it is stored, labelled `synthetic`; one whose `details` flag it
 * (`session_capture.omit`) keeps none of its text. An entry without an id, whose record could not
 * be labelled, is left as it was, which the library skips. Line for line, so a chunk normalizes
 * as the whole log does. */
function injected(transcript: string): Injected {
  const labels = new Map<string, RecordLabels>();
  if (!transcript.includes('"custom_message"')) return { transcript, labels };
  const lines = transcript.split("\n").map((line) => {
    const row = entry(line);
    if (!row || typeof row.id !== "string" || row.id === "") return line;
    const omit = omitRequested(row.details);
    labels.set(row.id, omit ? { synthetic: true, omitted: 1 } : { synthetic: true });
    return JSON.stringify({
      type: "message",
      id: row.id,
      parentId: row.parentId,
      timestamp: row.timestamp,
      message: { role: "user", content: omit ? OMITTED_TEXT : row.content },
    });
  });
  return { transcript: lines.join("\n"), labels };
}

export const PI_FORMAT: FormatAdapter = lettaAdapter({
  source: "pi",
  // 2: extensions' custom messages stored as synthetic user records, flagged ones left out.
  // 3: each assistant message's model and token usage kept as its LLM call.
  revision: 3,
  detect: {
    record: (row) =>
      (row.type === "session" && typeof row.id === "string" && typeof row.cwd === "string") ||
      // Droid's message lines take this shape too, and carry a `seq`.
      (row.type === "message" &&
        isObject(row.message) &&
        typeof row.message.role === "string" &&
        !("seq" in row)),
  },
  inject: injected,
  calls: piCalls,
});

export const pi = defineIntegration({
  name: "pi",
  formats: [PI_FORMAT],
  capture: PI_CAPTURE,
});

/** Oh My Pi, a fork of pi, writes pi's session format: its sessions are read as pi's, and filed as
 * `omp`. Its files are told from pi's by where they are, not their records, so detection reads
 * one as pi's. */
export const OMP_FORMAT: FormatAdapter = lettaAdapter({
  source: "omp",
  parser: "pi",
  revision: 1,
  inject: injected,
  calls: piCalls,
});

export const omp = defineIntegration({
  name: "omp",
  formats: [OMP_FORMAT],
  capture: OMP_CAPTURE,
});
