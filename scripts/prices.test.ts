import { describe, expect, it } from "vitest";
import { keepDropped, type ModelPrices, type PriceTable, pricesChanged } from "./prices";

const entry = (provider: string, model: string, input: number): ModelPrices => ({
  provider,
  model,
  periods: [{ input, output: input * 5 }],
});
const table = (revision: string, ...models: ModelPrices[]): PriceTable => ({
  source: { repository: "https://example.com/catalogue", revision },
  unit: "usd-per-million-tokens",
  models,
});

describe("keepDropped", () => {
  it("keeps a model the catalogue dropped at its last prices, in the table's order", () => {
    const current = table("old", entry("a", "one", 1), entry("b", "gone", 2), entry("c", "two", 3));
    const next = table("new", entry("a", "one", 1), entry("b", "new", 4), entry("c", "two", 3));
    const kept = keepDropped(current, next);
    expect(kept.source.revision).toBe("new");
    expect(kept.models).toEqual([
      entry("a", "one", 1),
      entry("b", "gone", 2),
      entry("b", "new", 4),
      entry("c", "two", 3),
    ]);
  });

  it("takes the catalogue's prices for a model it still lists", () => {
    const next = table("new", entry("a", "one", 9));
    expect(keepDropped(table("old", entry("a", "one", 1)), next)).toEqual(next);
  });

  it("keeps a model one provider dropped and another still lists", () => {
    const current = table("old", entry("a", "one", 1), entry("b", "one", 2));
    const kept = keepDropped(current, table("new", entry("b", "one", 2)));
    expect(kept.models).toEqual(current.models);
  });

  it("lets go of an entry the catalogue lists again under a dated id", () => {
    const next = table("new", entry("openai", "gpt-4.1-2025-04-14", 9));
    expect(keepDropped(table("old", entry("openai", "gpt-4.1", 1)), next)).toEqual(next);
  });

  it("changes nothing when a model being dropped is the only difference", () => {
    const current = table("old", entry("a", "one", 1), entry("b", "gone", 2));
    expect(pricesChanged(current, keepDropped(current, table("new", entry("a", "one", 1))))).toBe(
      false,
    );
  });

  it("is the catalogue's table when there is no file yet", () => {
    const next = table("new", entry("a", "one", 1));
    expect(keepDropped(undefined, next)).toEqual(next);
  });
});
