import type { NormalizedRecord } from "@seshi/model";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Cursor's tag on a user message: `<timestamp>Wednesday, Dec 9, 2026, 2:38 PM (UTC-8)</timestamp>`,
 * the weekday optional, the month spelt out or cut to three letters, the offset `UTC`, `UTC+5`
 * or `UTC+5:30`. */
const TAG =
  /<timestamp>\s*(?:[A-Za-z]+,\s*)?([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp][Mm])?\s*\(\s*(?:UTC|GMT)\s*(?:([+-−])\s*(\d{1,2})(?::?(\d{2}))?)?\s*\)\s*<\/timestamp>/;

/** The time the first `<timestamp>` tag in `text` names, in UTC, its offset applied; `undefined`
 * when there is none or it does not parse. */
export function cursorTimestamp(text: string): Date | undefined {
  const m = TAG.exec(text);
  if (!m) return undefined;
  const [, monthName, day, year, hour, minute, second, meridiem, sign, offH, offM] = m;
  const month = MONTHS.indexOf((monthName as string).slice(0, 3).toLowerCase());
  if (month === -1) return undefined;
  let h = Number(hour);
  if (meridiem) {
    if (h < 1 || h > 12) return undefined;
    h = (h % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  } else if (h > 23) return undefined;
  const d = Number(day);
  const min = Number(minute);
  const s = Number(second ?? 0);
  if (d < 1 || d > 31 || min > 59 || s > 59) return undefined;
  const offset = sign ? (sign === "+" ? 1 : -1) * (Number(offH) * 60 + Number(offM ?? 0)) : 0;
  const local = Date.UTC(Number(year), month, d, h, min, s);
  // A day past the month's end (Feb 30) rolls over in Date.UTC: refuse it.
  if (new Date(local).getUTCDate() !== d) return undefined;
  return new Date(local - offset * 60_000);
}

/** The time a Cursor user record says it was written: its `<timestamp>` tag. */
export function cursorRecordTime(record: NormalizedRecord): Date | undefined {
  if (record.role !== "user") return undefined;
  const content = (record as { content?: unknown }).content;
  return typeof content === "string" ? cursorTimestamp(content) : undefined;
}
