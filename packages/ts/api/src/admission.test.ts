import { describe, expect, it } from "vitest";
import { INGEST_RETRY_AFTER_S, IngestBusy, IngestGate, ingestRetryAfter } from "./admission";

describe("IngestGate", () => {
  it("lets in up to its request count, and one more once a slot is given back", () => {
    const gate = new IngestGate(2, 0);
    const a = gate.enter(10);
    const b = gate.enter(10);
    expect(a && b).toBeTruthy();
    expect(gate.enter(10)).toBeUndefined();
    a?.leave();
    a?.leave(); // a second give-back changes nothing
    expect(gate.inFlight).toEqual({ requests: 1, bytes: 10 });
    expect(gate.enter(10)).toBeDefined();
  });

  it("bounds the bytes in flight, but always lets one request in when none is", () => {
    const gate = new IngestGate(0, 100);
    const big = gate.enter(500);
    expect(big).toBeDefined();
    expect(gate.enter(1)).toBeUndefined();
    big?.leave();
    const a = gate.enter(60);
    expect(gate.enter(50)).toBeUndefined();
    expect(gate.enter(40)).toBeDefined();
    a?.leave();
    expect(gate.inFlight).toEqual({ requests: 1, bytes: 40 });
  });

  it("counts a body as it is read, past what it declared (a gzipped or chunked one)", () => {
    const gate = new IngestGate(0, 100);
    const a = gate.enter(0);
    a?.reach(30);
    a?.reach(70);
    a?.reach(50); // never shrinks
    expect(gate.inFlight).toEqual({ requests: 1, bytes: 70 });
    expect(gate.enter(40)).toBeUndefined();
    const b = gate.enter(10);
    expect(b).toBeDefined();
    expect(gate.inFlight.bytes).toBe(80);
  });

  it("refuses a body that grows past the bytes, unless it is the oldest in flight", () => {
    const gate = new IngestGate(0, 100);
    const oldest = gate.enter(10);
    const next = gate.enter(10);
    expect(() => next?.reach(95)).toThrow(IngestBusy);
    expect(gate.inFlight.bytes).toBe(20);
    // The oldest may always grow, so a large upload is never starved.
    oldest?.reach(500);
    expect(gate.inFlight.bytes).toBe(510);
    next?.leave();
    oldest?.leave();
    expect(gate.inFlight).toEqual({ requests: 0, bytes: 0 });
  });

  it("makes the next request the oldest once those before it leave", () => {
    const gate = new IngestGate(0, 100);
    const first = gate.enter(50);
    const second = gate.enter(50);
    expect(() => second?.reach(200)).toThrow(IngestBusy);
    first?.leave();
    second?.reach(200);
    expect(gate.inFlight).toEqual({ requests: 1, bytes: 200 });
  });

  it("ignores growth after leaving", () => {
    const gate = new IngestGate(0, 100);
    const a = gate.enter(10);
    a?.leave();
    a?.reach(50);
    expect(gate.inFlight).toEqual({ requests: 0, bytes: 0 });
  });

  it("bounds nothing at 0", () => {
    const gate = new IngestGate(0, 0);
    for (let i = 0; i < 100; i++) expect(gate.enter(1 << 30)).toBeDefined();
  });
});

describe("ingestRetryAfter", () => {
  it("picks a whole number of seconds across the range", () => {
    expect(ingestRetryAfter(() => 0)).toBe(INGEST_RETRY_AFTER_S.min);
    expect(ingestRetryAfter(() => 0.999)).toBe(INGEST_RETRY_AFTER_S.max);
    const seen = new Set(Array.from({ length: 200 }, () => ingestRetryAfter()));
    for (const s of seen) {
      expect(Number.isInteger(s)).toBe(true);
      expect(s).toBeGreaterThanOrEqual(INGEST_RETRY_AFTER_S.min);
      expect(s).toBeLessThanOrEqual(INGEST_RETRY_AFTER_S.max);
    }
  });
});
