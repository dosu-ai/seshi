/** Devin CLI's OpenTelemetry events, read into `otlp-genai` sessions. Devin exports them as OTLP
 * logs, no traces, once the `otel` block in its config is enabled (or a team's
 * `otel_export_configs`); each record becomes a span in the receiver. They are Claude Code's
 * events without the `claude_code.` prefix, under Devin's own scope:
 *
 * - The user's prompts: `user_prompt` events.
 * - Devin's replies: `assistant_response` events, with the model's reasoning beside the text.
 * - Tool calls: `tool_result` events, with the call's input and output; a call the user
 *   rejected has only its `tool_decision`.
 * - Model requests (model, tokens, duration): `api_request` events.
 *
 * A subagent's events carry its `devin.agent_id` and share the session. Devin logs content by
 * default; `disable_user_prompt_logging` and `disable_tool_logging` leave the texts out and keep
 * their lengths. Sessions are Devin's own `session.id`. */

import {
  argsOf,
  jsonAttribute,
  lasted,
  type SpanAttributeMapper,
  type SpanView,
} from "@seshi/formats";
import type {
  Claims,
  LlmCall,
  SpanAttributes,
  SpanContent,
  SpanPart,
  TokenUsage,
} from "@seshi/model";

/** Devin's event scope (`ai.devin.local.events`). */
const SCOPE = /(^|\.)devin(\.|$)/i;

/** The Devin event a record is (`user_prompt`, `session_start`), or undefined for anything
 * else. */
export function devinKind(view: SpanView): string | undefined {
  if (!SCOPE.test(view.span.scope?.name ?? "")) return undefined;
  const event = view.attributes.string("event.name") ?? view.span.name;
  return event === "" ? undefined : event;
}

/** The subagent an event is from, or undefined for the main agent. */
const agentOf = (view: SpanView) => view.attributes.string("devin.agent_id");

/** Devin logs a request's reply as the next event of the session, and the two share no id: the
 * request names the event after it, the reply itself, so the assembler joins them. Subagents'
 * events interleave with the main agent's, so the key names the agent too. */
function replyKey(view: SpanView, offset: number): string | undefined {
  const session = attr(view, "session.id");
  const sequence = view.attributes.count("event.sequence");
  if (!session || sequence === undefined) return undefined;
  return `${session}#${agentOf(view) ?? "root"}#${sequence + offset}`;
}

const attr = (view: SpanView, key: string) =>
  view.attributes.string(key) ?? view.resource.string(key);

function text(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

function usageOf(a: SpanAttributes): TokenUsage | undefined {
  const input = a.count("usage.input_tokens");
  const output = a.count("usage.output_tokens");
  const cached = a.count("usage.cached_input_tokens");
  const usage: TokenUsage = {};
  // Devin counts input without the cached part; the GenAI conventions count it inside.
  if (input !== undefined) usage.input_tokens = input + (cached ?? 0);
  if (output !== undefined) usage.output_tokens = output;
  if (cached !== undefined) usage.cache_read_input_tokens = cached;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function callOf(view: SpanView, part: SpanPart): LlmCall {
  const a = view.attributes;
  const call: LlmCall = { id: view.span.spanId, started_at: part.started_at };
  const model = a.string("model");
  if (model) call.model = model;
  if (part.ended_at) call.ended_at = part.ended_at;
  const ms = a.number("duration_ms");
  if (ms !== undefined) call.duration_ms = ms;
  const usage = usageOf(a);
  if (usage) call.usage = usage;
  const request = a.string("request_id");
  if (request) call.request_id = request;
  return call;
}

/** A tool call the user (or a rule) rejected: it never runs, so no `tool_result` follows.
 * Matched by name: any other decision, however Devin words an approval, is a call that ran. */
const rejected = (view: SpanView) =>
  /^(reject|den)/i.test(view.attributes.string("decision") ?? "");

function hasContent(view: SpanView, kind: string): boolean {
  const a = view.attributes;
  switch (kind) {
    case "user_prompt":
      return text(a.string("prompt")) !== undefined;
    case "assistant_response":
      return text(a.string("response")) !== undefined || text(a.string("reasoning")) !== undefined;
    case "tool_result":
      return (
        text(a.string("tool_input")) !== undefined || text(a.string("tool_output")) !== undefined
      );
    case "tool_decision":
      return rejected(view) && text(a.string("tool_input")) !== undefined;
    default:
      return false;
  }
}

export const devinAttributes: SpanAttributeMapper = {
  name: "devin",

  sessionKey(view) {
    if (devinKind(view) === undefined) return undefined;
    return attr(view, "session.id");
  },

  // The prompt and the reply come on separate records, and a batch of requests alone says
  // nothing about content. A prompt or reply recorded without its text (a length and no text)
  // says Devin's switches are off.
  content(view): SpanContent | undefined {
    const kind = devinKind(view);
    if (kind === undefined) return undefined;
    if (hasContent(view, kind)) return "present";
    const a = view.attributes;
    if (kind === "user_prompt" && (a.count("prompt_length") ?? 0) > 0) return "withheld";
    if (kind === "assistant_response" && (a.count("response_length") ?? 0) > 0) return "withheld";
    return "unknown";
  },

  claims(view): Claims | undefined {
    if (devinKind(view) === undefined) return undefined;
    const user = attr(view, "user.id");
    return user ? { account_ids: { devin: user } } : undefined;
  },

  refine(part: SpanPart, view: SpanView): SpanPart {
    const kind = devinKind(view);
    if (kind === undefined) return part;
    const a = view.attributes;
    let out: SpanPart = { ...part };
    const agent = agentOf(view);
    if (agent) out.thread = agent;
    const at = out.ended_at ?? out.started_at;
    switch (kind) {
      case "user_prompt": {
        const prompt = text(a.string("prompt"));
        if (prompt !== undefined) out.input = [{ role: "user", content: prompt, timestamp: at }];
        break;
      }
      case "assistant_response": {
        const output: NonNullable<SpanPart["output"]> = [];
        const reasoning = text(a.string("reasoning"));
        if (reasoning !== undefined)
          output.push({ role: "reasoning", content: reasoning, timestamp: at });
        const reply = text(a.string("response"));
        if (reply !== undefined) output.push({ role: "assistant", content: reply, timestamp: at });
        if (output.length > 0) out.output = output;
        const key = replyKey(view, 0);
        if (key) out.response_id = key;
        break;
      }
      case "api_request": {
        out = lasted(out, a.number("duration_ms"));
        out.llm_call = callOf(view, out);
        const key = replyKey(view, 1);
        if (key) out.response_id = key;
        break;
      }
      case "tool_result": {
        out = lasted(out, a.number("duration_ms"));
        out.operation = "execute_tool";
        const tool: NonNullable<SpanPart["tool"]> = { name: a.string("tool_name") ?? "" };
        const id = a.string("tool_use_id");
        if (id) tool.call_id = id;
        const input = text(a.string("tool_input"));
        if (input !== undefined) tool.args = argsOf(jsonAttribute(input));
        const result = text(a.string("tool_output"));
        if (result !== undefined) tool.result = result;
        if (a.boolean("success") === false) tool.ok = false;
        out.tool = tool;
        break;
      }
      case "tool_decision": {
        if (!rejected(view)) break;
        // It never ran, so it has no duration: no end, which the assembler would time.
        const { ended_at: _ended, end_unix_nano: _end, ...unrun } = out;
        out = unrun;
        out.operation = "execute_tool";
        const tool: NonNullable<SpanPart["tool"]> = {
          name: a.string("tool_name") ?? "",
          ok: false,
        };
        const id = a.string("tool_use_id");
        if (id) tool.call_id = id;
        const input = text(a.string("tool_input"));
        if (input !== undefined) tool.args = argsOf(jsonAttribute(input));
        const source = a.string("source");
        tool.result = `Rejected${source ? ` (${source})` : ""}`;
        out.tool = tool;
        break;
      }
      default:
        break;
    }
    const model = a.string("model");
    const version =
      view.resource.string("service.name") === "devin-local"
        ? view.resource.string("service.version")
        : undefined;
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
