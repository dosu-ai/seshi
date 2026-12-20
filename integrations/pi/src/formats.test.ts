import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OMP_FORMAT, PI_FORMAT } from "./index";

const SESSION = readFileSync(
  join(import.meta.dirname, "../testdata/transcripts/omp-read.omp.jsonl"),
  "utf8",
);

const recordsOf = (out: ReturnType<typeof OMP_FORMAT.normalize>) =>
  Array.isArray(out) ? out : out.records;

describe("pi's and Oh My Pi's formats", () => {
  it("name the Oh My Pi version that started the session", () => {
    const [meta] = recordsOf(OMP_FORMAT.normalize(SESSION));
    expect(meta).toMatchObject({ role: "meta", source: "omp", agent_version: "19.6.1" });
  });

  // Ported from #196, by shedrachokonofua.
  it("normalize a chunk of only Oh My Pi's own lines to no records, as the whole log does", () => {
    const after = [
      '{"type":"model_usage","id":"mu2","parentId":"a1","timestamp":"2026-12-01T09:00:04.000Z","model":"m","input":1,"output":1}',
      '{"type":"custom","id":"k2","parentId":"mu2","timestamp":"2026-12-01T09:00:04.100Z","customType":"todo","data":{}}',
    ].join("\n");
    const chunk = { offset: Buffer.byteLength(SESSION), session_id: "s" };
    for (const format of [OMP_FORMAT, PI_FORMAT]) {
      expect(recordsOf(format.normalize(`${after}\n`, chunk))).toEqual([]);
    }
    // A chunk with a message in it is read as before.
    const message =
      '{"type":"message","id":"u2","parentId":"k2","timestamp":"2026-12-01T09:00:05.000Z","message":{"role":"user","content":"And the retry?"}}';
    const records = recordsOf(OMP_FORMAT.normalize(`${after}\n${message}\n`, chunk));
    expect(records.map((r) => r.role)).toEqual(["user"]);
    // Its key written escaped, the message is still read.
    const escaped = message.replace('"type"', '"ty\\u0070e"');
    const fromEscaped = recordsOf(OMP_FORMAT.normalize(`${after}\n${escaped}\n`, chunk));
    expect(fromEscaped.map((r) => r.role)).toEqual(["user"]);
    // A malformed chunk is still refused, not taken as empty.
    for (const bad of ["not-json\n", `${after}\nnot-json\n`, "{}\n"]) {
      for (const format of [OMP_FORMAT, PI_FORMAT]) {
        expect(() => format.normalize(bad, chunk)).toThrow();
      }
    }
  });
});
