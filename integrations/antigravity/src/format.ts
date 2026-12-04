/** Antigravity's step log (`brain/<conversation>/.system_generated/logs/transcript.jsonl`), as
 * the agy CLI 1.5 writes it: one JSON object per step, appended as the conversation goes. */

import type {
  AssistantMessageRecord,
  AssistantToolCallRecord,
  LlmCall,
  MetaRecord,
  NormalizedRecord,
  NormalizedTranscript,
  ObservationRecord,
  SystemRecord,
  ToolResultRecord,
  UserRecord,
} from "@seshi/model";

export const ANTIGRAVITY = "antigravity";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A step of the log: `{ step_index, source, type, status, created_at, … }`. */
export function isAntigravityStep(row: Json): boolean {
  return (
    typeof row.step_index === "number" &&
    typeof row.type === "string" &&
    typeof row.source === "string" &&
    typeof row.status === "string"
  );
}

export class AntigravityFormatError extends Error {
  constructor(
    readonly code: "missing_user_records" | "missing_assistant_records",
    message: string,
  ) {
    super(message);
    this.name = "AntigravityFormatError";
  }
}

function steps(transcript: string): Json[] {
  const out: Json[] = [];
  for (const line of transcript.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const row: unknown = JSON.parse(line);
      if (isObject(row) && isAntigravityStep(row)) out.push(row);
    } catch {
      // A line still being written.
    }
  }
  return out;
}

/** The person's words: what `<USER_REQUEST>` holds; agy adds its own blocks around it. */
function request(content: string): string {
  const match = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
  return match ? (match[1] as string) : content;
}

/** A tool's output, without the `Created At:`/`Completed At:` lines agy puts first. */
function output(content: string): string {
  const lines = content.split("\n");
  let start = 0;
  while (start < lines.length && /^(Created|Completed) At: /.test(lines[start] as string)) start++;
  return lines.slice(start).join("\n").trim();
}

/** A call's arguments as JSON. The log writes each value as JSON text again (`"\"/path\""`). */
function argsText(args: unknown): string {
  if (!isObject(args)) return "{}";
  const out: Json = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value !== "string") {
      out[key] = value;
      continue;
    }
    try {
      out[key] = JSON.parse(value);
    } catch {
      out[key] = value;
    }
  }
  return JSON.stringify(out);
}

/** The id of a call's result. A turn's calls are answered by the steps right after it, in order,
 * so the call at position `k` of the turn at step `p` is answered by step `p + 1 + k`: naming
 * both by that step pairs them, chunk boundaries or not. */
const resultId = (step: number) => `step-${step}`;

/** A step's status that means it failed for good; `RUNNING` (a background command, which
 * reports later) is not one. */
const failed = (status: unknown) =>
  typeof status === "string" && /ERROR|FAIL|CANCEL|ABORT/i.test(status);

/** The conversation that sent a system message (`sender=<id>` in it): a subagent's report, or
 * agy itself (`sender=system`). */
function sender(content: string): string | undefined {
  const match = /\bsender=([0-9a-f]{8}-[0-9a-f-]{27,})\b/i.exec(content);
  return match?.[1];
}

/** The subagent a tool's result says it started (`Created the following subagent: {…}`). */
function startedSubagent(content: string): string | undefined {
  if (!content.includes("Created the following subagent")) return undefined;
  return /"conversationId":\s*"([^"]+)"/.exec(content)?.[1];
}

interface Context {
  calls: LlmCall[];
  /** The call that started each subagent, by its conversation. */
  subagents: Map<string, string>;
}

function stepRecords(step: Json, context: Context): NormalizedRecord[] {
  const { calls } = context;
  const index = step.step_index as number;
  const timestamp = text(step.created_at) ?? "";
  const content = text(step.content) ?? "";
  switch (step.type) {
    case "USER_INPUT":
      return [{ role: "user", content: request(content), timestamp } as UserRecord];
    case "SYSTEM_MESSAGE": {
      // A subagent's log opens with its parent's instruction: its user turn, not the person's.
      if (index === 0) return [{ role: "user", content, timestamp, synthetic: true } as UserRecord];
      // A subagent's report is what the call that started it came back with: a tool's output,
      // redacted as one. Its call, when this piece of the log has it; else a result of its own.
      const from = sender(content);
      if (from) {
        const call = context.subagents.get(from) ?? resultId(index);
        return [{ role: "tool", tool_call_id: call, content, timestamp } as ToolResultRecord];
      }
      return [{ role: "system", content, timestamp } as SystemRecord];
    }
    case "GENERIC": {
      const result = { role: "tool", tool_call_id: resultId(index), content: output(content) };
      const child = startedSubagent(content);
      if (child) context.subagents.set(child, resultId(index));
      return [
        { ...result, ...(failed(step.status) ? { ok: false } : {}), timestamp } as ToolResultRecord,
      ];
    }
    case "PLANNER_RESPONSE": {
      const call = `call-${index}`;
      const model = text(step.model);
      calls.push({
        id: call,
        ...(model ? { model } : {}),
        ...(timestamp ? { started_at: timestamp } : {}),
        usage: {
          ...(typeof step.input_tokens === "number" ? { input_tokens: step.input_tokens } : {}),
          ...(typeof step.output_tokens === "number" ? { output_tokens: step.output_tokens } : {}),
          ...(typeof step.cache_read_tokens === "number"
            ? { cache_read_input_tokens: step.cache_read_tokens }
            : {}),
        },
      });
      const records: NormalizedRecord[] = [];
      if (content !== "") {
        records.push({
          role: "assistant",
          content,
          timestamp,
          llm_call: call,
        } as AssistantMessageRecord);
      }
      const requested = Array.isArray(step.tool_calls) ? step.tool_calls.filter(isObject) : [];
      if (requested.length > 0) {
        records.push({
          role: "assistant",
          content: null,
          tool_calls: requested.map((c, k) => ({
            id: resultId(index + 1 + k),
            name: text(c.name) || "tool",
            args: argsText(c.args),
          })),
          timestamp,
          llm_call: call,
        } as AssistantToolCallRecord);
      }
      return records;
    }
    default:
      return content === ""
        ? []
        : [{ role: "observation", content, timestamp } as ObservationRecord];
  }
}

/** The log's records and the model calls that wrote them: a meta record (for the whole log, not
 * a chunk), the person's prompts, the agent's words and tool calls with their results, and what
 * agy injected (system messages). */
export function normalizeAntigravity(
  transcript: string,
  options: { partial?: boolean } = {},
): NormalizedTranscript {
  const records: NormalizedRecord[] = [];
  const calls: LlmCall[] = [];
  const context: Context = { calls, subagents: new Map() };
  for (const step of steps(transcript)) records.push(...stepRecords(step, context));
  const used = new Set(records.map((r) => (r as { llm_call?: string }).llm_call));
  const llm_calls = calls.filter((c) => used.has(c.id));
  if (!options.partial) {
    if (!records.some((r) => r.role === "user")) {
      throw new AntigravityFormatError("missing_user_records", "the log has no prompt yet");
    }
    if (!records.some((r) => r.role === "assistant")) {
      throw new AntigravityFormatError("missing_assistant_records", "the log has no answer yet");
    }
    const meta: MetaRecord = { role: "meta", source: ANTIGRAVITY };
    const model = llm_calls.find((c) => c.model)?.model;
    if (model) meta.model = model;
    records.unshift(meta);
  }
  return { records, ...(llm_calls.length > 0 ? { llm_calls } : {}) };
}
