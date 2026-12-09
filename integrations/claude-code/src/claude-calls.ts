/** What each model call in a Claude Code transcript cost, which `@letta-ai/trajectory` drops.
 *
 * Every assistant line carries the API response it is part of: `requestId`, and in `message`
 * the response `id`, the `model`, `stop_reason` and `usage` (input, output and cache tokens, and
 * in `usage.cache_creation` the cache writes by lifetime, of which the 1-hour ones are kept).
 * Claude Code writes one line per content block, so several lines can share one request; the
 * call is keyed by `requestId` (else the message id, else the line's uuid), and the last line's
 * usage and stop reason, the most complete, win. A speed other than the standard one that the
 * API served the call at (`usage.speed`: `fast` for fast mode) is kept as `parameters.speed`.
 * The transcript records no request times, only when each line was written. A call starts when
 * the line before its first one was written (the prompt or tool result it answers), or at its first
 * line when it has none before it, and ends at its last line.
 * Lines Claude Code makes up itself (model `<synthetic>`, such as an API error shown as a
 * reply) are no call. */

import { type CallSite, isoTimestamp, type SourceCalls } from "@seshi/formats";
import type { JsonObject, LlmCall, TokenUsage } from "@seshi/model";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const USAGE_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
] as const;

/** A Messages API `usage` object → its token counts. */
export function usageOf(value: unknown): TokenUsage | undefined {
  if (!isObject(value)) return undefined;
  const usage: TokenUsage = {};
  for (const key of USAGE_KEYS) {
    const n = value[key];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) usage[key] = n;
  }
  const byLifetime = value.cache_creation;
  const hour = isObject(byLifetime) ? byLifetime.ephemeral_1h_input_tokens : undefined;
  if (typeof hour === "number" && Number.isFinite(hour) && hour >= 0) {
    usage.cache_creation_1h_input_tokens = hour;
  }
  return Object.keys(usage).length > 0 ? usage : undefined;
}

export function claudeCodeCalls(transcript: string): SourceCalls {
  const calls = new Map<string, LlmCall>();
  const sites: CallSite[] = [];
  // When the last user or assistant line was written: what a new call answers.
  let before: string | null = null;
  for (const line of transcript.split("\n")) {
    if (!line.includes('"assistant"') && !line.includes('"user"')) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(row)) continue;
    const at = isoTimestamp(row.timestamp);
    const previous = before;
    if (at !== null && (row.type === "user" || row.type === "assistant")) before = at;
    if (row.type !== "assistant" || !isObject(row.message)) continue;
    const message = row.message;
    const model = text(message.model);
    if (model === "<synthetic>") continue;
    const requestId = text(row.requestId);
    const id = requestId ?? text(message.id) ?? text(row.uuid);
    if (id === undefined) continue;
    const call: LlmCall = calls.get(id) ?? { id };
    if (at !== null) {
      call.started_at ??= previous !== null && previous <= at ? previous : at;
      if (call.ended_at === undefined || at > call.ended_at) call.ended_at = at;
    }
    if (model) call.model = model;
    if (requestId) call.request_id = requestId;
    const stop = text(message.stop_reason);
    if (stop) call.stop_reason = stop;
    const usage = usageOf(message.usage);
    if (usage) call.usage = usage;
    // Fast mode (`speed: "fast"` on the request) is billed at a premium; the API says which
    // speed served the call in `usage.speed`. The standard speed is left unsaid, as it was before.
    // Like the usage, the last line that reports one wins.
    const speed = isObject(message.usage) ? text(message.usage.speed) : undefined;
    if (speed && speed !== "standard") call.parameters = { ...call.parameters, speed };
    else if (speed === "standard" && call.parameters?.speed !== undefined) {
      const { speed: _fast, ...rest } = call.parameters;
      if (Object.keys(rest).length > 0) call.parameters = rest;
      else delete call.parameters;
    }
    calls.set(id, call);
    sites.push({ timestamp: row.timestamp, call: id });
  }
  const known = [...calls.values()].filter((call) => call.model || call.usage);
  return { calls: known, sites };
}
