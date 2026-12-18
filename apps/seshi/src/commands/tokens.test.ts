import { describe, expect, it } from "vitest";
import { expiresAt } from "./tokens";

describe("--expires (seshi tokens create, seshi invite)", () => {
  const now = new Date("2026-12-17T00:00:00Z");

  it("takes an age, a date or a time with its offset", () => {
    expect(expiresAt("30d", now)).toBe("2027-01-16T00:00:00.000Z");
    expect(expiresAt("2099-01-01", now)).toBe("2099-01-01T00:00:00.000Z");
    expect(expiresAt("2099-01-01T10:00:00Z", now)).toBe("2099-01-01T10:00:00.000Z");
  });

  it("refuses anything else rather than read it as another time", () => {
    // Not June 2099, nor a time in whatever zone this machine is in.
    for (const value of ["2099-01-01junk", "2099-01-01T10:00:00"]) {
      expect(() => expiresAt(value, now), value).toThrow("a time with its offset");
    }
  });

  it("refuses an age that ends past the year 9999", () => {
    for (const value of ["3000000d", "1000000000d"]) {
      expect(() => expiresAt(value, now), value).toThrow("before the year 10000");
    }
    expect(expiresAt("2000000d", now)).toMatch(/^\d{4}-/);
  });
});
