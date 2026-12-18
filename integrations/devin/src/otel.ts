/** Devin CLI's OpenTelemetry events, read into `otlp-genai` sessions. Devin sends them as OTLP
 * logs under its own scope, named as Claude Code's are without the `claude_code.` prefix. A
 * subagent's events carry its `devin.agent_id` and share the session's `session.id`. */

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

export function devinKind(view: SpanView): string | undefined {
  if (!SCOPE.test(view.span.scope?.name ?? "")) return undefined;
  const event = view.attributes.string("event.name") ?? view.span.name;
  return event === "" ? undefined : event;
}

/** The subagent an event is from, or undefined for the main agent. */
const agentOf = (view: SpanView) => view.attributes.string("devin.agent_id");

/** A request and its reply, or the tool calls it made, share no id. An agent's requests run one
 * at a time, so the assembler pairs each with the last request of its agent and turn;
 * `event.sequence` counts the whole session, so a background subagent's events can fall between
 * the two. Events without a `prompt.id` share their agent's key, which each prompt closes. */
function replyScope(view: SpanView, prompt = view.attributes.string("prompt.id")) {
  const session = attr(view, "session.id");
  if (!session) return undefined;
  return `${session}#${agentOf(view) ?? "root"}#${prompt ?? ""}`;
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

/** A rejected call never runs, so no `tool_result` follows. Matched by name, so any wording of an
 * approval is a call that ran. */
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

  // `<user id>:<session name>`. The name is unique on one install only, and nothing in the
  // export names the install.
  sessionKey(view) {
    if (devinKind(view) === undefined) return undefined;
    return attr(view, "session.id");
  },

  // An event without its text says nothing either way, though Devin keeps its length: with one
  // of its two switches off, what the other sends may come in another batch. A session none of
  // whose events carried any is dropped once quiet.
  content(view): SpanContent | undefined {
    const kind = devinKind(view);
    if (kind === undefined) return undefined;
    return hasContent(view, kind) ? "present" : "unknown";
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
    const sequence = a.count("event.sequence");
    if (sequence !== undefined) out.reply_sequence = sequence;
    const agent = agentOf(view);
    if (agent) out.thread = agent;
    const at = out.ended_at ?? out.started_at;
    switch (kind) {
      case "user_prompt": {
        const prompt = text(a.string("prompt"));
        if (prompt !== undefined) {
          out.input = [{ role: "user", content: prompt, timestamp: at }];
          out.input_event = kind;
        }
        const scope = replyScope(view, "");
        if (scope) out.reply_scope = scope;
        break;
      }
      case "assistant_response": {
        const output: NonNullable<SpanPart["output"]> = [];
        const reasoning = text(a.string("reasoning"));
        if (reasoning !== undefined)
          output.push({ role: "reasoning", content: reasoning, timestamp: at });
        const reply = text(a.string("response"));
        if (reply !== undefined) output.push({ role: "assistant", content: reply, timestamp: at });
        if (output.length === 0) break;
        out.output = output;
        const scope = replyScope(view);
        if (scope) out.reply_scope = scope;
        break;
      }
      case "api_request": {
        out = lasted(out, a.number("duration_ms"));
        out.llm_call = callOf(view, out);
        const scope = replyScope(view);
        if (scope) out.reply_scope = scope;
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
        const scope = replyScope(view);
        if (scope) out.reply_scope = scope;
        break;
      }
      case "tool_decision": {
        if (!rejected(view)) break;
        // No end, so the assembler gives it no duration.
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
        const scope = replyScope(view);
        if (scope) out.reply_scope = scope;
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
