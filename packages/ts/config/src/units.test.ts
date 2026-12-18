import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  bytes,
  duration,
  durationPatternUpTo,
  formatBytes,
  formatDuration,
  parseBytes,
  parseDuration,
  parseTime,
} from "./units";

describe("times", () => {
  it("reads a date or an RFC 3339 time", () => {
    expect(parseTime("2026-11-01")).toBe(Date.UTC(2026, 10, 1));
    expect(parseTime("2026-11-01T10:00:00Z")).toBe(Date.UTC(2026, 10, 1, 10));
    expect(parseTime("2026-11-01T10:00:00.5+02:00")).toBe(Date.UTC(2026, 10, 1, 8, 0, 0, 500));
    expect(parseTime("2026-11-01t23:59z")).toBe(Date.UTC(2026, 10, 1, 23, 59));
    // Trimmed, as a duration is.
    expect(parseTime(" 2026-11-01\n")).toBe(Date.UTC(2026, 10, 1));
    // Year 0 is a leap year, and years 0 to 99 are not 1900 to 1999.
    expect(parseTime("0000-02-29")).toBe(Date.parse("0000-02-29T00:00:00Z"));
    expect(parseTime("0050-06-15T10:00:00Z")).toBe(Date.parse("0050-06-15T10:00:00Z"));
    expect(parseTime("0050-06-15 10:00:00Z")).toBe(Date.parse("0050-06-15T10:00:00Z"));
    expect(parseTime("0001-01-01 00:00z")).toBe(Date.parse("0001-01-01T00:00:00Z"));
    expect(parseTime("2026-11-01 10:00:00+02:00")).toBe(Date.UTC(2026, 10, 1, 8));
    expect(parseTime("9999-12-31T23:59:59.999Z")).toBe(Date.parse("9999-12-31T23:59:59.999Z"));
  });

  it("reads nothing else", () => {
    for (const text of [
      "7",
      "2026",
      "2026-11-01junk",
      "2026-11-01 10:00 PM",
      "2026-02-30",
      // No offset: the machine's time zone would decide.
      "2026-11-01T10:00:00",
      "2026-11-01T24:00:00Z",
      "2026-11-01T10:60:00Z",
      "12/01/2026",
      "Dec 1 2026",
      "0001-02-29",
      // Past year 9999, or before year 0, in UTC.
      "9999-12-31T23:59:59-23:59",
      "0000-01-01T00:00:00+00:01",
    ]) {
      expect(parseTime(text)).toBeUndefined();
    }
  });
});

describe("durations", () => {
  it("parses every unit", () => {
    expect(parseDuration("250ms")).toBe(250);
    expect(parseDuration("90s")).toBe(90_000);
    expect(parseDuration("10m")).toBe(600_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("30d")).toBe(30 * 86_400_000);
    expect(parseDuration("2w")).toBe(14 * 86_400_000);
    expect(parseDuration(" 5m ")).toBe(300_000);
  });

  it("refuses what is not one", () => {
    for (const text of ["", "10", "m", "1.5h", "-1s", "10 years", "1y"]) {
      expect(parseDuration(text)).toBeUndefined();
    }
  });

  it("formats with the largest exact unit up to days", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(30 * 86_400_000)).toBe("30d");
    expect(formatDuration(7 * 86_400_000)).toBe("7d");
    expect(formatDuration(90 * 60_000)).toBe("90m");
    expect(formatDuration(1500)).toBe("1500ms");
  });

  it("is a schema field taking a string or milliseconds", () => {
    const schema = duration();
    expect(schema.parse("2m")).toBe(120_000);
    expect(schema.parse(500)).toBe(500);
    expect(schema.safeParse("2 minutes").success).toBe(false);
    expect(schema.safeParse(-1).success).toBe(false);
    expect(z.toJSONSchema(schema, { io: "input" })).toMatchObject({ "x-seshi-format": "duration" });
  });

  it("with a most, refuses a longer one in both forms, and publishes that bound", () => {
    const schema = duration({ max: 60_000 });
    for (const ok of ["0s", "0ms", "00s", "0h", "0w", "1m", "60s", "060s", "60000ms", 0, 60_000]) {
      expect(schema.safeParse(ok).success, String(ok)).toBe(true);
    }
    for (const long of ["60001ms", "61s", "100s", "2m", "1h", "1d", "1w", 60_001]) {
      expect(schema.safeParse(long).success, String(long)).toBe(false);
    }
    expect(z.toJSONSchema(schema, { io: "input" })).toMatchObject({
      anyOf: [{ pattern: durationPatternUpTo(60_000).source }, { maximum: 60_000 }],
    });
  });

  it("matches every duration up to the most and none past it", () => {
    for (const max of [0, 1, 999, 1_000, 60_000, 90_000, 3_600_000]) {
      const pattern = durationPatternUpTo(max);
      for (const unit of ["ms", "s", "m", "h", "d", "w"]) {
        for (let n = 0; n <= 1_200; n++) {
          const text = `${n}${unit}`;
          expect(pattern.test(text), `${text} against ${max}`).toBe(
            (parseDuration(text) as number) <= max,
          );
        }
      }
    }
  });
});

describe("sizes", () => {
  it("parses decimal and binary units", () => {
    expect(parseBytes("512B")).toBe(512);
    expect(parseBytes("2KB")).toBe(2000);
    expect(parseBytes("32MiB")).toBe(32 * 1024 * 1024);
    expect(parseBytes("1 GiB")).toBe(1024 ** 3);
    expect(parseBytes("3MB")).toBe(3_000_000);
    expect(parseBytes("1.5MiB")).toBeUndefined();
    expect(parseBytes("32mib")).toBeUndefined();
  });

  it("formats with the largest exact binary unit", () => {
    expect(formatBytes(0)).toBe("0B");
    expect(formatBytes(64 * 1024 * 1024)).toBe("64MiB");
    expect(formatBytes(1536)).toBe("1536B");
    expect(formatBytes(2048)).toBe("2KiB");
  });

  it("is a schema field taking a string or bytes", () => {
    const schema = bytes();
    expect(schema.parse("1KiB")).toBe(1024);
    expect(schema.parse(10)).toBe(10);
    expect(schema.safeParse("lots").success).toBe(false);
  });

  it("refuses a size past 2^53 bytes, which no number holds exactly", () => {
    expect(bytes().safeParse(`${"9".repeat(309)}B`).success).toBe(false);
    expect(bytes().safeParse("9000000GiB").success).toBe(false);
    expect(bytes().parse("8000000GiB")).toBe(8_000_000 * 1024 ** 3);
    expect(bytes().parse("8GiB")).toBe(8 * 1024 ** 3);
  });

  it("refuses a size under min in either form, and publishes the floor for a number", () => {
    const schema = bytes({ min: 4 * 1024 ** 2 });
    expect(schema.parse("4MiB")).toBe(4 * 1024 ** 2);
    expect(schema.safeParse("1MiB").error?.issues[0]?.message).toBe("must be at least 4MiB");
    expect(schema.safeParse(0).error?.issues[0]?.message).toBe("must be at least 4MiB");
    const json = z.toJSONSchema(schema, { io: "input" }) as {
      anyOf: { type: string; minimum?: number }[];
    };
    expect(json.anyOf.find((s) => s.type === "integer")?.minimum).toBe(4 * 1024 ** 2);
  });
});
