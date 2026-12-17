import { DEFAULT_MAX_TOOL_CHARS, MIN_MAX_TOOL_CHARS } from "@seshi/model";
import * as z from "zod";
import { bytes } from "../units";

export const limitsSection = z
  .strictObject({
    max_records: z
      .int()
      .positive()
      .default(50_000)
      .describe("Records in one trace; an upload with more is stored as several traces."),
    max_records_bytes: bytes()
      .prefault("32MiB")
      .describe(
        "JSON bytes of one trace's records; an upload with more is stored as several traces, and only one record larger than this is refused.",
      ),
    max_upload_bytes: bytes()
      .prefault("256MiB")
      .describe("Bytes of one upload's transcript as sent, before any gzip of the request."),
    max_otlp_bytes: bytes()
      .prefault("64MiB")
      .describe("Bytes of one OTLP request body as sent (gzipped or not); past it, 413."),
    max_otlp_inflated_bytes: bytes()
      .prefault("256MiB")
      .describe("Bytes of one gzipped OTLP request body once inflated; past it, 413."),
    max_concurrent_ingest: z
      .int()
      .min(0)
      .default(8)
      .describe(
        "Uploads (POST /v1/sessions) and OTLP requests one instance takes in at once; past it a request is answered 429 with Retry-After, before its body is read, and seshi's uploader tries again later. It bounds the memory and CPU a backfill from many machines takes. 0 for no bound.",
      ),
    max_ingest_bytes: bytes()
      .prefault("512MiB")
      .describe(
        "Bytes of those requests' bodies one instance holds at once, counted as they are read (a gzipped body at its inflated size); past it, 429 with Retry-After, at the door or while the body is read. A request is always let in when none is in flight, and the oldest in flight may always grow, whatever its size. 0 for no bound.",
      ),
    max_tool_chars: z
      .int()
      .refine((n) => n === 0 || n >= MIN_MAX_TOOL_CHARS, {
        message: `0 for no cap, or at least ${MIN_MAX_TOOL_CHARS}`,
      })
      .default(DEFAULT_MAX_TOOL_CHARS)
      .describe(
        "Characters (code points) normalization keeps of one tool result, in a log format read through @letta-ai/trajectory (every agent's log and ATIF; OTLP spans are kept as sent), and of one tool call's arguments (never fewer than 20,000): a safety cap against a runaway output (search cuts what it indexes; model review reads it all, in windows). Past it a result keeps its head and tail with the cut marked, and its size before the cut is kept. Applies to sessions stored after a change; 0 for no cap, else at least 1024.",
      ),
  })
  .prefault({})
  .describe(
    "Size caps: past max_upload_bytes a session is refused (422), past the record caps it is stored as several traces, past the OTLP caps a request is refused (413), past max_tool_chars a tool result in an agent's log is cut; and how much ingest one instance takes in at once (429).",
  );

export type LimitsSection = z.output<typeof limitsSection>;
