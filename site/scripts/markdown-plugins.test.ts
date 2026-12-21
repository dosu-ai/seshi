import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { markdownToHtml } from "satteri";
import { shortCode, tableLabels } from "./markdown-plugins.ts";

const html = async (markdown: string) =>
  (await markdownToHtml(markdown, { hastPlugins: [shortCode, tableLabels] })).html;

describe("tableLabels", () => {
  it("puts each column's heading on its cells, table by table", async () => {
    const table = (a: string, b: string) => `| ${a} | \`${b}\` |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n`;
    const out = await html(`${table("Flag", "Default")}\ntext\n\n${table("Code", "Name")}`);
    const labels = [...out.matchAll(/<td data-column="([^"]*)">(\d)/g)].map((m) => [m[1], m[2]]);
    assert.deepEqual(labels, [
      ["Flag", "1"],
      ["Default", "2"],
      ["Flag", "3"],
      ["Default", "4"],
      ["Code", "1"],
      ["Name", "2"],
      ["Code", "3"],
      ["Name", "4"],
    ]);
  });
});

describe("shortCode", () => {
  it("marks code that fits on a line, and leaves a long path free to break", async () => {
    const out = await html("Run `seshi --set`, then open `~/.config/seshi/config.toml/backup`.");
    assert.match(out, /<code data-short[^>]*>seshi --set<\/code>/);
    assert.match(out, /<code>~\/\.config\/seshi\/config\.toml\/backup<\/code>/);
  });

  it("breaks a long command between its words, never inside a flag", async () => {
    const out = await html("Run `seshi setup --local --yes --json`.\n\n```sh\nseshi setup --local --yes --json\n```\n");
    assert.match(out, /<code>seshi setup <span data-short[^>]*>--local<\/span> <span/);
    assert.match(out, /<pre><code[^>]*>seshi setup --local --yes --json\n<\/code><\/pre>/);
  });
});
