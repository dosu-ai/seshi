import { describe, expect, it } from "vitest";
import { checkScores, LlmDecision, labelOf } from "./decision";
import { DECISION_SCHEMA, decisionSystem, recordsMessage } from "./prompts";
import { ProviderError } from "./provider";
import { FakeProvider } from "./testing";

const thresholds = { drop: 0.9, redact: 0.5 };

describe("labelOf", () => {
  it("lets an LLM's own label stand, thresholds or not", () => {
    expect(labelOf({ label: "redact" }, undefined)).toBe("redact");
    expect(labelOf({ label: "allow" }, thresholds)).toBe("allow");
  });

  it("drops at the drop threshold, else redacts at the redact threshold, else allows", () => {
    expect(labelOf({ scores: { flag: 0.95, drop: 0.9 } }, thresholds)).toBe("drop");
    expect(labelOf({ scores: { flag: 0.95, drop: 0.89 } }, thresholds)).toBe("redact");
    expect(labelOf({ scores: { flag: 0.5, drop: 0 } }, thresholds)).toBe("redact");
    expect(labelOf({ scores: { flag: 0.49, drop: 0 } }, thresholds)).toBe("allow");
  });

  it("refuses scores without thresholds", () => {
    expect(() => labelOf({ scores: { flag: 0.1, drop: 0 } }, undefined)).toThrow(/thresholds/);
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
