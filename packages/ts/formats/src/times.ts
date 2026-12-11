import type { NormalizedRecord, NormalizeHints } from "@seshi/model";

/** The times `@letta-ai/trajectory` makes up for a log that records none: its first record at
 * 2026-01-01T00:00:00Z and each one 15 seconds after the last (`fillTimestamps`; its public
 * `sourceContext` takes no start time to use instead). */
const SYNTH_BASE_MS = Date.UTC(2026, 0, 1);
const SYNTH_STEP_MS = 15_000;

/** How far apart records with no time of their own are put: short, so a turn of many records
 * rarely runs past the next dated one. */
export const REAL_STEP_MS = 1_000;

/** Where a session's records start when nothing dates its first one: the library's own start,
 * so such a session still reads as undated. */
export const UNDATED_START_MS = SYNTH_BASE_MS;

/** Whether `body` carries exactly the library's made-up times: the series it synthesizes,
 * starting over in each chunk. */
function synthesized(body: readonly NormalizedRecord[]): boolean {
  return (
    body.length > 0 &&
    body.every(
      (record, i) =>
        (record as { timestamp?: unknown }).timestamp ===
        new Date(SYNTH_BASE_MS + SYNTH_STEP_MS * i).toISOString(),
    )
  );
}

const valid = (date: Date | undefined): number | undefined => {
  const ms = date?.getTime();
  return ms !== undefined && Number.isFinite(ms) ? ms : undefined;
};

/** `records` with the library's made-up times replaced by real ones, when the library made them
 * up. A record `timeOf` dates (Cursor's `<timestamp>` tag in a user message) gets that time;
 * every other record is `REAL_STEP_MS` after the one before it. No record is put before the
 * one before it, so a time is never earlier than its predecessor's.
 *
 * A record's time depends only on the records before it, never on later ones, so a time once
 * stored never changes: a log normalizes chunk by chunk to the times it does whole, and a later
 * upload always extends the session's stored records (their prefix hash covers the times). A
 * chunk follows `hints.after`, the time of the session's last stored record. Otherwise the first
 * record starts the count: its own time when it is dated, else `hints.file_time`, else
 * `UNDATED_START_MS`. So a log whose first records carry no tag keeps placeholder times for them
 * even once a later record is dated; they are never counted back from it, which would re-date
 * records a session has already stored. When the log has times of its own, the records are
 * returned as they are. Only the input and the hints decide the output: the current time is
 * never read. */
export function withRealTimes(
  records: NormalizedRecord[],
  timeOf: (record: NormalizedRecord) => Date | undefined,
  hints: NormalizeHints = {},
): NormalizedRecord[] {
  const at = records.flatMap((record, i) => (record.role === "meta" ? [] : [i]));
  const body = at.map((i) => records[i] as NormalizedRecord);
  if (!synthesized(body)) return records;
  const dated = body.map((record) => valid(timeOf(record)));
  // The time just before the first record.
  let prev =
    valid(hints.after) ?? (dated[0] ?? valid(hints.file_time) ?? UNDATED_START_MS) - REAL_STEP_MS;
  const out = [...records];
  for (const [k, i] of at.entries()) {
    const own = dated[k];
    prev = own === undefined ? prev + REAL_STEP_MS : Math.max(own, prev);
    out[i] = {
      ...(records[i] as NormalizedRecord),
      timestamp: new Date(prev).toISOString(),
    } as NormalizedRecord;
  }
  return out;
}
