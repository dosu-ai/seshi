import { DEFAULT_MAX_TOOL_CHARS } from "@seshi/model";

export interface Limits {
  max_records: number;
  /** JSON bytes of the records array. */
  max_records_bytes: number;
  /** Bytes of one upload's transcript (the envelope's log text), uncompressed. */
  max_upload_bytes: number;
  /** Bytes of one `POST /otlp/v1/traces` body as sent, gzipped or not (F4.1); past it the
   * request is answered 413. `DEFAULT_LIMITS`' when absent. */
  max_otlp_bytes?: number;
  /** Bytes of a gzipped OTLP body once inflated; inflating stops there and answers 413. */
  max_otlp_inflated_bytes?: number;
  /** Uploads and OTLP requests taken in at once; past it a request is answered 429 with
   * `Retry-After`. 0 for no bound. `DEFAULT_LIMITS`' when absent. */
  max_concurrent_ingest?: number;
  /** Bytes of the bodies of those requests, as declared, taken in at once; past it, 429. One
   * request is always let in when none is in flight. 0 for no bound. */
  max_ingest_bytes?: number;
  /** Code points normalization keeps of one tool result or one tool call's arguments, a safety
   * cap; past it a result keeps its head and tail. 0 for no cap. `DEFAULT_LIMITS`' when absent. */
  max_tool_chars?: number;
}

export const DEFAULT_LIMITS: Readonly<Limits> = Object.freeze({
  max_records: 50_000,
  max_records_bytes: 32 * 1024 * 1024,
  max_upload_bytes: 256 * 1024 * 1024,
  max_otlp_bytes: 64 * 1024 * 1024,
  max_otlp_inflated_bytes: 256 * 1024 * 1024,
  max_concurrent_ingest: 8,
  max_ingest_bytes: 512 * 1024 * 1024,
  max_tool_chars: DEFAULT_MAX_TOOL_CHARS,
});
