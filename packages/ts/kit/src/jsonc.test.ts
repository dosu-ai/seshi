import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { editJsonc, jsoncConfigText, parseJsonc, readJsoncConfig } from "./jsonc";

const SETTINGS = `{
  // The model I use.
  "model": "auto", /* inline */
  "url": "https://example.com/a,}", // not a comment inside a string
  "statusLine": { "type": "command", "command": "mine" },
  "theme": ["dark",],
}
`;

describe("JSON with comments", () => {
  it("reads comments and trailing commas, never inside a string", () => {
    expect(parseJsonc(SETTINGS)).toEqual({
      model: "auto",
      url: "https://example.com/a,}",
      statusLine: { type: "command", command: "mine" },
      theme: ["dark"],
    });
  });

  it("changes, adds and removes only the keys that differ, keeping the rest of the text", () => {
    const changed = editJsonc(SETTINGS, {
      model: "auto",
      url: "https://example.com/a,}",
      statusLine: { type: "command", command: "seshi statusline" },
      theme: ["dark"],
    });
    expect(changed).toContain("// The model I use.");
    expect(changed).toContain('"theme": ["dark",],');
    expect(parseJsonc(changed)).toMatchObject({ statusLine: { command: "seshi statusline" } });

    const without = editJsonc(SETTINGS, { model: "auto", url: "https://example.com/a,}" });
    expect(without).toContain("/* inline */");
    expect(parseJsonc(without)).toEqual({ model: "auto", url: "https://example.com/a,}" });

    const added = editJsonc(SETTINGS, { ...(parseJsonc(SETTINGS) as object), padding: 1 });
    expect(added).toContain("// not a comment inside a string");
    expect(parseJsonc(added)).toMatchObject({ theme: ["dark"], padding: 1 });

    expect(parseJsonc(editJsonc("{ // empty\n}", { a: 1 }))).toEqual({ a: 1 });
    // The next key's comment stays with it.
    const documented =
      '{\n  "statusLine": {"command": "x"}, // seshi\'s\n  // My model.\n  "model": "auto"\n}\n';
    expect(editJsonc(documented, { model: "auto" })).toBe(
      '{\n  // My model.\n  "model": "auto"\n}\n',
    );
    // A comma in a comment after the last key is not its trailing comma.
    const commented = '{\n  "statusLine": {"command": "x"} /* mine, kept */\n}\n';
    expect(editJsonc(commented, {})).toBe("{\n   /* mine, kept */\n}\n");
    expect(parseJsonc(editJsonc('{"a": 1 /* x, y */,}', {}))).toEqual({});
    expect(parseJsonc(editJsonc('{"a": 1, "b": 2}', {}))).toEqual({});
  });

  it("stays valid for any keys kept, removed or added", () => {
    const texts = [
      SETTINGS,
      '{"a": 1, "b": [2], "c": {"d": 3}}',
      '{\n  "a": 1, // one\n  "b": [2],\n  /* c */ "c": {"d": 3,},\n}',
      '\uFEFF{"a": 1 /* x, y */, "b": [2] // z,\n, "c": {"d": 3} /* , */,}',
    ];
    for (const text of texts) {
      const all = parseJsonc(text) as Record<string, unknown>;
      const keys = Object.keys(all);
      for (let mask = 0; mask < 1 << keys.length; mask++) {
        const kept = Object.fromEntries(
          keys.filter((_, i) => mask & (1 << i)).map((k) => [k, all[k]]),
        );
        for (const updated of [kept, { ...kept, z: { n: [1, 2] } }]) {
          expect(
            parseJsonc(editJsonc(text, updated)),
            `${text} → ${JSON.stringify(updated)}`,
          ).toEqual(updated);
        }
      }
    }
  });

  it("writes a file without comments as plain JSON, and one of only comments after them", () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-jsonc-"));
    try {
      const path = join(dir, "settings.json");
      writeFileSync(path, '{"a":1}');
      expect(jsoncConfigText(path, { a: 2 })).toBe('{\n  "a": 2\n}\n');
      writeFileSync(path, "// nothing yet\n");
      expect(readJsoncConfig(path)).toEqual({});
      const text = jsoncConfigText(path, { a: 1 });
      expect(text.startsWith("// nothing yet\n")).toBe(true);
      expect(parseJsonc(text)).toEqual({ a: 1 });
      // A byte-order mark, as Windows tools write one: read, and kept.
      writeFileSync(path, '\uFEFF{\n  // mine\n  "a": 1\n}\n');
      expect(readJsoncConfig(path)).toEqual({ a: 1 });
      expect(jsoncConfigText(path, { a: 2 })).toBe('\uFEFF{\n  // mine\n  "a": 2\n}\n');
      writeFileSync(path, "{ nope");
      expect(() => readJsoncConfig(path)).toThrow("is not valid JSON");
      expect(readFileSync(path, "utf8")).toBe("{ nope");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
