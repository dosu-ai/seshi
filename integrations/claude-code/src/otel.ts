/** Claude Code's own OpenTelemetry telemetry, read by the OTLP receiver: its traces
 * (`claude_code.*` spans, beta) and its events (`claude_code.*` log records, which the receiver
 * turns into spans with no duration). Shapes follow Claude Code's monitoring reference
 * (code.claude.com/docs/en/monitoring-usage); the trace schema is beta and can change.
 *
 * What makes a session out of them:
 * - The user's prompts: `claude_code.user_prompt` events, or the `user_prompt` of
 *   `claude_code.interaction` spans (with `OTEL_LOG_USER_PROMPTS=1`).
 * - Claude's replies: `claude_code.assistant_response` events (`OTEL_LOG_USER_PROMPTS=1` or
 *   `OTEL_LOG_ASSISTANT_RESPONSES=1`), or, fuller, `claude_code.api_response_body` events
 *   (`OTEL_LOG_RAW_API_BODIES=1`), which hold the tool calls as the model wrote them; or the
 *   `response.model_output` of `claude_code.llm_request` spans under detailed beta tracing.
 * - Tool calls: `claude_code.tool_result` events and `claude_code.tool` spans, with their
 *   arguments under `OTEL_LOG_TOOL_DETAILS=1` and their output (the spans' `tool.output`
 *   event) under `OTEL_LOG_TOOL_CONTENT=1`.
 * - Model requests (model, tokens, stop reason, duration, cost): `claude_code.api_request`
 *   events and `claude_code.llm_request` spans, joined to the reply by the request id.
 *
 * Sessions are Claude Code's own `session.id`. Request bodies (`api_request_body`) are not
 * read: each repeats the whole conversation and is cut at the content limit (60 KB by
 * default), so the newest messages are the ones lost; the events above say them once. */

import {
  Attributes,
  argsOf,
  isoFromNanos,
  jsonAttribute,
  messagesRecords,
  type SpanAttributeMapper,
  type SpanView,
} from "@seshi/formats";
import type { Claims, LlmCall, SpanContent, SpanPart, TokenUsage } from "@seshi/model";
import { usageOf as messagesUsage } from "./claude-calls";

const PREFIX = "claude_code.";
/** What Claude Code writes in place of content it does not export. */
const REDACTED = "<REDACTED>";

/** The span's or event's Claude Code name without the prefix (`user_prompt`, `llm_request`),
 * or undefined for anything else. */
export function claudeCodeKind(view: SpanView): string | undefined {
  const name = view.span.name;
  if (name.startsWith(PREFIX)) return name.slice(PREFIX.length);
  // Under Claude Code's own scope, a record may be named by the bare event (`eventName:
  // "user_prompt"`), or name none and carry `event.name`.
  if (!/claude[._-]?code/i.test(view.span.scope?.name ?? "")) return undefined;
  const event = view.attributes.string("event.name") ?? (name === "" ? undefined : name);
  return event?.replace(/^claude_code\./, "");
}

/** An attribute of the span or event, else of its resource (Claude Code sets the standard
 * attributes on each record; a collector may move them to the resource). */
const attr = (view: SpanView, key: string) =>
  view.attributes.string(key) ?? view.resource.string(key);

/** Content Claude Code exported: present, not the redaction marker. */
function exported(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "" || value === REDACTED) return undefined;
  return value;
}

function spanEvent(view: SpanView, name: string) {
  return (view.span.events ?? []).find((e) => e.name === name);
}

function eventText(view: SpanView, event: string, key: string): string | undefined {
  return exported(new Attributes(spanEvent(view, event)?.attributes).string(key));
}

/** The prompt an `interaction` span or a `user_prompt` event carries. */
function promptOf(view: SpanView, kind: string): string | undefined {
  const a = view.attributes;
  if (kind === "interaction")
    return exported(a.string("user_prompt")) ?? exported(a.string("new_context"));
  if (kind === "user_prompt")
    return exported(a.string("prompt")) ?? exported(a.string("prompt_text"));
  return undefined;
}

/** A tool's arguments: its serialized input when exported, else the details Claude Code
 * names on their own (the command, the file, the skill, the subagent). */
function toolArgs(view: SpanView): string | undefined {
  const a = view.attributes;
  const input = exported(a.string("tool_input"));
  if (input !== undefined) return argsOf(jsonAttribute(input));
  const details: Record<string, string> = {};
  for (const [key, as] of [
    ["full_command", "command"],
    ["file_path", "file_path"],
    ["skill_name", "skill"],
    ["subagent_type", "subagent_type"],
  ] as const) {
    const value = exported(a.string(key));
    if (value !== undefined) details[as] = value;
  }
  const parameters = exported(a.string("tool_parameters"));
  if (Object.keys(details).length === 0 && parameters !== undefined)
    return argsOf(jsonAttribute(parameters));
  return Object.keys(details).length > 0 ? JSON.stringify(details) : undefined;
}

/** What a tool returned, from the `tool.output` span event or (detailed tracing) the span's
 * `new_context`. */
function toolResult(view: SpanView): string | undefined {
  for (const key of ["output", "content", "diff"]) {
    const text = eventText(view, "tool.output", key);
    if (text !== undefined) return text;
  }
  return exported(view.attributes.string("new_context"));
}

function usageOf(view: SpanView): TokenUsage | undefined {
  const a = view.attributes;
  const usage: TokenUsage = {};
  const set = (key: keyof TokenUsage, value: number | undefined) => {
    if (value !== undefined) usage[key] = value;
  };
  set("input_tokens", a.count("input_tokens"));
  set("output_tokens", a.count("output_tokens"));
  set("cache_read_input_tokens", a.count("cache_read_tokens"));
  set("cache_creation_input_tokens", a.count("cache_creation_tokens"));
  const hour = a.count("cache_creation_1h_tokens");
  if (hour) usage.cache_creation_1h_input_tokens = hour;
  return Object.keys(usage).length > 0 ? withCacheInInput(usage) : undefined;
}

/** Claude Code counts input as Anthropic's API does, without the cache reads and writes; the
 * `otlp-genai` format counts them inside `input_tokens`, as the GenAI conventions do, and cost
 * is worked out that way (`inputHoldsCache`). So they are added in. */
function withCacheInInput(usage: TokenUsage): TokenUsage {
  if (usage.input_tokens === undefined) return usage;
  return {
    ...usage,
    input_tokens:
      usage.input_tokens +
      (usage.cache_read_input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0),
  };
}

/** Shift a part's start back by its duration: an event is logged when the thing ends. */
function lasted(part: SpanPart, ms: number | undefined): SpanPart {
  if (ms === undefined || ms <= 0 || !part.start_unix_nano) return part;
  const end = BigInt(part.start_unix_nano);
  const start = end - BigInt(Math.round(ms * 1_000_000));
  if (start <= 0n) return part;
  return {
    ...part,
    started_at: isoFromNanos(start.toString()) ?? part.started_at,
    start_unix_nano: start.toString(),
    ended_at: part.ended_at ?? part.started_at,
    end_unix_nano: part.end_unix_nano ?? part.start_unix_nano,
  };
}

/** The model request a `llm_request` span or an `api_request` / `api_error` event reports. */
function callOf(view: SpanView, part: SpanPart): LlmCall {
  const a = view.attributes;
  const call: LlmCall = { ...(part.llm_call ?? { id: view.span.spanId }) };
  const model = a.first("model", "gen_ai.request.model");
  if (model) call.model = model;
  call.provider ??= "anthropic";
  call.started_at = part.started_at;
  if (part.ended_at) call.ended_at = part.ended_at;
  const ms = a.number("duration_ms");
  if (ms !== undefined) call.duration_ms = ms;
  const usage = usageOf(view);
  if (usage) call.usage = usage;
  const stop = a.string("stop_reason");
  if (stop) call.stop_reason = stop;
  const request = a.first("request_id", "gen_ai.response.id");
  if (request) call.request_id = request;
  const cost = a.number("cost_usd");
  if (cost !== undefined) call.cost_usd = cost;
  const error = a.string("error") ?? a.string("error_class");
  if (error && (a.boolean("success") === false || claudeCodeKind(view) === "api_error"))
    call.error = error;
  const parameters: NonNullable<LlmCall["parameters"]> = { ...call.parameters };
  for (const key of ["speed", "effort", "query_source"] as const) {
    const value = a.string(key);
    if (value) parameters[key] = value;
  }
  // Claude Code says "normal" for what pricing calls "standard".
  if (parameters.speed === "normal") parameters.speed = "standard";
  if (Object.keys(parameters).length > 0) call.parameters = parameters;
  return call;
}

/** A Messages API response body → its assistant records (thinking is redacted in the body, so
 * reasoning records are left out) and what the call says. */
function responseBody(view: SpanView, timestamp: string) {
  const body = jsonAttribute(view.attributes.get("body") ?? undefined);
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const response = body as {
    content?: unknown;
    usage?: Record<string, unknown>;
    stop_reason?: unknown;
    model?: unknown;
  };
  if (!Array.isArray(response.content)) return undefined;
  const records = messagesRecords([{ role: "assistant", content: response.content }], {
    timestamp,
    idPrefix: `${view.span.spanId}:out`,
  }).filter((r) => r.role !== "reasoning");
  const usage = messagesUsage(response.usage);
  return {
    records,
    usage: usage ? withCacheInInput(usage) : undefined,
    stop: typeof response.stop_reason === "string" ? response.stop_reason : undefined,
    model: typeof response.model === "string" ? response.model : undefined,
  };
}

function hasContent(view: SpanView, kind: string | undefined = claudeCodeKind(view)): boolean {
  if (kind === undefined) return false;
  const a = view.attributes;
  switch (kind) {
    case "interaction":
    case "user_prompt":
      return promptOf(view, kind) !== undefined;
    case "assistant_response":
      return exported(a.string("response")) !== undefined;
    case "api_response_body":
      // A body cut at the content limit no longer parses, and says nothing.
      return responseBody(view, view.span.startTimeUnixNano) !== undefined;
    case "llm_request":
      return exported(a.string("response.model_output")) !== undefined;
    case "tool":
    case "tool_result":
      // The serialized input is checked as it is, without parsing it.
      return (
        exported(a.string("tool_input")) !== undefined ||
        toolArgs(view) !== undefined ||
        toolResult(view) !== undefined
      );
    default:
      return false;
  }
}

export const claudeCodeAttributes: SpanAttributeMapper = {
  name: "claude-code",

  sessionKey(view) {
    if (claudeCodeKind(view) === undefined) return undefined;
    return attr(view, "session.id") ?? attr(view, "ccr.session.id");
  },

  // The prompt is on one record and the reply on another, exported every few seconds: a batch
  // of tool events or request spans alone says nothing about content (`unknown`). A redacted
  // reply (or, in traces, a redacted interaction) says no content flag is set. A redacted
  // prompt alone does not: replies or bodies may still be exported
  // (`OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`), in this batch or the next.
  content(view): SpanContent | undefined {
    const kind = claudeCodeKind(view);
    if (kind === undefined) return undefined;
    if (hasContent(view, kind)) return "present";
    const a = view.attributes;
    if (kind === "interaction" && a.string("user_prompt") === REDACTED) return "withheld";
    if (kind === "assistant_response" && a.string("response") === REDACTED) return "withheld";
    return "unknown";
  },

  claims(view): Claims | undefined {
    if (claudeCodeKind(view) === undefined) return undefined;
    const claims: Claims = {};
    const ids: Record<string, string> = {};
    // The same id the hook capture records (`oauthAccount.accountUuid`).
    const account = attr(view, "user.account_uuid");
    if (account) ids.anthropic = account;
    const org = attr(view, "organization.id");
    if (org) ids["anthropic-org"] = org;
    if (Object.keys(ids).length > 0) claims.account_ids = ids;
    const email = attr(view, "user.email");
    if (email) claims.email = email;
    return Object.keys(claims).length > 0 ? claims : undefined;
  },

  refine(part: SpanPart, view: SpanView): SpanPart {
    const kind = claudeCodeKind(view);
    if (kind === undefined) return part;
    const a = view.attributes;
    let out: SpanPart = { ...part };
    const agent = a.string("agent_id");
    if (agent) out.thread = agent;
    const version =
      attr(view, "app.version") ??
      (view.resource.string("service.name") === "claude-code"
        ? view.resource.string("service.version")
        : undefined);
    const at = out.ended_at ?? out.started_at;
    switch (kind) {
      case "interaction":
      case "user_prompt": {
        const prompt = promptOf(view, kind);
        if (prompt !== undefined) {
          out.input = [{ role: "user", content: prompt, timestamp: out.started_at }];
          // A typed prompt is a new message; context an interaction adds may repeat.
          if (kind === "user_prompt" || exported(a.string("user_prompt")) !== undefined)
            out.input_event = kind;
        }
        break;
      }
      case "assistant_response": {
        const text = exported(a.string("response"));
        if (text !== undefined) out.output = [{ role: "assistant", content: text, timestamp: at }];
        // A reply written with a tool shares its request id with the response's text.
        const request = a.string("request_id");
        if (request && !a.has("tool_use_id")) {
          out.response_id = request;
          out.llm_call = callOf(view, out);
        }
        break;
      }
      case "api_request":
      case "api_error": {
        out = lasted(out, a.number("duration_ms"));
        out.llm_call = callOf(view, out);
        const request = a.string("request_id");
        if (request) out.response_id = request;
        if (kind === "api_error") out.status = "error";
        break;
      }
      case "llm_request": {
        out.operation = "chat";
        out.llm_call = callOf(view, out);
        // Joined to the request's events by its id, whether or not gen_ai.response.id is set.
        const request = a.string("request_id");
        if (request) out.response_id ??= request;
        const text = exported(a.string("response.model_output"));
        if (text !== undefined) out.output = [{ role: "assistant", content: text, timestamp: at }];
        break;
      }
      case "api_response_body": {
        const body = responseBody(view, at);
        const request = a.string("request_id");
        if (body && body.records.length > 0) out.output = body.records;
        if (request) out.response_id = request;
        const call = callOf(view, out);
        if (body?.usage) call.usage = body.usage;
        if (body?.stop) call.stop_reason = body.stop;
        if (body?.model && !call.model) call.model = body.model;
        out.llm_call = call;
        break;
      }
      case "tool":
      case "tool_result":
      case "tool.execution": {
        if (kind === "tool_result") out = lasted(out, a.number("duration_ms"));
        out.operation = "execute_tool";
        const id = a.first("tool_use_id", "gen_ai.tool.call.id");
        const name = kind === "tool.execution" ? "" : (a.string("tool_name") ?? "");
        const tool: NonNullable<SpanPart["tool"]> = { name };
        if (id) tool.call_id = id;
        const args = kind === "tool.execution" ? undefined : toolArgs(view);
        if (args !== undefined) tool.args = args;
        const result = kind === "tool" ? toolResult(view) : undefined;
        if (result !== undefined) tool.result = result;
        const failed = a.boolean("success") === false || view.span.status?.code === 2;
        if (failed) {
          tool.ok = false;
          const error = exported(a.string("error"));
          if (error !== undefined && tool.result === undefined) tool.result = error;
        }
        out.tool = tool;
        break;
      }
      default:
        break;
    }
    const model = a.first("model", "gen_ai.request.model");
    if ((model || version) && (out.input || out.output || out.llm_call)) {
      out.meta = {
        ...out.meta,
        ...(model ? { model } : {}),
        ...(version ? { agent_version: version } : {}),
      };
    }
    return out;
  },
};
