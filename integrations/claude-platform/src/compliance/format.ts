/** `claude-compliance-api`: a Claude session in the cloud as Anthropic's Compliance API returns
 * it (`GET /v1/compliance/apps/sessions/remote/{id}/messages`): threads in Claude's projects,
 * Cowork in the cloud and Claude Tag.
 *
 * The log is JSONL, one line per message, in the order the API returns them (oldest first; its
 * `created_at` can repeat or invert, so the order is the API's, never re-sorted). A line is the
 * message as the API sent it, so every chunk normalizes on its own.
 *
 * What the API leaves out, and so does the session: thinking, images and other binary blocks
 * (each a `[<type> content not shown]` text), the system prompt, and tool definitions. Tool
 * inputs and results past the caps the poller asks for are cut, with the API's own note at the
 * cut. */

import type {
  AssistantMessageRecord,
  AssistantToolCallRecord,
  MetaRecord,
  NormalizedRecord,
  ObservationRecord,
  ToolResultRecord,
  UserRecord,
} from "@seshi/model";

export const CLAUDE_COMPLIANCE_API = "claude-compliance-api" as const;
export const MESSAGE_LINE = "claude_compliance_message" as const;

/** Stands in for a message whose content the API cannot return. */
export const CONTENT_UNAVAILABLE =
  "[this message's content is not available from the Compliance API]";

type Json = Record<string, unknown>;

/** One block of a message's `content`. */
export interface ComplianceBlock {
  type: string;
  text?: string;
  truncated?: boolean;
  id?: string;
  name?: string;
  /** A `tool_use` block's input: JSON as a string (not valid JSON when cut). */
  input?: string;
  tool_use_id?: string;
  is_error?: boolean;
  content?: { type: string; text?: string }[];
}

/** One message as the messages endpoint returns it. */
export interface ComplianceMessage {
  id: string;
  role: string;
  created_at?: string;
  content: ComplianceBlock[];
  sent_by_user_id?: string | null;
  content_unavailable?: boolean;
}

/** One line of the log. */
export interface ComplianceLine {
  type: typeof MESSAGE_LINE;
  session_id: string;
  message: ComplianceMessage;
}

class ComplianceFormatError extends Error {
  constructor(
    readonly code: "invalid_input" | "missing_user_records" | "missing_assistant_records",
    message: string,
  ) {
    super(message);
    this.name = "ComplianceFormatError";
  }
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether a parsed line is a message line: what detection looks for. */
export function isMessageLine(row: Json): boolean {
  return (
    row.type === MESSAGE_LINE &&
    typeof row.session_id === "string" &&
    isObject(row.message) &&
    typeof row.message.id === "string"
  );
}

/** The line the poller appends for `message`. */
export function messageLine(sessionId: string, message: ComplianceMessage): string {
  const line: ComplianceLine = { type: MESSAGE_LINE, session_id: sessionId, message };
  return `${JSON.stringify(line)}\n`;
}

function parseLines(transcript: string): ComplianceLine[] {
  const lines: ComplianceLine[] = [];
  const raw = transcript.split("\n");
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i] as string;
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new ComplianceFormatError("invalid_input", `line ${i + 1} is not JSON`);
    }
    if (!isObject(value) || !isMessageLine(value)) {
      throw new ComplianceFormatError(
        "invalid_input",
        `line ${i + 1} is not a Compliance API message`,
      );
    }
    lines.push(value as unknown as ComplianceLine);
  }
  return lines;
}

/** A tool result's text: its text entries, one after another. */
export function resultText(block: ComplianceBlock): string {
  return (block.content ?? [])
    .map((entry) => (typeof entry.text === "string" ? entry.text : `[${entry.type} not shown]`))
    .join("\n");
}

/** A text block that only says the API did not return something (`[image content not shown]`,
 * `[system prompt content not shown]`): kept as an observation, not as what someone said, whether
 * or not the block says `truncated`. */
const PLACEHOLDER = /^\[[^\]\n]* not shown\]$/;

function messageRecords(message: ComplianceMessage, last: { at: string }): NormalizedRecord[] {
  if (typeof message.created_at === "string" && message.created_at > last.at) {
    last.at = message.created_at;
  }
  const timestamp = last.at;
  if (message.content_unavailable === true || !Array.isArray(message.content)) {
    return [{ role: "observation", content: CONTENT_UNAVAILABLE, timestamp } as ObservationRecord];
  }
  const records: NormalizedRecord[] = [];
  let words: string[] = [];
  const settle = () => {
    const content = words.join("\n\n");
    words = [];
    if (content === "") return;
    records.push(
      message.role === "assistant"
        ? ({ role: "assistant", content, timestamp } as AssistantMessageRecord)
        : ({ role: "user", content, timestamp } as UserRecord),
    );
  };
  for (const block of message.content) {
    if (!isObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      if (PLACEHOLDER.test(block.text.trim())) {
        settle();
        records.push({ role: "observation", content: block.text, timestamp } as ObservationRecord);
      } else words.push(block.text);
    } else if (block.type === "tool_use" && typeof block.id === "string") {
      settle();
      records.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: block.id,
            name: typeof block.name === "string" && block.name !== "" ? block.name : "tool",
            args: typeof block.input === "string" ? block.input : JSON.stringify(block.input ?? {}),
          },
        ],
        timestamp,
      } as AssistantToolCallRecord);
    } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
      settle();
      records.push({
        role: "tool",
        tool_call_id: block.tool_use_id,
        content: resultText(block),
        ok: block.is_error !== true,
        timestamp,
      } as ToolResultRecord);
    }
  }
  settle();
  return records;
}

/** The log's records: a meta record (for the whole log, not a chunk), then each message's text,
 * tool calls and tool results, in the API's order. */
export function normalizeCompliance(
  transcript: string,
  options: { partial?: boolean } = {},
): NormalizedRecord[] {
  const lines = parseLines(transcript);
  // A message without a time takes the one before it; one at the start of a chunk takes the
  // chunk's first time, so an appended chunk never dates a message before the stored log.
  const first = lines.find((l) => typeof l.message.created_at === "string")?.message.created_at;
  const last = { at: (first as string | undefined) ?? new Date(0).toISOString() };
  const records: NormalizedRecord[] = [];
  for (const line of lines) records.push(...messageRecords(line.message, last));
  if (!options.partial) {
    if (!records.some((r) => r.role === "user")) {
      throw new ComplianceFormatError("missing_user_records", "the session has no user message");
    }
    if (!records.some((r) => r.role === "assistant")) {
      throw new ComplianceFormatError("missing_assistant_records", "the session has no reply");
    }
    records.unshift({ role: "meta", source: CLAUDE_COMPLIANCE_API } as MetaRecord);
  }
  return records;
}
