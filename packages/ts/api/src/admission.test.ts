import { describe, expect, it } from "vitest";
import { IngestGate } from "./admission";

describe("IngestGate", () => {
  it("lets in up to its request count, and one more once a slot is given back", () => {
    const gate = new IngestGate(2, 0);
    const a = gate.enter(10);
    const b = gate.enter(10);
    expect(a && b).toBeTruthy();
    expect(gate.enter(10)).toBeUndefined();
    a?.();
    a?.(); // a second give-back changes nothing
    expect(gate.inFlight).toEqual({ requests: 1, bytes: 10 });
    expect(gate.enter(10)).toBeDefined();
  });

  it("bounds the bytes in flight, but always lets one request in when none is", () => {
    const gate = new IngestGate(0, 100);
    const big = gate.enter(500);
    expect(big).toBeDefined();
    expect(gate.enter(1)).toBeUndefined();
    big?.();
    const a = gate.enter(60);
    expect(gate.enter(50)).toBeUndefined();
    expect(gate.enter(40)).toBeDefined();
    a?.();
    expect(gate.inFlight).toEqual({ requests: 1, bytes: 40 });
  });

  it("bounds nothing at 0", () => {
    const gate = new IngestGate(0, 0);
    for (let i = 0; i < 100; i++) expect(gate.enter(1 << 30)).toBeDefined();
  });
});
