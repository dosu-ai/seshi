import { type Injected, OMITTED_TEXT, omitRequested, type RecordLabels } from "@seshi/formats";
import type { JsonObject } from "@seshi/kit";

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
export function injected(transcript: string): Injected {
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
