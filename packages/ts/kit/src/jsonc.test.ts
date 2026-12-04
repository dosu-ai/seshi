import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

  it("changes only the value that differs", () => {
    const changed = editJsonc(SETTINGS, {
      ...(parseJsonc(SETTINGS) as object),
      statusLine: { type: "command", command: "seshi statusline" },
    });
    expect(changed.replace(/"statusLine": \{[\s\S]*?\n {2}\}/, "X")).toBe(
      SETTINGS.replace(/"statusLine": \{[^}]*\}/, "X"),
    );
    expect(parseJsonc(changed)).toMatchObject({ statusLine: { command: "seshi statusline" } });
  });

  it("removes a key with its own line, leaving the comments of the keys around it", () => {
    const text = `{
  "model": "auto", // pinned
  "statusLine": {"command": "x"}, // seshi's
  /* The theme,
     dark at night */
  "theme": "dark"
}
`;
    expect(editJsonc(text, { model: "auto", theme: "dark" })).toBe(`{
  "model": "auto", // pinned
  /* The theme,
     dark at night */
  "theme": "dark"
}
`);
    // The keys after it all gone, and the file had no trailing comma: neither does the result.
    expect(editJsonc(text, { model: "auto" })).toBe(`{
  "model": "auto" // pinned
  /* The theme,
     dark at night */
}
`);
    // A comment after the last key, holding a comma and a line break, stays whole.
    const after = '{\n  "statusLine": {"command": "x"} /* mine,\n kept */\n}\n';
    expect(editJsonc(after, {})).toBe("{\n  /* mine,\n kept */\n}\n");
  });

  it("adds a key after the last one's line, so a comment on it stays put", () => {
    const text = '{\n  "model": "auto" // pinned\n}\n';
    expect(editJsonc(text, { model: "auto", statusLine: { command: "s" } })).toBe(
      '{\n  "model": "auto", // pinned\n  "statusLine": {\n    "command": "s"\n  }\n}\n',
    );
    expect(parseJsonc(editJsonc("{ // empty\n}", { a: 1 }))).toEqual({ a: 1 });
    expect(editJsonc('{"a": 1}', { a: 1, b: 2 })).toBe('{"a": 1, "b": 2}');
  });

  it("gives back the file as it was when a key it added is removed, in either comma style", () => {
    const status = { statusLine: { type: "command", command: "seshi statusline" } };
    for (const text of [
      '{\n  "model": "auto" // pinned\n}\n',
      '{\n  "model": "auto", // pinned\n}\n',
      '{"model":"auto" /* keep me */}',
      '{"model":"auto", /* keep me */}',
      '{\r  // mine\r  "model": "auto"\r}\r',
    ]) {
      const installed = editJsonc(text, { ...(parseJsonc(text) as object), ...status });
      expect(parseJsonc(installed)).toEqual({ model: "auto", ...status });
      expect(editJsonc(installed, { model: "auto" }), text).toBe(text);
    }
  });

  it("refuses a comment that is never closed", () => {
    expect(() => parseJsonc('{"model": "auto" /* open')).toThrow("not closed");
  });

  it("stays valid JSONC for any keys kept, removed, changed or added, wherever comments are", () => {
    // Seeded, so a failure repeats.
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)] as T;
    const comments = [
      "",
      " // a, b",
      " /* c, } */",
      " /* d,\n e */",
      "\n  // f,",
      "\n  /* g\n , */",
    ];
    // Before a comma only block comments: a line comment would take the comma with it.
    const blocks = ["", " /* c, } */", " /* d,\n e */", "\n  /* g\n , */"];
    const values = ['"x, } // y"', "1", '[1, {"k": [2]}]', '{"s": "/* not */"}', "true"];
    for (let round = 0; round < 400; round++) {
      const keys = ["model", "statusLine", "theme", "url"].slice(0, 1 + Math.floor(random() * 4));
      const flat = random() < 0.25;
      const inline = ["", " /* c, } */"];
      const lines = keys.map((key, n) => {
        const last = n === keys.length - 1;
        const comma = !last || random() < 0.5 ? "," : "";
        return flat
          ? `"${key}": ${pick(values)}${pick(inline)}${comma}${pick(inline)}`
          : `  "${key}": ${pick(values)}${pick(blocks)}${comma}${pick(comments)}`;
      });
      const bom = random() < 0.2 ? "\uFEFF" : "";
      const raw = flat
        ? `${bom}{${lines.join(" ")}}`
        : `${bom}{${pick(comments)}\n${lines.join("\n")}\n}\n`;
      // Line breaks as \n, \r\n or a carriage return alone, all of which Copilot reads.
      const text = raw.replaceAll("\n", pick(["\n", "\r\n", "\r"]));
      const all = parseJsonc(text) as Record<string, unknown>;
      const updated: Record<string, unknown> = {};
      for (const key of keys) {
        const roll = random();
        if (roll < 0.4) updated[key] = all[key];
        else if (roll < 0.7) updated[key] = { changed: [round, "a,b"] };
      }
      if (random() < 0.5) updated.added = { round };
      const out = editJsonc(text, updated);
      expect(parseJsonc(out), `${JSON.stringify(text)} → ${JSON.stringify(updated)}`).toEqual(
        updated,
      );
      expect(out.startsWith(bom)).toBe(true);
    }
  });

  it("writes a file without comments as plain JSON, and keeps what Copilot accepts", () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-jsonc-"));
    try {
      const path = join(dir, "settings.json");
      writeFileSync(path, '{"a":1}');
      expect(jsoncConfigText(path, { a: 2 })).toBe('{\n  "a": 2\n}\n');
      writeFileSync(path, "// nothing yet\n");
      expect(readJsoncConfig(path)).toEqual({});
      expect(parseJsonc(jsoncConfigText(path, { a: 1 }))).toEqual({ a: 1 });
      expect(jsoncConfigText(path, { a: 1 }).startsWith("// nothing yet\n")).toBe(true);
      writeFileSync(path, '﻿{\n  // mine\n  "a": 1\n}\n');
      expect(readJsoncConfig(path)).toEqual({ a: 1 });
      expect(jsoncConfigText(path, { a: 2 })).toBe('﻿{\n  // mine\n  "a": 2\n}\n');
      writeFileSync(path, "{ nope");
      expect(() => readJsoncConfig(path)).toThrow("is not valid JSON");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
