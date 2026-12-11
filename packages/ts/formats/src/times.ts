import type { NormalizedRecord, NormalizeHints } from "@seshi/model";

/** The times `@letta-ai/trajectory` makes up for a log that records none: its first record at
 * 2026-01-01T00:00:00Z and each one 15 seconds after the last (`fillTimestamps`; its public
 * `sourceContext` takes no start time to use instead). */
const SYNTH_BASE_MS = Date.UTC(2026, 0, 1);
const SYNTH_STEP_MS = 15_000;

/** How far apart records with no time of their own are put: short, so a turn of many records
 * rarely runs past the next dated one. */
export const REAL_STEP_MS = 1_000;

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
 * Where the first records come before any dated one, they are counted back from it; in a chunk,
 * they follow `hints.after`, the time of the session's last stored record, so a log normalizes
 * chunk by chunk to the times it does whole. With no dated record and no `after`,
 * `hints.file_time` dates the first record. With none of these, or when the log has times of
 * its own, the records are returned as they are. Only the input and the hints decide the
 * output: the current time is never read. */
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
  let prev = valid(hints.after);
  if (prev === undefined) {
    const first = dated.findIndex((ms) => ms !== undefined);
    const fileTime = valid(hints.file_time);
    if (first !== -1) prev = (dated[first] as number) - REAL_STEP_MS * (first + 1);
    else if (fileTime !== undefined) prev = fileTime - REAL_STEP_MS;
    else return records;
  }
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
