import type { NormalizedRecord } from "@seshi/model";
import { describe, expect, it } from "vitest";
import { withRealTimes } from "./times";

const synth = (i: number) => new Date(Date.UTC(2026, 0, 1) + 15_000 * i).toISOString();
const meta = { role: "meta", source: "cursor" } as unknown as NormalizedRecord;
const rec = (content: string, timestamp: string) =>
  ({ role: "user", content, timestamp }) as unknown as NormalizedRecord;
const made = (...contents: string[]) => [meta, ...contents.map((c, i) => rec(c, synth(i)))];
const dateOf = (r: NormalizedRecord) => {
  const c = (r as { content: string }).content;
  return c.startsWith("@") ? new Date(c.slice(1)) : undefined;
};
const times = (records: NormalizedRecord[]) =>
  records.slice(1).map((r) => (r as { timestamp: string }).timestamp);

describe("withRealTimes", () => {
  it("dates from the first dated record on, never counting earlier records back from it", () => {
    expect(times(withRealTimes(made("@2026-12-09T22:38:00Z", "a", "b"), dateOf))).toEqual([
      "2026-12-09T22:38:00.000Z",
      "2026-12-09T22:38:01.000Z",
      "2026-12-09T22:38:02.000Z",
    ]);
    // Records before the first dated one keep placeholder times: a later record never re-dates
    // records a session may already have stored.
    expect(times(withRealTimes(made("a", "b", "@2026-12-09T22:38:00Z", "c"), dateOf))).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:01.000Z",
      "2026-12-09T22:38:00.000Z",
      "2026-12-09T22:38:01.000Z",
    ]);
  });

  it("gives an undated log the same times in chunks as whole, wherever the first tag falls", () => {
    const all = made("a", "b", "@2026-12-09T22:38:00Z", "c", "d");
    const whole = times(withRealTimes(all, dateOf));
    for (let cut = 1; cut < all.length - 1; cut++) {
      const head = times(withRealTimes(all.slice(0, cut + 1), dateOf));
      // A chunk starts the library's series over and has no meta record.
      const tail = all
        .slice(cut + 1)
        .map((r, i) => rec((r as { content: string }).content, synth(i)));
      const rest = withRealTimes(tail, dateOf, {
        after: new Date(head[head.length - 1] as string),
      });
      expect([...head, ...rest.map((r) => (r as { timestamp: string }).timestamp)]).toEqual(whole);
    }
  });

  it("leaves times the log recorded itself alone", () => {
    const own = [meta, rec("@2026-12-09T22:38:00Z", "2026-12-01T00:00:00.000Z")];
    expect(withRealTimes(own, dateOf)).toBe(own);
  });

  it("puts undated records a second apart from 2026-01-01 when nothing dates them", () => {
    expect(times(withRealTimes(made("a", "b"), dateOf))).toEqual([
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:01.000Z",
    ]);
  });

  it("prefers a dated record to the file time, and follows `after` in a chunk", () => {
    const records = made("a", "@2026-12-09T22:38:00Z");
    const file_time = new Date("2026-01-05T00:00:00Z");
    expect(times(withRealTimes(records, dateOf, { file_time }))[1]).toBe(
      "2026-12-09T22:38:00.000Z",
    );
    expect(times(withRealTimes(made("a", "b"), dateOf, { file_time }))).toEqual([
      "2026-01-05T00:00:00.000Z",
      "2026-01-05T00:00:01.000Z",
    ]);
    expect(
      times(
        withRealTimes(made("a"), dateOf, { after: new Date("2026-12-09T22:40:00Z"), file_time }),
      ),
    ).toEqual(["2026-12-09T22:40:01.000Z"]);
  });
});
