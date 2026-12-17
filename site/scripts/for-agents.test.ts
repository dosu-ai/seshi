import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { firstSentence, forAgents, pageList } from "./for-agents.ts";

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

describe("firstSentence", () => {
  it("stops at the first sentence, not at an abbreviation", () => {
    assert.equal(firstSentence("One binary, e.g. the CLI. Every channel ships it."), "One binary, e.g. the CLI.");
    assert.equal(firstSentence("Spans become sessions. `seshi` reads:"), "Spans become sessions.");
  });

  it("drops the colon that introduced a list", () => {
    assert.equal(firstSentence("A config built from four layers:"), "A config built from four layers");
  });
});

describe("pageList", () => {
  it("lists each group's pages with their Markdown links, under a bold label", () => {
    const list = pageList(
      [
        { label: "Using it", pages: [{ slug: "cli", title: "The CLI", description: "Every command. More." }] },
        { label: "Server", pages: [{ slug: "server", title: "The server" }] },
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
        "- [The server](https://docs.dosu.dev/seshi/server.md)",
      ].join("\n"),
    );
  });
});
