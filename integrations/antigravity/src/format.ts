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

/** The id of a call's result: the step that answers it. A turn's calls are answered by the result
 * steps after it, in order, so the call at position `k` of the turn at step `p` is answered by
 * the `k`-th result after `p`. Another step can come between (a notice, an approval): the
 * results are counted past it. */
const resultId = (step: number) => `step-${step}`;

/** The id of a call no result answers (its turn cut short by the next one): of its own turn,
 * so it is the same whether the log is read whole or in pieces, and never another call's. */
const unansweredId = (turn: number, k: number) => `step-${turn}-unanswered-${k}`;

/** The id of a call that started a subagent, of the result saying so, and of the subagent's
 * report: its conversation, which the result and the report both name. The report can come many
 * pieces of the log later; named by the conversation, it is paired with its call in any of them. */
const subagentId = (conversation: string) => `subagent-${conversation}`;

/** The steps that answer the `count` calls of `rows[at]`, as `resultId` says: fewer when the
 * next turn comes first. */
function answeringSteps(rows: Json[], at: number, count: number): number[] {
  const out: number[] = [];
  for (let j = at + 1; j < rows.length && out.length < count; j++) {
    const row = rows[j] as Json;
    if (row.type === "PLANNER_RESPONSE" || row.type === "USER_INPUT") break;
    if (row.type === "GENERIC") out.push(row.step_index as number);
  }
  return out;
}

/** The part of `text`, whole lines of a step log past what was sent, that one upload may take:
 * up to where no call waits for its answers, or to just before the next model or user step,
 * where `answeringSteps` stops pairing: the last such place, or with `first` the first. Cut between a call and its answers, a piece would name
 * them by guess, and a notice at the start of the next piece makes the guess wrong. */
export function antigravityChunk(text: string, first = false): string {
  let safe = 0;
  let pending = 0;
  let at = 0;
  for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", at)) {
    let row: unknown;
    try {
      row = JSON.parse(text.slice(at, end));
    } catch {
      row = undefined;
    }
    const step = isObject(row) ? row : {};
    if (step.type === "PLANNER_RESPONSE" || step.type === "USER_INPUT") {
      safe = at;
      if (first && safe > 0) break;
      pending = Array.isArray(step.tool_calls) ? step.tool_calls.length : 0;
    } else if (step.type === "GENERIC" && pending > 0) {
      pending--;
    }
    at = end + 1;
    if (pending === 0) safe = at;
    if (first && safe > 0) break;
  }
  return text.slice(0, safe);
}

/** A step's status that means it failed for good; `RUNNING` (a background command, which
 * reports later) is not one. */
const failed = (status: unknown) =>
  typeof status === "string" && /ERROR|FAIL|CANCEL|ABORT/i.test(status);

/** The conversation that sent a system message (`sender=<id>` in it): a subagent's report, or
 * a subagent's opening instruction from its parent; none from agy itself (`sender=system`). */
export function messageSender(content: string): string | undefined {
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
  /** The ids of each turn's calls, by the step that made them. */
  answers: Map<number, string[]>;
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
      const from = messageSender(content);
      // A subagent's log opens with its parent's instruction (sent by the parent): its user turn,
      // not the person's. A notice from agy itself stays a system message.
      if (index === 0 && from) {
        return [{ role: "user", content, timestamp, synthetic: true } as UserRecord];
      }
      // A subagent's report is what the call that started it came back with: a tool's output,
      // redacted as one.
      if (from) {
        return [
          { role: "tool", tool_call_id: subagentId(from), content, timestamp } as ToolResultRecord,
        ];
      }
      return [{ role: "system", content, timestamp } as SystemRecord];
    }
    case "GENERIC": {
      const child = startedSubagent(content);
      const id = child ? subagentId(child) : resultId(index);
      const result = { role: "tool", tool_call_id: id, content: output(content) };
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
            id: context.answers.get(index)?.[k] ?? unansweredId(index, k),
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
  const rows = steps(transcript);
  const byStep = new Map(rows.map((row) => [row.step_index as number, row]));
  /** The id of the call answered at `step`: by the subagent it started, when it started one. */
  const answeredAt = (step: number) => {
    const row = byStep.get(step);
    const child = row?.type === "GENERIC" ? startedSubagent(text(row.content) ?? "") : undefined;
    return child ? subagentId(child) : resultId(step);
  };
  const answers = new Map<number, string[]>();
  rows.forEach((row, at) => {
    const requested = Array.isArray(row.tool_calls) ? row.tool_calls.length : 0;
    if (row.type === "PLANNER_RESPONSE" && requested > 0) {
      const turn = row.step_index as number;
      const answered = answeringSteps(rows, at, requested).map(answeredAt);
      answers.set(
        turn,
        Array.from({ length: requested }, (_, k) => answered[k] ?? unansweredId(turn, k)),
      );
    }
  });
  const context: Context = { calls, answers };
  for (const step of rows) records.push(...stepRecords(step, context));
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
