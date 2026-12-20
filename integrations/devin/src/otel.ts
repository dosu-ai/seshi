/** Devin CLI's OpenTelemetry events, read into `otlp-genai` sessions. Devin sends them as OTLP
 * logs under its own scope, named as Claude Code's are without the `claude_code.` prefix. A
 * subagent's events carry its `devin.agent_id` and share the session's `session.id`. */

import {
  argsOf,
  viewAttr as attr,
  jsonAttribute,
  lasted,
  nonBlank,
  type SpanAttributeMapper,
  type SpanView,
  withCacheInInput,
  withMeta,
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

function devinKind(view: SpanView): string | undefined {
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
function replyScope(view: SpanView, prompt: string | undefined) {
  const session = attr(view, "session.id");
  if (!session) return undefined;
  return `${session}#${agentOf(view) ?? "root"}#${prompt ?? ""}`;
}

function usageOf(a: SpanAttributes): TokenUsage | undefined {
  const input = a.count("usage.input_tokens");
  const output = a.count("usage.output_tokens");
  const cached = a.count("usage.cached_input_tokens");
  const usage: TokenUsage = {};
  if (input !== undefined) usage.input_tokens = input;
  if (output !== undefined) usage.output_tokens = output;
  if (cached !== undefined) usage.cache_read_input_tokens = cached;
  // Devin counts input without the cached part; the GenAI conventions count it inside.
  return Object.keys(usage).length > 0 ? withCacheInInput(usage) : undefined;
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

/** The content attributes each kind of event carries, as `refine` reads them. */
const CONTENT_KEYS = new Map<string, readonly string[]>([
  ["user_prompt", ["prompt"]],
  ["assistant_response", ["response", "reasoning"]],
  ["tool_result", ["tool_input", "tool_output"]],
  ["tool_decision", ["tool_input"]],
]);

function hasContent(view: SpanView, kind: string): boolean {
  if (kind === "tool_decision" && !rejected(view)) return false;
  return (CONTENT_KEYS.get(kind) ?? []).some(
    (key) => nonBlank(view.attributes.string(key)) !== undefined,
  );
}

/** The tool call a `tool_result` or `tool_decision` event names. */
function toolOf(view: SpanView): NonNullable<SpanPart["tool"]> {
  const a = view.attributes;
  const tool: NonNullable<SpanPart["tool"]> = { name: a.string("tool_name") ?? "" };
  const id = a.string("tool_use_id");
  if (id) tool.call_id = id;
  const input = nonBlank(a.string("tool_input"));
  if (input !== undefined) tool.args = argsOf(jsonAttribute(input));
  return tool;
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
    const timed = kind === "api_request" || kind === "tool_result";
    let out: SpanPart = timed ? { ...lasted(part, a.number("duration_ms")) } : { ...part };
    const sequence = a.count("event.sequence");
    if (sequence !== undefined) out.reply_sequence = sequence;
    const agent = agentOf(view);
    if (agent) out.thread = agent;
    const at = out.ended_at ?? out.started_at;
    // The prompt opens its agent's key; the reply, request and tool call it scopes are its turn's.
    let scoped = true;
    switch (kind) {
      case "user_prompt": {
        const prompt = nonBlank(a.string("prompt"));
        if (prompt !== undefined) {
          out.input = [{ role: "user", content: prompt, timestamp: at }];
          // Typed, not a replayed history: the same words typed again are a new message.
          out.input_event = kind;
        }
        break;
      }
      case "assistant_response": {
        const output: NonNullable<SpanPart["output"]> = [];
        const reasoning = nonBlank(a.string("reasoning"));
        if (reasoning !== undefined)
          output.push({ role: "reasoning", content: reasoning, timestamp: at });
        const reply = nonBlank(a.string("response"));
        if (reply !== undefined) output.push({ role: "assistant", content: reply, timestamp: at });
        if (output.length === 0) scoped = false;
        else out.output = output;
        break;
      }
      case "api_request":
        out.llm_call = callOf(view, out);
        break;
      case "tool_result": {
        out.operation = "execute_tool";
        const tool = toolOf(view);
        const result = nonBlank(a.string("tool_output"));
        if (result !== undefined) tool.result = result;
        if (a.boolean("success") === false) tool.ok = false;
        out.tool = tool;
        break;
      }
      case "tool_decision": {
        if (!rejected(view)) {
          scoped = false;
          break;
        }
        // No end, so the assembler gives it no duration.
        const { ended_at: _ended, end_unix_nano: _end, ...unrun } = out;
        out = unrun;
        out.operation = "execute_tool";
        const source = a.string("source");
        out.tool = {
          ...toolOf(view),
          ok: false,
          result: `Rejected${source ? ` (${source})` : ""}`,
        };
        break;
      }
      default:
        scoped = false;
        break;
    }
    if (scoped) {
      const scope = replyScope(view, kind === "user_prompt" ? "" : a.string("prompt.id"));
      if (scope) out.reply_scope = scope;
    }
    const version =
      view.resource.string("service.name") === "devin-local"
        ? view.resource.string("service.version")
        : undefined;
    return withMeta(out, a.string("model"), version);
  },
};
