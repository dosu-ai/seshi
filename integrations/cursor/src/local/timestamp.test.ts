import { normalized } from "@seshi/formats/testing";
import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { CURSOR_FORMAT } from "./adapter";
import { cursorTimestamp } from "./timestamp";

const line = (row: unknown) => `${JSON.stringify(row)}\n`;
const user = (text: string) =>
  line({ role: "user", message: { content: [{ type: "text", text }] } });
const assistant = (text: string) =>
  line({ role: "assistant", message: { content: [{ type: "text", text }] } });
const tagged = (when: string, text: string) =>
  user(`<timestamp>${when}</timestamp>\n<user_query>\n${text}\n</user_query>`);

const times = (records: readonly NormalizedRecord[]) =>
  records.filter((r) => r.role !== "meta").map((r) => (r as { timestamp: string }).timestamp);

function records(transcript: string, hints?: Parameters<typeof CURSOR_FORMAT.normalize>[2]) {
  const out = CURSOR_FORMAT.normalize(transcript, undefined, hints);
  return Array.isArray(out) ? out : out.records;
}

describe("cursorTimestamp", () => {
  it("reads Cursor's tag, applying its UTC offset", () => {
    expect(
      cursorTimestamp("<timestamp>Wednesday, Dec 9, 2026, 2:38 PM (UTC-8)</timestamp>"),
    ).toEqual(new Date("2026-12-09T22:38:00.000Z"));
    // Past midnight UTC: the day moves on.
    expect(
      cursorTimestamp("<timestamp>Thursday, Dec 31, 2026, 11:05 PM (UTC-5)</timestamp>"),
    ).toEqual(new Date("2027-01-01T04:05:00.000Z"));
    expect(
      cursorTimestamp("<timestamp>Friday, Nov 20, 2026, 9:00 AM (UTC+5:30)</timestamp>"),
    ).toEqual(new Date("2026-11-20T03:30:00.000Z"));
    expect(cursorTimestamp("<timestamp>Friday, Nov 20, 2026, 9:00 AM (UTC)</timestamp>")).toEqual(
      new Date("2026-11-20T09:00:00.000Z"),
    );
  });

  it("reads 12 AM as midnight and 12 PM as noon, and a spelt-out month", () => {
    expect(
      cursorTimestamp("<timestamp>Monday, March 2, 2026, 12:10 AM (UTC+1)</timestamp>"),
    ).toEqual(new Date("2026-03-01T23:10:00.000Z"));
    expect(
      cursorTimestamp("<timestamp>Monday, March 2, 2026, 12:10 PM (UTC+1)</timestamp>"),
    ).toEqual(new Date("2026-03-02T11:10:00.000Z"));
  });

  it("finds the first tag in a message and refuses what is not a date", () => {
    expect(
      cursorTimestamp(
        "x <timestamp>Tuesday, Dec 8, 2026, 8:00 AM (UTC-8)</timestamp> <timestamp>Tuesday, Dec 8, 2026, 9:00 AM (UTC-8)</timestamp>",
      ),
    ).toEqual(new Date("2026-12-08T16:00:00.000Z"));
    expect(cursorTimestamp("no tag here")).toBeUndefined();
    expect(
      cursorTimestamp("<timestamp>Monday, Feb 30, 2026, 1:00 PM (UTC)</timestamp>"),
    ).toBeUndefined();
    expect(
      cursorTimestamp("<timestamp>Monday, Foo 3, 2026, 1:00 PM (UTC)</timestamp>"),
    ).toBeUndefined();
    expect(
      cursorTimestamp("<timestamp>Monday, Feb 3, 2026, 13:00 PM (UTC)</timestamp>"),
    ).toBeUndefined();
  });
});

describe("Cursor record times", () => {
  const transcript =
    tagged("Wednesday, Dec 9, 2026, 2:38 PM (UTC-8)", "first") +
    assistant("one") +
    assistant("two") +
    tagged("Wednesday, Dec 9, 2026, 2:41 PM (UTC-8)", "second") +
    assistant("three");

  it("dates a tagged transcript from its tags, not 2026-01-01", () => {
    expect(times(normalized(CURSOR_FORMAT, transcript))).toEqual([
      "2026-12-09T22:38:00.000Z",
      "2026-12-09T22:38:01.000Z",
      "2026-12-09T22:38:02.000Z",
      "2026-12-09T22:41:00.000Z",
      "2026-12-09T22:41:01.000Z",
    ]);
  });

  it("is deterministic, and ignores the file time when the transcript is tagged", () => {
    const fileTime = new Date("2026-06-01T00:00:00.000Z");
    expect(records(transcript, { file_time: fileTime })).toEqual(
      normalized(CURSOR_FORMAT, transcript),
    );
    expect(normalized(CURSOR_FORMAT, transcript)).toEqual(normalized(CURSOR_FORMAT, transcript));
  });

  it("dates an untagged transcript from the file time, when the caller has one", () => {
    const untagged = user("hi") + assistant("hello") + assistant("done");
    expect(times(records(untagged, { file_time: new Date("2026-12-09T22:38:00.000Z") }))).toEqual([
      "2026-12-09T22:38:00.000Z",
      "2026-12-09T22:38:01.000Z",
      "2026-12-09T22:38:02.000Z",
    ]);
    // Without one there is nothing to date it from: placeholder times from 2026-01-01.
    expect(times(normalized(CURSOR_FORMAT, untagged))).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:01.000Z",
      "2026-01-01T00:00:02.000Z",
    ]);
  });

  it("never puts a record before the one before it", () => {
    const fast =
      tagged("Wednesday, Dec 9, 2026, 2:38 PM (UTC-8)", "go") +
      assistant("a").repeat(70) +
      tagged("Wednesday, Dec 9, 2026, 2:39 PM (UTC-8)", "again");
    const ts = times(normalized(CURSOR_FORMAT, fast)).map((t) => Date.parse(t));
    for (let i = 1; i < ts.length; i++) expect(ts[i]).toBeGreaterThanOrEqual(ts[i - 1] as number);
  });

  it("gives a log the same times chunk by chunk as whole", () => {
    const head =
      tagged("Wednesday, Dec 9, 2026, 2:38 PM (UTC-8)", "first") +
      assistant("one") +
      assistant("two");
    const tail =
      assistant("three") +
      tagged("Wednesday, Dec 9, 2026, 2:45 PM (UTC-8)", "second") +
      assistant("four");
    const whole = times(normalized(CURSOR_FORMAT, head + tail));
    const first = times(normalized(CURSOR_FORMAT, head));
    const out = CURSOR_FORMAT.normalize(
      tail,
      { offset: new TextEncoder().encode(head).length, session_id: "s" },
      { after: new Date(first[first.length - 1] as string) },
    );
    const rest = times(Array.isArray(out) ? out : out.records);
    expect([...first, ...rest]).toEqual(whole);
  });

  it("keeps an untagged start's times when a later chunk brings the first tag", () => {
    const head = user("hi") + assistant("hello");
    const tail =
      tagged("Wednesday, Dec 9, 2026, 2:38 PM (UTC-8)", "now tagged") + assistant("again");
    const whole = times(normalized(CURSOR_FORMAT, head + tail));
    const first = times(normalized(CURSOR_FORMAT, head));
    const out = CURSOR_FORMAT.normalize(
      tail,
      { offset: new TextEncoder().encode(head).length, session_id: "s" },
      { after: new Date(first[first.length - 1] as string) },
    );
    const rest = times(Array.isArray(out) ? out : out.records);
    expect([...first, ...rest]).toEqual(whole);
    expect(whole).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:01.000Z",
      "2026-12-09T22:38:00.000Z",
      "2026-12-09T22:38:01.000Z",
    ]);
  });
});
