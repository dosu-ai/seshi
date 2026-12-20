import type { PullRequestLink } from "./generated/trace";
import type { LlmCall } from "./schemas/trace";
import type { NormalizedRecord } from "./schemas/trajectory";
import type { SpanAdapter } from "./spans";

/** Where a chunk sits in its log. */
export interface Chunk {
  /** The byte offset of the chunk's first byte in the log. */
  offset: number;
  /** The session the log is of, for an adapter whose chunks do not say (a Codex rollout's
   * `session_meta` is in its first chunk only). */
  session_id: string;
}

/** What the caller knows of a transcript besides its text, for an adapter whose log records no
 * times (Cursor's): what it dates records from when the log itself does not say. */
export interface NormalizeHints {
  /** When the file the transcript was read from was made: its birth time, else its last
   * modification. Dates a session whose log says nothing of when it started. */
  file_time?: Date;
  /** With a chunk: the time of the session's last record stored before it, which the chunk's
   * records follow until one of them is dated. */
  after?: Date;
  /** The most code points normalization keeps of one tool result or one tool call's arguments
   * (`[limits] max_tool_chars`): `DEFAULT_MAX_TOOL_CHARS` when absent, `null` for no cap. */
  max_tool_chars?: number | null;
}

/** A top-level key's value in a document's head: its kind, and the text of a string. */
export interface HeadValue {
  kind: "string" | "object" | "array" | "scalar";
  text?: string;
  /** For an array whose first element is an object: that object's own head. */
  first?: DocumentHead;
}

/** The top-level keys of a JSON document, read from its start (a truncated sample still has
 * them). A key whose value was cut short has its kind but no text. */
export type DocumentHead = ReadonlyMap<string, HeadValue>;

export type JsonObject = Record<string, unknown>;

/** How detection recognises a format from the start of a file. A sample is a format's when it
 * matches that format's rule and no other's; a guess would file a session under the wrong
 * archive. */
export interface FormatDetection {
  /** For a format that is one JSON document: whether these top-level keys are this format's. */
  document?: (head: DocumentHead) => boolean;
  /** For a JSONL format: whether this record is one only this format writes. */
  record?: (row: JsonObject) => boolean;
}

/** A transcript's records with the LLM calls their `llm_call` fields name, and the pull requests
 * the agent recorded. */
export interface NormalizedTranscript {
  records: NormalizedRecord[];
  llm_calls?: LlmCall[];
  /** The pull requests the transcript says the agent opened, from what the agent recorded about
   * them rather than from the records (Claude Code's `pr-link` rows). */
  pull_requests?: PullRequestLink[];
}

/** A document that holds other sessions as well as its own (an ATIF document's embedded
 * subagents): its own transcript without them, and each of them as a transcript of its own. */
export interface FormatSplit {
  transcript: string;
  sessions: { session_key: string; parent_session_id: string; transcript: string }[];
}

/** One transcript format: native transcript text to trajectory-v1 records, before redaction.
 *
 * `normalize` throws for a transcript it cannot read; an error with a string `code` keeps its
 * code (`missing_user_records` and `missing_assistant_records` mean the log holds no
 * conversation yet, which the registry reports as empty rather than as a failure). With `chunk`,
 * the transcript is the bytes of a log past a point already normalized: the result is that
 * chunk's records without a meta record, and a log cut at line boundaries must normalize, chunk
 * by chunk, to the records the whole log does.
 *
 * An adapter whose transcripts record what each model call cost returns `NormalizedTranscript`:
 * the records, each assistant or reasoning record naming its call in `llm_call`, and the calls
 * (model, token usage, request id). Raw transcripts are not stored (X6.3), so what the adapter
 * leaves out here is gone for good (X6.2). */
export interface FormatAdapter {
  /** The format's name: the `format` a session is filed under and what archive ids derive from. */
  readonly source: string;
  /** Whether a log in this format can arrive in chunks. */
  readonly chunkable: boolean;
  /** The adapter's normalizer version: what the records a transcript normalizes to depend on,
   * as dotted numbers compared one by one (`1+trajectory.0.4.4` is 1, 0, 3, 0). Raise it with
   * any change that alters the records of a transcript already stored: sessions built by an
   * older one are `stale`, and the uploader sends them again to be rebuilt (X4.9). `1` when
   * omitted. */
  readonly version?: string;
  readonly detect?: FormatDetection;
  normalize(
    transcript: string,
    chunk?: Chunk,
    hints?: NormalizeHints,
  ): NormalizedRecord[] | NormalizedTranscript;
  /** For a format that also arrives as span sets (OTLP, Datadog): how its spans are grouped,
   * normalized and assembled (X4.2). A format without it takes logs only. */
  readonly spans?: SpanAdapter;
  /** For a whole-document format whose documents can embed other sessions: the document split
   * into its own session and theirs, each stored as a session of its own with
   * `parent_session_id`; `undefined` when it embeds none. Throws, as `normalize` does, for a
   * document it refuses. */
  split?(transcript: string, sessionKey: string): FormatSplit | undefined;
  /** The parent session a log names (a Droid subagent's first line), for uploads that name none. */
  parent?(transcript: string): string | undefined;
}
