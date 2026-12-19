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
    // Inside the object too: only its command.
    expect(changed).toBe(SETTINGS.replace('"command": "mine"', '"command": "seshi statusline"'));
  });

  it("keeps the comments among an object's keys when the object changes", () => {
    const text = `{
  "hooks": {
    // audit every finished turn
    "Stop": [/* local audit policy */ { "hooks": [{ "command": "audit" /* audited */ }] }],
    "Notification": [] // desktop alerts
  }
}
`;
    const changed = editJsonc(text, {
      hooks: {
        Stop: [{ hooks: [{ command: "audit" }] }, { hooks: [{ command: "seshi" }] }],
        Notification: [],
        SessionEnd: [{ hooks: [{ command: "seshi" }] }],
      },
    });
    expect(changed).toContain("// audit every finished turn");
    expect(changed).toContain("// desktop alerts");
    expect(parseJsonc(changed)).toEqual({
      hooks: {
        Stop: [{ hooks: [{ command: "audit" }] }, { hooks: [{ command: "seshi" }] }],
        Notification: [],
        SessionEnd: [{ hooks: [{ command: "seshi" }] }],
      },
    });
    // And back, including comments inside the existing group and hook.
    const back = editJsonc(changed, parseJsonc(text) as Record<string, unknown>);
    expect(parseJsonc(back)).toEqual(parseJsonc(text));
    expect(back).toContain("// audit every finished turn");
    expect(back).toContain("// desktop alerts");
    expect(back).toContain("/* local audit policy */");
    expect(back).toContain("/* audited */");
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

  it("refuses a comma with no value before it, as Copilot does", () => {
    for (const text of ["{,}", "[,]", '{"a": 1,,}', '{"a": [,]}']) {
      expect(() => parseJsonc(text), text).toThrow();
    }
    expect(parseJsonc('{"a": [1,],}')).toEqual({ a: [1] });
  });

  it("reads a comment as space between what is on either side of it", () => {
    expect(() => parseJsonc('{"custom": {"timeout": 1/* note */2}}')).toThrow();
    expect(() => parseJsonc('{"a": tr/* x */ue}')).toThrow();
    expect(parseJsonc('{"a":/* c */1,/* d */"b": 2}')).toEqual({ a: 1, b: 2 });
  });

  it("gives back an object with no keys as it was, install after install", () => {
    const status = { statusLine: { type: "command", command: "seshi statusline" } };
    for (const text of [
      "{}",
      "{}\n",
      "{\n  // mine\n}\n",
      "{ // mine\n}\n",
      "{\r\n  /* mine */\r\n}\r\n",
      "{ /* mine */ }",
      "{/* mine */}\n",
    ]) {
      let out = text;
      for (let cycle = 1; cycle <= 3; cycle++) {
        const installed = editJsonc(out, status);
        expect(parseJsonc(installed)).toEqual(status);
        out = editJsonc(installed, {});
        expect(out, `${JSON.stringify(text)}, cycle ${cycle}`).toBe(text);
      }
    }
    // Nothing but space between the braces is not kept: it becomes `{}`, and stays so.
    expect(editJsonc(editJsonc("{\n}\n", status), {})).toBe("{}\n");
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

  it("gives back any file as it was when a key it added is removed", () => {
    // Seeded, so a failure repeats.
    let seed = 11;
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
    const blocks = ["", " /* c, } */", " /* d,\n e */", "\n  /* g\n , */"];
    const values = ['"x, } // y"', "1", '[1, {"k": [2]}]', "true"];
    const status = { statusLine: { type: "command", command: "seshi statusline" } };
    for (let round = 0; round < 400; round++) {
      // No keys at all too.
      const keys = ["model", "theme", "url"].slice(0, Math.floor(random() * 4));
      const flat = random() < 0.25;
      const lines = keys.map((key, n) => {
        const comma = n < keys.length - 1 || random() < 0.5 ? "," : "";
        return flat
          ? `"${key}": ${pick(values)}${comma}`
          : `  "${key}": ${pick(values)}${pick(blocks)}${comma}${pick(comments)}`;
      });
      // On one line: a space before its closing brace or not, and only a comment in it or not.
      const inside = keys.length > 0 ? lines.join(" ") : pick(["", " /* c */", "/* c */"]);
      const raw = flat
        ? `{${inside}${pick(["", " "])}}`
        : `{${pick(comments)}\n${lines.map((line) => `${line}\n`).join("")}}\n`;
      const text = raw.replaceAll("\n", pick(["\n", "\r\n", "\r"]));
      // Space alone between the braces becomes `{}`.
      if (/^\{\s+\}\s*$/.test(text)) continue;
      const all = parseJsonc(text) as Record<string, unknown>;
      const installed = editJsonc(text, { ...all, ...status });
      expect(editJsonc(installed, all), JSON.stringify(text)).toBe(text);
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
