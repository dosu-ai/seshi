import * as z from "zod";
import { duration } from "../units";

export const workerSection = z
  .strictObject({
    heartbeat_interval: duration()
      .prefault("1m")
      .describe("How often the worker writes worker/heartbeat.json (X7.5)."),
    assembly_interval: duration()
      .prefault("30s")
      .describe(
        "How often the span assembler looks for sessions whose spans have gone quiet (F4.4, X7.4).",
      ),
    more_delay: duration()
      .prefault("1s")
      .describe(
        "How long a job waits before its next run when its last one stopped with more to do: a source's backfill, the search indexer catching up, the span assembler. It paces a long backfill so the worker gets a pause between runs; 0 runs again at once. Never past the job's own interval.",
      ),
  })
  .prefault({})
  .describe("Background jobs (X7).");

export type WorkerSection = z.output<typeof workerSection>;
