import { describe, expect, it } from "vitest";
import { timeOrAge } from "./session-text";

describe("timeOrAge", () => {
  it("takes an age back from now, or a time", () => {
    const now = new Date(Date.UTC(2026, 10, 8));
    expect(timeOrAge("7d", now)).toBe("2026-11-01T00:00:00.000Z");
    expect(timeOrAge("2026-11-01", now)).toBe("2026-11-01T00:00:00.000Z");
    expect(timeOrAge("7", now)).toBeUndefined();
    expect(timeOrAge("2026-11-01T10:00:00", now)).toBeUndefined();
  });
});
