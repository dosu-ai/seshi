/** LLM calls in Cursor sessions, from the usage lines the uploaded file carries (`./usage`): one
 * call per turn, named by the turn's assistant and reasoning records. A usage line belongs to the
 * turn of the last prompt before it; in a chunk, one before any prompt belongs to the turn the
 * chunk starts in. */

import { asTranscript } from "@seshi/formats";
import { isJsonObject as isObject } from "@seshi/kit";
import type { LlmCall, NormalizedRecord, NormalizedTranscript, TokenUsage } from "@seshi/model";
import { findPrices } from "@seshi/model/pricing";
import { USAGE_FIELDS, USAGE_LINE, usageOf } from "./usage";

type Json = Record<string, unknown>;

interface UsageRow {
  /** How many prompts come before it in the transcript (or chunk). */
  prompts: number;
  row: Json;
}

/** The transcript's usage lines, each with the number of prompts before it, and how many prompts
 * it has. A prompt is a user line that is not a tool's result (`./results` adds those as user
 * lines). */
function usageRows(transcript: string): { rows: UsageRow[]; prompts: number } {
  const rows: UsageRow[] = [];
  let prompts = 0;
  if (!transcript.includes(USAGE_LINE)) return { rows, prompts };
  for (const line of transcript.split("\n")) {
    // Only usage lines and user lines count: the rest are not parsed.
    if (!line.includes(USAGE_LINE) && !line.includes('"user"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(row)) continue;
    if (row.type === USAGE_LINE) rows.push({ prompts, row });
    else if (row.role === "user" && !isResult(row)) prompts++;
  }
  return { rows, prompts };
}

function isResult(row: Json): boolean {
  const content = isObject(row.message) ? row.message.content : undefined;
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((block) => isObject(block) && block.type === "tool_result")
  );
}

/** The efforts Cursor puts at the end of a model's name (`claude-opus-5-5-medium`). */
const EFFORT = /-(none|minimal|low|medium|high|xhigh|max)$/;

/** Cursor's name for a model as the price table names it, with the effort its name carries as a
 * parameter, when the name without its effort (and `-thinking`) is a model the table prices.
 * Otherwise the name as Cursor gives it (`auto` is not one model). */
export function cursorModel(name: string): { model: string; effort?: string } {
  if (findPrices(name)) return { model: name };
  // `-thinking` can come before the effort or after it (`claude-4.5-opus-high-thinking`).
  const plain = name.replace(/-thinking$/, "");
  const effort = EFFORT.exec(plain)?.[1];
  const bare = plain.replace(EFFORT, "").replace(/-thinking$/, "");
  if (bare !== name && findPrices(bare)) return { model: bare, ...(effort ? { effort } : {}) };
  return { model: name };
}

/** Each of Cursor's counts under the name `TokenUsage` gives it. */
const TOKEN_NAMES = {
  input_tokens: "input_tokens",
  output_tokens: "output_tokens",
  cache_read_tokens: "cache_read_input_tokens",
  cache_write_tokens: "cache_creation_input_tokens",
} as const satisfies Record<(typeof USAGE_FIELDS)[number], keyof TokenUsage>;

function callOf(id: string, rows: readonly Json[]): LlmCall {
  const call: LlmCall = { id };
  const named = rows.map((r) => r.model).find((m) => typeof m === "string" && m !== "");
  if (typeof named === "string") {
    const { model, effort } = cursorModel(named);
    call.model = model;
    if (effort) call.parameters = { reasoning_effort: effort };
  }
  // A turn Cursor ran more than one generation for (a `stop` hook's follow-up) adds them up. As
  // Cursor counts it: the cache reads and writes are in `input_tokens`.
  const usage: TokenUsage = {};
  for (const row of rows) {
    const counts = usageOf(row) ?? {};
    for (const field of USAGE_FIELDS) {
      const n = counts[field];
      if (n !== undefined) usage[TOKEN_NAMES[field]] = (usage[TOKEN_NAMES[field]] ?? 0) + n;
    }
  }
  // The cache is in the input already, so the total is not the sum of every count.
  if (usage.input_tokens !== undefined || usage.output_tokens !== undefined) {
    usage.total_tokens = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0);
  }
  call.usage = usage;
  // When the turn's last generation ended.
  let ended: { at: string; ms: number } | undefined;
  for (const { at } of rows) {
    const ms = typeof at === "string" ? Date.parse(at) : Number.NaN;
    if (!Number.isNaN(ms) && (!ended || ms > ended.ms)) ended = { at: at as string, ms };
  }
  if (ended) call.ended_at = ended.at;
  return call;
}

/** `result` with each turn that has a usage line naming its call, and the calls. Records are left
 * as they are when the user records do not line up one for one with the transcript's prompts. */
export function withCursorUsage(
  result: NormalizedRecord[] | NormalizedTranscript,
  transcript: string,
): NormalizedRecord[] | NormalizedTranscript {
  const { rows, prompts } = usageRows(transcript);
  if (rows.length === 0) return result;
  const out = asTranscript(result);
  const users = out.records.flatMap((r, i) => (r.role === "user" ? [i] : []));
  if (users.length !== prompts) return result;
  const byTurn = new Map<number, Json[]>();
  for (const { prompts: turn, row } of rows) {
    const list = byTurn.get(turn) ?? [];
    list.push(row);
    byTurn.set(turn, list);
  }
  const records = [...out.records];
  const calls: LlmCall[] = [];
  for (const [turn, turnRows] of byTurn) {
    const from = turn === 0 ? 0 : (users[turn - 1] as number) + 1;
    const to = users[turn] ?? records.length;
    const first = turnRows[0] as Json;
    const id =
      typeof first.generation_id === "string" && first.generation_id !== ""
        ? first.generation_id
        : // Unique across the session's chunks: when the hook kept it.
          `cursor-usage-${typeof first.at === "string" ? first.at : `turn-${turn}`}`;
    let named = false;
    for (let i = from; i < to; i++) {
      const record = records[i] as NormalizedRecord;
      if (record.role !== "assistant" && record.role !== "reasoning") continue;
      records[i] = { ...record, llm_call: id } as unknown as NormalizedRecord;
      named = true;
    }
    if (named) calls.push(callOf(id, turnRows));
  }
  if (calls.length === 0) return result;
  return { ...out, records, llm_calls: [...(out.llm_calls ?? []), ...calls] };
}
