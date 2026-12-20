/** LLM calls in Cursor sessions, from the usage lines the uploaded file carries (`./usage`): one
 * call per turn, named by the turn's assistant and reasoning records. A usage line belongs to the
 * turn of the last prompt before it; in a chunk, one before any prompt belongs to the turn the
 * chunk starts in. */

import type { LlmCall, NormalizedRecord, NormalizedTranscript } from "@seshi/model";
import { findPrices } from "@seshi/model/pricing";
import { USAGE_LINE, usageOf } from "./usage";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface UsageRow {
  /** How many prompts come before it in the transcript (or chunk). */
  prompts: number;
  row: Json;
}

/** The transcript's usage lines, each with the number of prompts before it. A prompt is a user
 * line that is not a tool's result (`./results` adds those as user lines). */
function usageRows(transcript: string): UsageRow[] {
  if (!transcript.includes(USAGE_LINE)) return [];
  const rows: UsageRow[] = [];
  let prompts = 0;
  for (const line of transcript.split("\n")) {
    if (line.trim() === "") continue;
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
  return rows;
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
  const effort = EFFORT.exec(name)?.[1];
  const bare = name.replace(EFFORT, "").replace(/-thinking$/, "");
  if (bare !== name && findPrices(bare)) return { model: bare, ...(effort ? { effort } : {}) };
  return { model: name };
}

function callOf(id: string, rows: readonly Json[]): LlmCall {
  const call: LlmCall = { id };
  const named = rows.map((r) => r.model).find((m) => typeof m === "string" && m !== "");
  if (typeof named === "string") {
    const { model, effort } = cursorModel(named);
    call.model = model;
    if (effort) call.parameters = { reasoning_effort: effort };
  }
  // A turn Cursor ran more than one generation for (a `stop` hook's follow-up) adds them up.
  const sum = (field: string) => {
    let total: number | undefined;
    for (const row of rows) {
      const n = usageOf(row)?.[field as "input_tokens"];
      if (n !== undefined) total = (total ?? 0) + n;
    }
    return total;
  };
  const input = sum("input_tokens");
  const output = sum("output_tokens");
  const read = sum("cache_read_tokens");
  const write = sum("cache_write_tokens");
  call.usage = {
    // As Cursor counts it: the cache reads and writes are in `input_tokens`.
    ...(input !== undefined ? { input_tokens: input } : {}),
    ...(output !== undefined ? { output_tokens: output } : {}),
    ...(read !== undefined ? { cache_read_input_tokens: read } : {}),
    ...(write !== undefined ? { cache_creation_input_tokens: write } : {}),
  };
  // When the turn's last generation ended.
  const ends = rows
    .map((r) => r.at)
    .filter((a): a is string => typeof a === "string" && !Number.isNaN(Date.parse(a)));
  const at = ends.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
  if (at) call.ended_at = at;
  return call;
}

/** `result` with each turn that has a usage line naming its call, and the calls. Records are left
 * as they are when the user records do not line up one for one with the transcript's prompts. */
export function withCursorUsage(
  result: NormalizedRecord[] | NormalizedTranscript,
  transcript: string,
): NormalizedRecord[] | NormalizedTranscript {
  const rows = usageRows(transcript);
  if (rows.length === 0) return result;
  const out: NormalizedTranscript = Array.isArray(result) ? { records: result } : result;
  const users = out.records.flatMap((r, i) => (r.role === "user" ? [i] : []));
  const prompts = transcript.split("\n").filter((line) => {
    if (!line.includes('"user"')) return false;
    try {
      const row = JSON.parse(line) as unknown;
      return isObject(row) && row.role === "user" && !isResult(row);
    } catch {
      return false;
    }
  }).length;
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
