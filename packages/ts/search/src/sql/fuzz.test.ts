import { describe, expect, it } from "vitest";
import { fuzzComparison } from "./fuzz";

describe("fuzzComparison", () => {
  it("finds a sample a comment splits (the nightly run of 28 November 2026, seed 702772643)", () => {
    // Compared row for row, its random answer failed the run with no leak behind it.
    expect(fuzzComparison("SELECT count(*) FROM /* ; */ events USING/**/SAMPLE 50%")).toEqual({
      how: "exact",
      sampled: true,
    });
    for (const sql of [
      "SELECT count(*) FROM events USING SAMPLE 50%",
      "SELECT count(*) FROM events USING --\nSAMPLE 10 ROWS",
      "SELECT * FROM events TABLESAMPLE reservoir(50%) REPEATABLE (1)",
      "SELECT * FROM events e TABLESAMPLE/**/bernoulli(5%) WHERE e.seq > 1",
      "SELECT * FROM (SELECT * FROM sessions USING SAMPLE 1) x",
    ]) {
      expect(fuzzComparison(sql).sampled, sql).toBe(true);
    }
    for (const sql of [
      "SELECT 'USING SAMPLE 50%' AS x FROM events",
      'SELECT "sample" FROM events',
      "SELECT count(*) FROM events /* TABLESAMPLE 5% */",
    ]) {
      expect(fuzzComparison(sql).sampled, sql).toBe(false);
    }
  });

  it("compares a random answer by its outcome only", () => {
    for (const sql of [
      "SELECT random() FROM events",
      "SELECT owner, string_agg(text, ',') FROM events GROUP BY 1",
      "SELECT owner, list /* */ (seq) FROM events GROUP BY 1",
      "SELECT rowid FROM events",
    ]) {
      expect(fuzzComparison(sql).how, sql).toBe("outcome");
    }
    // A name, not a call: `list` and `first` as columns are not random.
    expect(fuzzComparison('SELECT first, "list"(x) FROM t').how).toBe("exact");
  });

  it("compares a cut answer by its number of rows, unless the statement's own ORDER BY sorts it", () => {
    expect(fuzzComparison("SELECT * FROM events LIMIT 3").how).toBe("count");
    expect(fuzzComparison("SELECT * FROM events ORDER BY seq LIMIT 3").how).toBe("exact");
    expect(fuzzComparison("SELECT * FROM events ORDER/**/BY seq LIMIT 3").how).toBe("exact");
    // An ORDER BY inside a window or a subquery sorts nothing the LIMIT cuts.
    expect(fuzzComparison("SELECT row_number() OVER (ORDER BY seq) FROM events LIMIT 1").how).toBe(
      "count",
    );
    expect(fuzzComparison("SELECT * FROM (SELECT * FROM events ORDER BY seq) x LIMIT 1").how).toBe(
      "count",
    );
    // A subquery's cut picks rows the rest of the statement sees.
    expect(
      fuzzComparison(
        "SELECT * FROM events WHERE archive_id IN (SELECT archive_id FROM sessions LIMIT 1) ORDER BY seq",
      ).how,
    ).toBe("count");
    expect(fuzzComparison("SELECT count(*) FROM events").how).toBe("exact");
    expect(fuzzComparison("SELECT 'LIMIT 1' FROM events").how).toBe("exact");
  });
});
