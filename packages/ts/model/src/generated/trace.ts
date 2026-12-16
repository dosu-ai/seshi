/** Generated from spec/schemas/trace.schema.json by scripts/model-types.ts (`bun run types`). Do not edit: change the schema and regenerate. */

import type { Continuation, Labels, Normalizer, Provenance, Sha256 } from "./common";

/** The `schema` value of every Trace object. */
export const SCHEMA_ID = "seshi/trace/1" as const;

/** `seshi/trace/1`: the one canonical stored trace (X6.2), the immutable, content-addressed object at `owners/<owner>/sessions/<archive_id>/trace.<content_hash>.json.gz`. Evolved from trajectory-v1: `records` are trajectory-v1 records with optional fields for what raw used to keep (X6.3), `llm_calls` holds model and token usage per LLM call, and `provenance` says where the data came from. `events` and `content_hash` are derived from the records exactly as before (spec/layout.md), so hashes do not change. Letta (trajectory-v1), OTLP and ATIF are rendered from it on read. */
export interface Trace {
  schema: "seshi/trace/1";
  /** sha256 of what was said: `source` (plus `@from_record` for a continuation), then each event's role and text (spec/layout.md). */
  content_hash: Sha256;
  /** The meta record's `source` (`claude-code`, `codex`, an ATIF document's harness, …). */
  source: string;
  /** The format the session was filed under (the archive id derives from it). Traces written before 0.16 call it `agent`; readers take `format ?? agent`. */
  format: string;
  project?: string;
  branch?: string;
  session_id: string | null;
  /** The earliest event timestamp, as shipped; null when no event has one that parses. */
  started_at: string | null;
  /** The latest event timestamp, as shipped; null when no event has one that parses. */
  ended_at: string | null;
  /** The records after redaction and NUL stripping, meta record first: what `events` were derived from. */
  records: TraceRecord[];
  events: TraceEvent[];
  metadata: TraceMetadata;
  /** The LLM calls the session made, referenced from records by `llm_call`. Absent when the source records none. */
  llm_calls?: LlmCall[];
  provenance?: Provenance;
}

/** One record: trajectory-v1, plus optional fields trajectory-v1 lacks. */
export type TraceRecord =
  | TraceMetaRecord
  | TraceTextRecord
  | TraceAssistantRecord
  | TraceToolResultRecord;

/** The first record, and only the first: what the session is. */
export interface TraceMetaRecord {
  role: "meta";
  source: string;
  cwd?: string;
  git_branch?: string;
  /** The session's main model, when the source names one. */
  model?: string;
  /** The version of the agent harness that wrote the transcript. */
  agent_version?: string;
}

/** A user prompt, a system message, an observation from the environment, or the model's reasoning. */
export interface TraceTextRecord {
  role: "user" | "system" | "observation" | "reasoning";
  content: string;
  timestamp: string;
  id?: RecordId;
  llm_call?: LlmCallRef;
  /** Text added by the harness or a plugin, including notices and injected user context. */
  synthetic?: true;
  /** User records only: how many injected items the integrator that added them asked seshi to leave out (`session_capture.omit`), here. Their text is not stored: the record's content is empty. */
  omitted?: number;
  /** User records only: the summary the agent put in place of the conversation before it when it compacted its context (Claude Code's `/compact`, or its automatic compaction). From here on the model was sent this summary and what follows it, not the records before it. */
  compaction?: true;
}

/** What the assistant said, or the tools it called (or both). */
export interface TraceAssistantRecord {
  role: "assistant";
  content: string | null;
  /** The harness added this notice to an assistant turn. */
  synthetic?: true;
  tool_calls?: TraceToolCall[];
  timestamp: string;
  id?: RecordId;
  llm_call?: LlmCallRef;
}

export interface TraceToolCall {
  /** The tool call id the agent assigned. */
  id: string;
  name: string;
  /** The arguments as the agent sent them (usually JSON). */
  args: string;
}

/** A tool call's result. */
export interface TraceToolResultRecord {
  role: "tool";
  tool_call_id: string;
  content: string;
  /** Whether the call succeeded, when the source says. */
  ok?: boolean;
  timestamp: string;
  id?: RecordId;
  /** Set when the result's content was replaced: the call touched a sensitive file or printed a secret (F2), or model review withheld it (`review`, F3.1). */
  withheld?: "sensitive-file" | "secret-output" | "review";
  /** How long the call ran, when the source says. */
  duration_ms?: number;
  size?: ToolResultSize;
}

/** How big the tool's result was before normalization cut it to fit (`content` keeps it whole up to the server's `limits.max_tool_chars`, 1 MiB of characters by default, past which its start and end; 2,500 characters on traces normalized before seshi kept tool output whole): what the agent's context took in. Absent on traces normalized before seshi recorded it, and on a withheld result. Where redaction replaced text in the result, the size counts the replacement, not what it replaced. */
export interface ToolResultSize {
  /** The result's text length in Unicode code points before every cut: normalization's, and a capture hook's before it (Cursor's, at 32,000 characters). A binary part, such as an image, counts as its placeholder, like `[image]`. */
  chars: number;
  /** The decoded size of the result's binary parts (images, documents), when it had any and the source says. */
  bytes?: number;
}

/** The record's id in its source (a message uuid, a span id), for provenance. */
export type RecordId = string;

/** The `id` of the entry in `llm_calls` that produced this record. */
export type LlmCallRef = string;

/** One request to a model: which model, when, what it cost in tokens and how it ended. */
export interface LlmCall {
  /** Unique within the trace. */
  id: string;
  /** The model that answered. */
  model?: string;
  /** `anthropic`, `openai`, `bedrock`, … */
  provider?: string;
  started_at?: string;
  ended_at?: string;
  duration_ms?: number;
  usage?: TokenUsage;
  /** Why generation stopped, in the provider's words. */
  stop_reason?: string;
  /** The provider's request or response id. */
  request_id?: string;
  /** Request parameters the source records (`temperature`, `max_tokens`, …). */
  parameters?: {
    [key: string]: string | number | boolean | null;
  };
  /** The error the call ended with, if it failed. */
  error?: string;
  /** Set when the source cut what it sent of this call's content (a Claude Console span over its size limit, `anthropic.content.truncated`): the call's input or output records may be missing their end. */
  truncated?: true;
  /** What the call cost in USD as its source reports it (an ATIF step's `cost_usd`). Without it, the cost is worked out from the call's model and tokens. */
  cost_usd?: number;
  /** The records the model was sent, in the order it was sent them, as half-open `[start, end)` runs of record indexes: positions in the session's whole list of records, the meta record being 0 (the numbering `continuation.from_record` counts in), so a continuation's calls can name records an earlier trace holds. A record the call was sent again (a chat request repeats the conversation so far) is named, not copied. Absent when the source does not say what each call was sent. */
  input?: RecordRun[];
}

/** Consecutive records, `[start, end)`: from record index `start` up to but not including `end`, so `end` > `start`. */
export type RecordRun = number[];

/** Token counts as the provider reports them. */
export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  /** The part of `cache_creation_input_tokens` written to the cache for an hour (Anthropic's 1-hour TTL), billed at a higher rate than the 5-minute writes that make up the rest. */
  cache_creation_1h_input_tokens?: number;
  reasoning_tokens?: number;
  total_tokens?: number;
}

export type EventRole =
  | "user"
  | "assistant"
  | "tool_call"
  | "tool_result"
  | "system"
  | "observation"
  | "reasoning";

/** One unit of a trace. `index` is stable for the life of the object; `text` is the canonical string excerpts are validated against. */
export interface TraceEvent {
  index: number;
  role: EventRole;
  text: string;
  /** The record's timestamp as shipped; null when it does not parse. */
  timestamp: string | null;
  tool_name?: string;
  tool_call_id?: string;
  ok?: boolean;
  /** On a tool result: its record's `size`, the result's size before it was cut. */
  size?: ToolResultSize;
}

/** Lineage and scope attached at ingest, plus the meta record's `cwd`, `git_branch`, `model` and `agent_version` (the uploader's hints fill `model` and `agent_version` when the meta record has none). */
export interface TraceMetadata {
  cwd?: string;
  git_branch?: string;
  model?: string;
  /** The version of the harness that wrote the transcript. */
  agent_version?: string;
  /** The commit `HEAD` named when this trace was uploaded. */
  commit?: string;
  /** The working folder relative to the repository's root; absent at the root. */
  path_in_repo?: string;
  /** The program that uploaded this trace (`seshi/0.15.0 darwin-arm64`). */
  client?: string;
  /** The session this one was spawned by (a subagent, a fork). */
  parent_session_id?: string;
  continuation?: Continuation;
  normalizer?: Normalizer;
  /** The labels the write that stored this trace carried. */
  labels?: Labels;
  /** The pull requests (merge requests) the upload that wrote this trace showed, found before redaction: what the agent recorded itself, and the URLs its tool results print. One entry per repository and number. */
  pull_requests?: PullRequestLink[];
  [key: string]: unknown;
}

/** A pull request (merge request) a session showed. */
export interface PullRequestLink {
  /** The repository, normalized as a session's `repo` is (`github.com/acme/app`). */
  repo: string;
  number: number;
  url: string;
  /** `created`: the session opened it (the agent says so, or a create command or tool printed it). `referenced`: it appeared in a tool result. */
  relation: "created" | "referenced";
  /** How it was found: `agent`, a record the agent wrote about it (Claude Code's `pr-link`); `tool_output`, a tool call and its result. */
  source: "agent" | "tool_output";
  /** The tool call whose result showed it, when one did: joins the `events` view's `tool_call_id`. */
  tool_call_id?: string;
  /** When the session showed it, when known (RFC 3339). */
  at?: string;
}

/** trace.schema.json as data, without its annotations: what `schemaProblems` checks against. */
export const JSON_SCHEMA = {
  $id: "trace.schema.json",
  type: "object",
  properties: {
    schema: { const: "seshi/trace/1" },
    content_hash: { $ref: "common.schema.json#/$defs/Sha256" },
    source: { type: "string", minLength: 1 },
    format: { type: "string", minLength: 1 },
    project: { type: "string" },
    branch: { type: "string" },
    session_id: { type: ["string", "null"] },
    started_at: { type: ["string", "null"] },
    ended_at: { type: ["string", "null"] },
    records: { type: "array", items: { $ref: "#/$defs/TraceRecord" } },
    events: { type: "array", items: { $ref: "#/$defs/TraceEvent" } },
    metadata: { $ref: "#/$defs/TraceMetadata" },
    llm_calls: { type: "array", items: { $ref: "#/$defs/LlmCall" } },
    provenance: { $ref: "common.schema.json#/$defs/Provenance" },
  },
  required: [
    "schema",
    "content_hash",
    "source",
    "format",
    "session_id",
    "started_at",
    "ended_at",
    "records",
    "events",
    "metadata",
  ],
  additionalProperties: false,
  $defs: {
    TraceRecord: {
      oneOf: [
        { $ref: "#/$defs/TraceMetaRecord" },
        { $ref: "#/$defs/TraceTextRecord" },
        { $ref: "#/$defs/TraceAssistantRecord" },
        { $ref: "#/$defs/TraceToolResultRecord" },
      ],
    },
    TraceMetaRecord: {
      type: "object",
      properties: {
        role: { const: "meta" },
        source: { type: "string", minLength: 1 },
        cwd: { type: "string" },
        git_branch: { type: "string" },
        model: { type: "string" },
        agent_version: { type: "string" },
      },
      required: ["role", "source"],
      additionalProperties: false,
    },
    TraceTextRecord: {
      type: "object",
      properties: {
        role: { enum: ["user", "system", "observation", "reasoning"] },
        content: { type: "string" },
        timestamp: { type: "string" },
        id: { $ref: "#/$defs/RecordId" },
        llm_call: { $ref: "#/$defs/LlmCallRef" },
        synthetic: { const: true },
        omitted: { type: "integer", minimum: 1 },
        compaction: { const: true },
      },
      required: ["role", "content", "timestamp"],
      additionalProperties: false,
    },
    TraceAssistantRecord: {
      type: "object",
      properties: {
        role: { const: "assistant" },
        content: { type: ["string", "null"] },
        synthetic: { const: true },
        tool_calls: { type: "array", items: { $ref: "#/$defs/TraceToolCall" } },
        timestamp: { type: "string" },
        id: { $ref: "#/$defs/RecordId" },
        llm_call: { $ref: "#/$defs/LlmCallRef" },
      },
      required: ["role", "content", "timestamp"],
      additionalProperties: false,
    },
    TraceToolCall: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        name: { type: "string", minLength: 1 },
        args: { type: "string" },
      },
      required: ["id", "name", "args"],
      additionalProperties: false,
    },
    TraceToolResultRecord: {
      type: "object",
      properties: {
        role: { const: "tool" },
        tool_call_id: { type: "string", minLength: 1 },
        content: { type: "string" },
        ok: { type: "boolean" },
        timestamp: { type: "string" },
        id: { $ref: "#/$defs/RecordId" },
        withheld: { enum: ["sensitive-file", "secret-output", "review"] },
        duration_ms: { type: "number", minimum: 0 },
        size: { $ref: "#/$defs/ToolResultSize" },
      },
      required: ["role", "tool_call_id", "content", "timestamp"],
      additionalProperties: false,
    },
    ToolResultSize: {
      type: "object",
      properties: {
        chars: { type: "integer", minimum: 0 },
        bytes: { type: "integer", minimum: 0 },
      },
      required: ["chars"],
      additionalProperties: false,
    },
    RecordId: { type: "string", minLength: 1 },
    LlmCallRef: { type: "string", minLength: 1 },
    LlmCall: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1 },
        model: { type: "string" },
        provider: { type: "string" },
        started_at: { type: "string" },
        ended_at: { type: "string" },
        duration_ms: { type: "number", minimum: 0 },
        usage: { $ref: "#/$defs/TokenUsage" },
        stop_reason: { type: "string" },
        request_id: { type: "string" },
        parameters: {
          type: "object",
          additionalProperties: { type: ["string", "number", "boolean", "null"] },
        },
        error: { type: "string" },
        truncated: { const: true },
        cost_usd: { type: "number", minimum: 0 },
        input: { type: "array", items: { $ref: "#/$defs/RecordRun" } },
      },
      required: ["id"],
      additionalProperties: false,
    },
    RecordRun: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 2, maxItems: 2 },
    TokenUsage: {
      type: "object",
      properties: {
        input_tokens: { type: "integer", minimum: 0 },
        output_tokens: { type: "integer", minimum: 0 },
        cache_read_input_tokens: { type: "integer", minimum: 0 },
        cache_creation_input_tokens: { type: "integer", minimum: 0 },
        cache_creation_1h_input_tokens: { type: "integer", minimum: 0 },
        reasoning_tokens: { type: "integer", minimum: 0 },
        total_tokens: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    EventRole: {
      enum: ["user", "assistant", "tool_call", "tool_result", "system", "observation", "reasoning"],
    },
    TraceEvent: {
      type: "object",
      properties: {
        index: { type: "integer", minimum: 0 },
        role: { $ref: "#/$defs/EventRole" },
        text: { type: "string" },
        timestamp: { type: ["string", "null"] },
        tool_name: { type: "string" },
        tool_call_id: { type: "string" },
        ok: { type: "boolean" },
        size: { $ref: "#/$defs/ToolResultSize" },
      },
      required: ["index", "role", "text", "timestamp"],
      additionalProperties: false,
    },
    TraceMetadata: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        git_branch: { type: "string" },
        model: { type: "string" },
        agent_version: { type: "string" },
        commit: { type: "string" },
        path_in_repo: { type: "string" },
        client: { type: "string" },
        parent_session_id: { type: "string" },
        continuation: { $ref: "common.schema.json#/$defs/Continuation" },
        normalizer: { $ref: "common.schema.json#/$defs/Normalizer" },
        labels: { $ref: "common.schema.json#/$defs/Labels" },
        pull_requests: { type: "array", items: { $ref: "#/$defs/PullRequestLink" } },
      },
      additionalProperties: true,
    },
    PullRequestLink: {
      type: "object",
      properties: {
        repo: { type: "string", minLength: 1 },
        number: { type: "integer", minimum: 1 },
        url: { type: "string", minLength: 1 },
        relation: { enum: ["created", "referenced"] },
        source: { enum: ["agent", "tool_output"] },
        tool_call_id: { type: "string" },
        at: { type: "string" },
      },
      required: ["repo", "number", "url", "relation", "source"],
      additionalProperties: false,
    },
  },
};
