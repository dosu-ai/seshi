import type { Claims } from "./generated/common";
import type { LlmCall } from "./schemas/trace";
import type { NormalizedRecord } from "./schemas/trajectory";

/** An OTLP `AnyValue` in its JSON mapping. `intValue` is a string when it does not fit a
 * double exactly (int64); `bytesValue` is base64. */
export type SpanValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string | number }
  | { doubleValue: number }
  | { bytesValue: string }
  | { arrayValue: { values: SpanValue[] } }
  | { kvlistValue: { values: SpanAttribute[] } };

/** An OTLP `KeyValue`. A value the sender left empty has no `value`. */
export interface SpanAttribute {
  key: string;
  value?: SpanValue;
}

export interface SpanEvent {
  timeUnixNano?: string;
  name: string;
  attributes?: SpanAttribute[];
}

export interface SpanLink {
  traceId: string;
  spanId: string;
  attributes?: SpanAttribute[];
}

/** `STATUS_CODE_UNSET` = 0, `STATUS_CODE_OK` = 1, `STATUS_CODE_ERROR` = 2. */
export interface SpanStatus {
  code?: number;
  message?: string;
}

/** One span as received (OTLP's JSON mapping). `kind`: 0 unspecified, 1 internal, 2 server,
 * 3 client, 4 producer, 5 consumer. */
export interface ReceivedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind?: number;
  startTimeUnixNano: string;
  endTimeUnixNano?: string;
  attributes?: SpanAttribute[];
  events?: SpanEvent[];
  links?: SpanLink[];
  status?: SpanStatus;
  /** The instrumentation scope that emitted it (`com.anthropic.claude-platform`), carried from
   * its `ScopeSpans` so a format can tell an SDK span from an API span. */
  scope?: { name?: string; version?: string };
}

/** A tool call a span ran (an `execute_tool` span). */
export interface SpanTool {
  /** The tool call id the model assigned (`gen_ai.tool.call.id`), when the span names it. */
  call_id?: string;
  name: string;
  /** The arguments as sent (usually JSON). */
  args?: string;
  /** What went back to the model. */
  result?: string;
  /** False when the tool failed. */
  ok?: boolean;
}

/** One span, normalized: its part of the session, in trajectory-v1 records and an LLM call,
 * plus what the assembler orders and joins it by. This is what the span store keeps (regex
 * redaction has run on every text field), never the span as received. */
export interface SpanPart {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  name: string;
  /** The OTLP span kind (2 server, 3 client, …). */
  kind?: number;
  /** ISO 8601. */
  started_at: string;
  ended_at?: string;
  /** The exact times, in Unix nanoseconds, so parts that start in one millisecond still
   * order. */
  start_unix_nano?: string;
  end_unix_nano?: string;
  status?: "ok" | "error" | "unset";
  /** `gen_ai.operation.name` (`chat`, `invoke_agent`, `execute_tool`, …). */
  operation?: string;
  /** The conversation thread it belongs to (`gen_ai.conversation.id`): inputs repeat history
   * per thread, so history is matched within one. */
  thread?: string;
  /** What the span says went in: system instructions and input messages, as records. A chat
   * request repeats the conversation so far; the assembler keeps only what is new. */
  input?: NormalizedRecord[];
  /** Set when the input is the one new message a logged event carries (Claude Code's
   * `user_prompt`), to that kind of event. Two events of a kind are two messages, even in the
   * same words, so the assembler never takes one for a repeat of the other. */
  input_event?: string;
  /** What came out: the response's messages, as records. */
  output?: NormalizedRecord[];
  /** The tool call an `execute_tool` span ran; written out only when no message already
   * holds that call. */
  tool?: SpanTool;
  /** The model request the span stands for, when it reports one (model, usage, stop reason,
   * error). Its id is unique within the session. */
  llm_call?: LlmCall;
  /** The response id (`gen_ai.response.id`): the same response reported by two spans (an
   * SDK's client span and the API's server span) is kept once. */
  response_id?: string;
  /** For a producer that logs a model request and its reply as events sharing no id (Devin
   * CLI): a key they carry. A reply (output, no call) answers the last request (a call, no
   * output) logged before it under its key, unless that one has a reply already; the two are
   * then kept as one response. A tool call under the key was made by that last request,
   * answered or not. Any other part under it (a turn's prompt) ends it: nothing after answers a
   * request before. */
  reply_scope?: string;
  /** Producer order for events with identical end times within this reply scope. */
  reply_sequence?: number;
  /** Whether the span carried prompt or response content (F4.5). */
  content: boolean;
  /** The span said `unknown` or `withheld` (`SpanContent`): its producer spreads content over
   * its records (Claude Code). */
  content_unknown?: true;
  /** The span ends the session (a final span, F4.4): the assembler need not wait the whole
   * quiet period. */
  final?: boolean;
  /** What the session is, when the span says: the model, the agent's version, the working
   * folder. The first part that names one wins. */
  meta?: { model?: string; agent_version?: string; cwd?: string };
}

/** What the assembler makes of a session's parts: its records (meta first) and the LLM calls
 * they name. */
export interface AssembledSpans {
  records: NormalizedRecord[];
  llm_calls: LlmCall[];
}

/** The resource a batch of spans came with (`service.name`, …), as attributes. */
export type SpanResource = readonly SpanAttribute[];

/** What a span says about prompt or response content, which tells a metadata-only sender
 * (F4.5) from one that sends content:
 * - `present`: it carries some.
 * - `withheld`: it says its content was not exported (Claude Code's `<REDACTED>`).
 * - `unknown`: it says nothing either way, coming from a producer that puts content on a few
 *   of its spans only (Claude Code: the prompt on one event, the reply on another).
 * - `absent`: it carries none where content would be.
 *
 * A batch with nothing `present` is refused when something in it is `withheld` or nothing in it
 * is `unknown`. A batch that passes only on `unknown` cannot say whether content will follow,
 * so the assembler decides for the whole session once it goes quiet: one with parts that said
 * `unknown` or `withheld` (`SpanPart.content_unknown`) and none with content is not published. */
export type SpanContent = "present" | "withheld" | "unknown" | "absent";

/** An attribute value in plain JSON (`plainValue` in `@seshi/formats`). */
export type PlainValue =
  | string
  | number
  | boolean
  | null
  | PlainValue[]
  | { [key: string]: PlainValue };

/** A span's or a resource's attributes, by key, read as the type asked for (`Attributes` in
 * `@seshi/formats`). */
export interface SpanAttributes {
  has(key: string): boolean;
  get(key: string): PlainValue | undefined;
  string(key: string): string | undefined;
  first(...keys: string[]): string | undefined;
  count(...keys: string[]): number | undefined;
  number(key: string): number | undefined;
  boolean(key: string): boolean | undefined;
  strings(key: string): string[];
  keysWith(prefix: string): string[];
}

/** A span with its attributes and its resource's, read once. */
export interface SpanView {
  span: ReceivedSpan;
  attributes: SpanAttributes;
  resource: SpanAttributes;
}

/** What one producer's attributes add to the OTLP GenAI format (`otlpGenAiFormat` in
 * `@seshi/formats`): an integration lists its mappers (`Integration.spanMappers`), and the app
 * builds the format with all of them. Each answers only for the spans it knows. */
export interface SpanAttributeMapper {
  readonly name: string;
  sessionKey?(view: SpanView): string | undefined;
  /** What the span says about content, or undefined for a span the mapper does not know. */
  content?(view: SpanView): SpanContent | undefined;
  claims?(view: SpanView): Claims | undefined;
  refine?(part: SpanPart, view: SpanView): SpanPart;
}

/** How one span format reads spans (X4.2): a format adapter that takes span sets has one
 * (`FormatAdapter.spans`). The OTLP receiver and pollers group spans into sessions with
 * `sessionKey`, the pipeline normalizes each with `normalize` on arrival, and the assembler
 * joins a session's parts with `assemble`. All three are pure. */
export interface SpanAdapter {
  /** The session a span belongs to (F4.3), in the source's own naming: for OTLP
   * `anthropic.session.id`, else `gen_ai.conversation.id`, else the trace id. */
  sessionKey(span: ReceivedSpan, resource: SpanResource): string;
  /** What the span says about prompt or response content (F4.5; see `SpanContent`). */
  content(span: ReceivedSpan, resource: SpanResource): SpanContent;
  /** Identity the span asserts (X5.5): account ids, a user id. Recorded, never trusted. */
  claims?(span: ReceivedSpan, resource: SpanResource): Claims | undefined;
  /** One span → its part of the session, before redaction. Throws for a span it cannot
   * read. */
  normalize(span: ReceivedSpan, resource: SpanResource): SpanPart;
  /** A session's parts, in any order and possibly repeated → its records and calls. */
  assemble(parts: readonly SpanPart[], session: { source: string }): AssembledSpans;
}
