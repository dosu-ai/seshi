import { readFileSync } from "node:fs";
import { join } from "node:path";
import { detectFormat } from "@seshi/formats";
import { describe, expect, it } from "vitest";
import { PI_FORMAT } from "./index";
import { OMP_FORMAT } from "./omp";

const SESSION = readFileSync(
  join(
    import.meta.dirname,
    "../testdata/omp/sessions/-repo-app/2026-12-01T09-00-00-000Z_01a20000-0000-7000-8000-000000000001.jsonl",
  ),
  "utf8",
);
const PI_LOG = [
  '{"type":"session","version":3,"id":"p","timestamp":"2026-12-01T09:00:00.000Z","cwd":"/r"}',
  '{"type":"message","id":"u","parentId":null,"timestamp":"2026-12-01T09:00:01.000Z","message":{"role":"user","content":"hi"}}',
].join("\n");

const recordsOf = (out: ReturnType<typeof OMP_FORMAT.normalize>) =>
  Array.isArray(out) ? out : out.records;

describe("omp's format", () => {
  it("is detected for omp's logs, while pi's stay pi's", () => {
    // Either order: the refinement wins whichever adapter is asked first.
    expect(detectFormat([PI_FORMAT, OMP_FORMAT], SESSION)).toBe("omp");
    expect(detectFormat([OMP_FORMAT, PI_FORMAT], SESSION)).toBe("omp");
    expect(detectFormat([PI_FORMAT, OMP_FORMAT], PI_LOG)).toBe("pi");
  });

  it("normalizes as pi's, filed as omp with the omp version that wrote it", () => {
    const records = recordsOf(OMP_FORMAT.normalize(SESSION));
    expect(records[0]).toMatchObject({ role: "meta", source: "omp", agent_version: "19.4.8" });
    const said = records.filter((r) => r.role === "user" || r.role === "assistant");
    expect(said.map((r) => r.role)).toEqual(["user", "user", "assistant"]);
    // What an extension added to the context is kept, as a synthetic user record.
    expect(said[1]).toMatchObject({
      synthetic: true,
      content: "Repo rules: run bun test before committing.",
    });
  });

  it("normalizes a chunk of only omp's own lines to no records, as the whole log does", () => {
    const after = [
      '{"type":"model_usage","id":"mu2","parentId":"a1","timestamp":"2026-12-01T09:00:04.000Z","model":"m","input":1,"output":1}',
      '{"type":"custom","id":"k2","parentId":"mu2","timestamp":"2026-12-01T09:00:04.100Z","customType":"todo","data":{}}',
    ].join("\n");
    const chunk = {
      offset: Buffer.byteLength(SESSION),
      session_id: "01a20000-0000-7000-8000-000000000001",
    };
    for (const format of [OMP_FORMAT, PI_FORMAT])
      expect(recordsOf(format.normalize(`${after}\n`, chunk))).toEqual([]);
    // A chunk with a message in it is read as before.
    const message =
      '{"type":"message","id":"u2","parentId":"k2","timestamp":"2026-12-01T09:00:05.000Z","message":{"role":"user","content":"And the retry?"}}';
    const records = recordsOf(OMP_FORMAT.normalize(`${after}\n${message}\n`, chunk));
    expect(records.map((r) => r.role)).toEqual(["user"]);
    // Its key written escaped, the message is still read.
    const escaped = message.replace('"type"', '"ty\\u0070e"');
    expect(JSON.parse(escaped).type).toBe("message");
    const fromEscaped = recordsOf(OMP_FORMAT.normalize(`${after}\n${escaped}\n`, chunk));
    expect(fromEscaped.map((r) => r.role)).toEqual(["user"]);
    // Malformed-only chunks are still rejected rather than acknowledged as empty.
    for (const bad of ["not-json\n", `${after}\nnot-json\n`, "{}\n"]) {
      for (const format of [OMP_FORMAT, PI_FORMAT]) {
        expect(() => format.normalize(bad, chunk)).toThrow();
      }
    }
  });

  it("omits an extension's message flagged session_capture.omit, as pi's", () => {
    const flagged = SESSION.replace(
      '"display":false}',
      '"display":false,"details":{"session_capture":{"omit":true}}}',
    );
    expect(flagged).not.toBe(SESSION);
    const said = recordsOf(OMP_FORMAT.normalize(flagged)).filter((r) => r.role === "user");
    expect(said[1]).toMatchObject({ content: "", omitted: 1 });
    expect(JSON.stringify(said)).not.toContain("Repo rules");
  });
});
