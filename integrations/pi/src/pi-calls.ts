/** What each model call in a pi session file cost, which `@letta-ai/trajectory` drops.
 *
 * pi writes one `message` entry per model response, `{ type: "message", id, timestamp, message:
 * { role: "assistant", provider, model, responseModel?, responseId?, usage, stopReason,
 * errorMessage? } }`, so each assistant entry is one call, named by the entry's `id` (unique in
 * the file, the same whether the log arrives whole or in chunks). Its `usage` is pi's own, the
 * same shape for every provider: `input` leaves out the tokens read from (`cacheRead`) and
 * written to (`cacheWrite`, of which `cacheWrite1h` lasted an hour) the cache, as Anthropic's API
 * does, pi having taken them out of OpenAI-style counts itself; `reasoning` is part of `output`.
 * pi's own `cost` is its catalogue's estimate, so it is not kept. The model is the one the
 * provider says answered (`responseModel`), else the one pi asked for. A call's records are found
 * by time, as the library dates them: the entry's `timestamp`, else the message's (epoch ms). */

import type { CallSite, SourceCalls } from "@seshi/formats";
import type { JsonObject, LlmCall, TokenUsage } from "@seshi/model";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const USAGE_KEYS: readonly [string, keyof TokenUsage][] = [
  ["input", "input_tokens"],
  ["output", "output_tokens"],
  ["cacheRead", "cache_read_input_tokens"],
  ["cacheWrite", "cache_creation_input_tokens"],
  ["cacheWrite1h", "cache_creation_1h_input_tokens"],
  ["reasoning", "reasoning_tokens"],
  ["totalTokens", "total_tokens"],
];

/** pi's `usage` → token counts, without the 1-hour writes when there are none (pi writes 0 for
 * every Anthropic call). */
export function piUsage(value: unknown): TokenUsage | undefined {
  if (!isObject(value)) return undefined;
  const usage: TokenUsage = {};
  for (const [from, to] of USAGE_KEYS) {
    const n = value[from];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) usage[to] = n;
  }
  if (usage.cache_creation_1h_input_tokens === 0) delete usage.cache_creation_1h_input_tokens;
  return usage.input_tokens === undefined && usage.output_tokens === undefined ? undefined : usage;
}

export function piCalls(transcript: string): SourceCalls {
  const calls: LlmCall[] = [];
  const sites: CallSite[] = [];
  for (const line of transcript.split("\n")) {
    if (!line.includes('"assistant"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(row) || row.type !== "message" || !isObject(row.message)) continue;
    const message = row.message;
    const id = text(row.id);
    if (message.role !== "assistant" || id === undefined) continue;
    const model = text(message.responseModel) ?? text(message.model);
    const usage = piUsage(message.usage);
    if (!model && !usage) continue;
    const call: LlmCall = { id };
    if (model) call.model = model;
    const provider = text(message.provider);
    if (provider) call.provider = provider;
    if (usage) call.usage = usage;
    const stop = text(message.stopReason);
    if (stop) call.stop_reason = stop;
    const requestId = text(message.responseId);
    if (requestId) call.request_id = requestId;
    const error = text(message.errorMessage);
    if (error) call.error = error;
    calls.push(call);
    sites.push({ timestamp: text(row.timestamp) ?? message.timestamp, call: id });
  }
  return { calls, sites };
}
