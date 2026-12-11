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
  it("counts records before the first dated one back from it", () => {
    expect(times(withRealTimes(made("a", "b", "@2026-12-09T22:38:00Z", "c"), dateOf))).toEqual([
      "2026-12-09T22:37:58.000Z",
      "2026-12-09T22:37:59.000Z",
      "2026-12-09T22:38:00.000Z",
      "2026-12-09T22:38:01.000Z",
    ]);
  });

  it("leaves times the log recorded itself alone", () => {
    const own = [meta, rec("@2026-12-09T22:38:00Z", "2026-12-01T00:00:00.000Z")];
    expect(withRealTimes(own, dateOf)).toBe(own);
  });

  it("leaves made-up times alone when nothing dates them", () => {
    const records = made("a", "b");
    expect(withRealTimes(records, dateOf)).toBe(records);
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
