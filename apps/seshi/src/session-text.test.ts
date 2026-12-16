import { describe, expect, it } from "vitest";
import { timeMs, timeOrAge } from "./session-text";

describe("timeMs", () => {
  it("reads a date or an RFC 3339 time", () => {
    expect(timeMs("2026-11-01")).toBe(Date.UTC(2026, 10, 1));
    expect(timeMs("2026-11-01T10:00:00Z")).toBe(Date.UTC(2026, 10, 1, 10));
    expect(timeMs("2026-11-01T10:00:00.5+02:00")).toBe(Date.UTC(2026, 10, 1, 8, 0, 0, 500));
  });

  it("reads nothing else", () => {
    for (const value of [
      "7",
      "2026",
      "2026-11-01junk",
      "2026-11-01 10:00 PM",
      "2026-02-30",
      "12/01/2026",
      "Dec 1 2026",
    ]) {
      expect(timeMs(value)).toBeUndefined();
    }
  });
});

describe("timeOrAge", () => {
  it("takes an age back from now, or a time", () => {
    const now = new Date(Date.UTC(2026, 10, 8));
    expect(timeOrAge("7d", now)).toBe("2026-11-01T00:00:00.000Z");
    expect(timeOrAge("2026-11-01", now)).toBe("2026-11-01T00:00:00.000Z");
    expect(timeOrAge("7", now)).toBeUndefined();
  });
});
