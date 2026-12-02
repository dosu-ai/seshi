import { describe, expect, it } from "vitest";
import { lanceSection } from "./search";

describe("search.lance.scan_rows", () => {
  const text = lanceSection.unwrap().shape.scan_rows.description ?? "";

  it("says a value that is set bounds the tail itself, and a bigger tail is read from the index alone", () => {
    // Set at optimize_rows, a search does not scan every tail a compaction indexes: one page of
    // 500 sessions is about 13,000 rows, past a scan_rows of 10,000.
    expect(text).not.toMatch(/searches scan the rows a compaction is indexing/);
    expect(text).toContain("compared with the tail itself");
    expect(text).toContain("with scan_rows and optimize_rows both 10000, a 13000-row page is");
  });

  it("says what leaving it unset changes from the old default of 20000, and how to restore it", () => {
    expect(text).toContain("optimize_rows 50000 scans up to 49999 where it stopped at 20000");
    expect(text).toContain("Setting 20000 restores that cutoff and the bound for a missing");
    expect(text).toContain("Under heavy ingest");
  });
});
