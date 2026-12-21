import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { forAgents, pageList } from "./for-agents.ts";

const siteUrl = "https://docs.dosu.dev/seshi/";

describe("forAgents", () => {
  it("points agents at the Markdown pages, /seshi:setup, seshi mcp and llms-small.txt", () => {
    const text = forAgents(siteUrl);
    for (const part of [
      "https://docs.dosu.dev/seshi/install.md",
      "https://docs.dosu.dev/seshi/index.md",
      "`/seshi:setup`",
      "`seshi mcp`",
      "https://docs.dosu.dev/seshi/llms-small.txt",
    ]) {
      assert.ok(text.includes(part), part);
    }
    assert.doesNotMatch(text, /^#/m, "llms.txt details may not have headings");
  });
});

describe("pageList", () => {
  it("lists each group's pages with their Markdown links, under a bold label", () => {
    const list = pageList(
      [
        { label: "Using it", pages: [{ slug: "cli", title: "The CLI", description: "Every command." }] },
        { label: "Server", pages: [{ slug: "server", title: "The server", description: "Run it." }] },
      ],
      siteUrl,
    );
    assert.equal(
      list,
      [
        "**Using it**",
        "",
        "- [The CLI](https://docs.dosu.dev/seshi/cli.md): Every command.",
        "",
        "**Server**",
        "",
        "- [The server](https://docs.dosu.dev/seshi/server.md): Run it.",
      ].join("\n"),
    );
  });
});
