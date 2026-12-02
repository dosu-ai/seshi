import { lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";

/* Gemini CLI's sessions (`~/.gemini/tmp/<project>/chats/session-*.jsonl`).
 *
 * Since v0.39.0 (April 2026) a session is a JSONL log Gemini CLI only appends to: a metadata line
 * (`sessionId`, `projectHash`, `startTime`, …), then each message as a line, written again whole
 * whenever it changes (a tool call's result arrives that way, under the message's `id`), `$set`
 * lines that update the metadata, `$rewindTo` lines that drop a message and everything after it,
 * and, since v0.64.0, `$patch` lines with deltas. Before that, a session was one JSON document,
 * `{sessionId, projectHash, …, messages: [...]}`, which is still read as it is.
 *
 * The log is replayed into that document the way Gemini CLI's own loader does
 * (`createJsonlRecordAccumulator`, packages/core/src/services/chatRecordingService.ts), and the
 * library reads the document. A line means something only with the lines before it, so the
 * format takes whole logs, never chunks. */

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";

/** `transcript` as one session document: a log replayed, or a document as it came. A transcript
 * with no metadata line comes back as it is, for the library to refuse. */
export function replayGeminiLog(transcript: string): string {
  try {
    const whole = JSON.parse(transcript) as unknown;
    if (isObject(whole) && Array.isArray(whole.messages)) return transcript;
  } catch {}
  let metadata: Json = {};
  const messages = new Map<string, Json>();
  for (const line of transcript.split("\n")) {
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      continue; // Gemini CLI skips a line it cannot read, such as one still being written.
    }
    if (!isObject(record)) continue;
    if (isString(record.$rewindTo)) rewind(messages, record.$rewindTo);
    else if (isObject(record.$patch)) patch(messages, record.$patch);
    else if (isString(record.id)) messages.set(record.id, record);
    else if (isObject(record.$set)) {
      const { messages: checkpoint, ...updates } = record.$set;
      if (Array.isArray(checkpoint)) {
        messages.clear();
        load(messages, checkpoint);
      }
      metadata = { ...metadata, ...updates };
    } else if (isString(record.sessionId) && isString(record.projectHash)) {
      const { messages: initial, ...fields } = record;
      metadata = { ...metadata, ...fields };
      if (Array.isArray(initial)) load(messages, initial);
    }
  }
  if (!isString(metadata.sessionId) || !isString(metadata.projectHash)) return transcript;
  return JSON.stringify({ ...metadata, messages: [...messages.values()] });
}

/** A `Map` keeps a key where it was first set, so a message written again keeps its place. */
function load(messages: Map<string, Json>, list: unknown[]): void {
  for (const message of list) {
    if (isObject(message) && isString(message.id)) messages.set(message.id, message);
  }
}

/** Drops message `id` and every message after it; every message when `id` is not there. */
function rewind(messages: Map<string, Json>, id: string): void {
  if (!messages.has(id)) {
    messages.clear();
    return;
  }
  let found = false;
  for (const key of [...messages.keys()]) {
    if (key === id) found = true;
    if (found) messages.delete(key);
  }
}

function patch(messages: Map<string, Json>, delta: Json): void {
  if (isString(delta.id)) update(messages, delta);
  if (Array.isArray(delta.updates)) {
    for (const one of delta.updates) if (isObject(one) && isString(one.id)) update(messages, one);
  }
  if (Array.isArray(delta.removeIds)) {
    for (const id of delta.removeIds) if (isString(id)) messages.delete(id);
  }
  if (Array.isArray(delta.orderIds)) reorder(messages, delta.orderIds);
}

/** A message's new content, and its tool calls' new results. */
function update(messages: Map<string, Json>, delta: Json): void {
  const message = messages.get(delta.id as string);
  if (!message) return;
  if (delta.content !== undefined) message.content = delta.content;
  if (!Array.isArray(delta.toolCalls) || message.type !== "gemini") return;
  if (!Array.isArray(message.toolCalls)) return;
  for (const change of delta.toolCalls) {
    if (!isObject(change) || !("result" in change)) continue;
    const call = message.toolCalls.find((one) => isObject(one) && one.id === change.id);
    if (isObject(call)) call.result = change.result;
  }
}

/** The messages `ids` names move to the end, in that order; the rest keep theirs before them. */
function reorder(messages: Map<string, Json>, ids: unknown[]): void {
  const moved: [string, Json][] = [];
  const named = new Set<string>();
  for (const id of ids) {
    const message = isString(id) ? messages.get(id) : undefined;
    if (isString(id) && message) {
      named.add(id);
      moved.push([id, message]);
    }
  }
  const kept = [...messages].filter(([id]) => !named.has(id));
  messages.clear();
  for (const [id, message] of [...kept, ...moved]) messages.set(id, message);
}

export const GEMINI_CLI_FORMAT: FormatAdapter = lettaAdapter({
  source: "gemini-cli",
  chunkable: false,
  // 2: logs are replayed (JSONL since Gemini CLI v0.39); 1 read only the old documents.
  revision: 2,
  detect: {
    // The old document, or the metadata line a log starts with.
    document: (head) =>
      head.get("projectHash")?.kind === "string" &&
      (head.get("messages")?.kind === "array" || head.get("sessionId")?.kind === "string"),
  },
  prepare: replayGeminiLog,
});

export const geminiCli = defineIntegration({
  name: "gemini-cli",
  formats: [GEMINI_CLI_FORMAT],
});
