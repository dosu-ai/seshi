import * as z from "zod";
import { bytes } from "../units";

export const limitsSection = z
  .strictObject({
    max_records: z.int().positive().default(50_000).describe("Records in one trace."),
    max_records_bytes: bytes().prefault("32MiB").describe("JSON bytes of one trace's records."),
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
  })
  .prefault({})
  .describe(
    "Size caps, past which a session is refused (422) or an OTLP request (413), and how much ingest one instance takes in at once (429).",
  );

export type LimitsSection = z.output<typeof limitsSection>;
