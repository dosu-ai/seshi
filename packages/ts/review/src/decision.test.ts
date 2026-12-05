import { describe, expect, it } from "vitest";
import { checkScores, LlmDecision, labelOf } from "./decision";
import { DECISION_SCHEMA, decisionSystem, recordsMessage } from "./prompts";
import { ProviderError } from "./provider";
import { FakeProvider } from "./testing";

const thresholds = { drop: 0.9, redact: 0.5 };

describe("labelOf", () => {
  it("checks an LLM's label, which needs no thresholds", () => {
    expect(labelOf({ label: "redact" }, undefined)).toEqual({ label: "redact" });
    expect(labelOf({ label: "allow" }, thresholds)).toEqual({ label: "allow" });
    expect(() => labelOf({ label: "Drop" as never }, thresholds)).toThrow(
      expect.objectContaining({ code: "invalid_answer", retryable: true }),
    );
  });

  it("drops at the drop threshold, else redacts at the redact threshold, else allows", () => {
    const label = (flag: number, drop: number) =>
      labelOf({ scores: { flag, drop } }, thresholds).label;
    expect(label(0.95, 0.9)).toBe("drop");
    expect(label(0.95, 0.89)).toBe("redact");
    expect(label(0.5, 0)).toBe("redact");
    expect(label(0.49, 0)).toBe("allow");
  });

  it("redacts a likely drop below its threshold even when flag scored lower", () => {
    expect(labelOf({ scores: { flag: 0.1, drop: 0.85 } }, thresholds).label).toBe("redact");
  });

  it("returns only the checked numbers, whatever else a provider put on the scores", () => {
    const scores = { flag: 0.7, drop: 0.1, why: "quoted text" } as never;
    expect(labelOf({ scores }, thresholds)).toEqual({
      label: "redact",
      scores: { flag: 0.7, drop: 0.1 },
    });
  });

  it("refuses scores without thresholds, as a failure retrying cannot fix", () => {
    expect(() => labelOf({ scores: { flag: 0.1, drop: 0 } }, undefined)).toThrow(
      expect.objectContaining({ code: "no_thresholds", retryable: false }),
    );
  });
});

describe("checkScores", () => {
  it("takes two probabilities, and calls anything else an answer that does not fit", () => {
    expect(checkScores({ flag: 0, drop: 1 })).toEqual({ flag: 0, drop: 1 });
    for (const bad of [
      null,
      {},
      { flag: 0.5 },
      { flag: -0.1, drop: 0 },
      { flag: Number.NaN, drop: 0 },
    ]) {
      expect(() => checkScores(bad)).toThrow(ProviderError);
    }
    try {
      checkScores({ flag: 2, drop: 0 });
    } catch (err) {
      expect(err).toMatchObject({ code: "invalid_answer", retryable: true });
    }
  });
});

describe("LlmDecision", () => {
  it("sends today's decision request and answers with the model's label", async () => {
    const llm = new FakeProvider({ model: "judge", script: [{ answer: { label: "redact" } }] });
    const decision = new LlmDecision(llm, "be careful", 123);
    expect(decision).toMatchObject({ kind: llm.kind, model: "judge", endpoint: llm.endpoint });
    const records = [{ record: 0, role: "user", field: "content", text: "hi" }];
    expect(await decision.decide({ records, timeoutMs: 2_000 })).toEqual({ label: "redact" });
    expect(llm.requests).toEqual([
      {
        system: decisionSystem("be careful"),
        user: recordsMessage(records),
        schema: DECISION_SCHEMA,
        schemaName: "decision",
        maxTokens: 123,
        timeoutMs: 2_000,
      },
    ]);
  });
});
