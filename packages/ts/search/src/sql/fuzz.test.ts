import { describe, expect, it } from "vitest";
import { fuzzComparison } from "./fuzz";

describe("fuzzComparison", () => {
  it("compares a random answer by its outcome only", () => {
    for (const sql of [
      "SELECT random() FROM events",
      "SELECT owner, string_agg(text, ',') FROM events GROUP BY 1",
      "SELECT owner, list /* */ (seq) FROM events GROUP BY 1",
      "SELECT rowid FROM events",
      "SELECT _rowid_, owner FROM events",
      "SELECT oid FROM events",
      'SELECT "rowid" FROM events',
    ]) {
      expect(fuzzComparison(sql), sql).toBe("outcome");
    }
    // A name, not a call: `first` as a column and a quoted `"list"` are not random.
    expect(fuzzComparison('SELECT first, "list"(x) FROM t')).toBe("exact");
    expect(fuzzComparison("SELECT 'rowid' FROM events")).toBe("exact");
  });

  it("compares the statement's own cut by its number of rows, ORDER BY or not", () => {
    expect(fuzzComparison("SELECT * FROM events LIMIT 3")).toBe("count");
    // Ties under the ORDER BY keep other rows on another index.
    expect(fuzzComparison("SELECT * FROM events ORDER BY archive_id LIMIT 3")).toBe("count");
    expect(fuzzComparison("SELECT * FROM events OFFSET/**/2")).toBe("count");
    expect(fuzzComparison("SELECT row_number() OVER (ORDER BY seq) FROM events LIMIT 1")).toBe(
      "count",
    );
    expect(fuzzComparison("SELECT * FROM (SELECT * FROM events ORDER BY seq) x LIMIT 1")).toBe(
      "count",
    );
    expect(fuzzComparison("SELECT count(*) FROM events")).toBe("exact");
    expect(fuzzComparison("SELECT 'LIMIT 1' FROM events")).toBe("exact");
  });

  it("compares a statement cut inside by its outcome only", () => {
    // Which rows a subquery's cut keeps decides how many the rest answers.
    for (const sql of [
      "SELECT * FROM events WHERE archive_id IN (SELECT archive_id FROM (SELECT owner, archive_id FROM sessions LIMIT 1) fz_q)",
      "WITH x AS (SELECT * FROM events LIMIT 3) SELECT count(*) FROM x",
    ]) {
      expect(fuzzComparison(sql), sql).toBe("outcome");
    }
  });
});
