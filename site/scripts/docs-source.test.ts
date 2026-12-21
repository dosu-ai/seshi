import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  convertCallouts,
  rewriteHref,
  rewriteLinks,
  type SiteContext,
  sidebarFromIndex,
  splitPage,
  toMarkdownPage,
  toStarlightPage,
} from "./docs-source.ts";

const site: SiteContext = {
  base: "/seshi",
  repo: "https://github.com/dosu-ai/seshi",
  ref: "main",
  pages: new Set(["README.md", "cli.md", "s3-sync.md"]),
  assets: new Set(["architecture.svg"]),
  isDir: (path) => path === "deploy/compose" || path === "spec",
};

describe("rewriteHref", () => {
  it("sends a sibling page to its slug, keeping the anchor", () => {
    assert.equal(rewriteHref("cli.md", site), "/seshi/cli/");
    assert.equal(rewriteHref("cli.md#exit-codes", site), "/seshi/cli/#exit-codes");
    assert.equal(rewriteHref("./s3-sync.md", site), "/seshi/s3-sync/");
  });

  it("sends docs/README.md to the overview", () => {
    assert.equal(rewriteHref("README.md#running-a-server", site), "/seshi/overview/#running-a-server");
  });

  it("serves an asset in docs/ from the site's root", () => {
    assert.equal(rewriteHref("architecture.svg", site), "/seshi/architecture.svg");
  });

  it("sends the rest of the repository to GitHub, as a tree for a directory", () => {
    assert.equal(
      rewriteHref("../spec/layout.md#reading", site),
      "https://github.com/dosu-ai/seshi/blob/main/spec/layout.md#reading",
    );
    assert.equal(
      rewriteHref("../deploy/compose/", site),
      "https://github.com/dosu-ai/seshi/tree/main/deploy/compose",
    );
    assert.equal(
      rewriteHref("seshi/design-decisions.html", site),
      "https://github.com/dosu-ai/seshi/blob/main/docs/seshi/design-decisions.html",
    );
  });

  it("leaves absolute URLs, same-page anchors and site paths alone", () => {
    for (const href of ["https://example.com/a.md", "mailto:a@b.c", "#flags", "/seshi/cli/"]) {
      assert.equal(rewriteHref(href, site), href);
    }
  });
});

describe("rewriteLinks", () => {
  it("rewrites links in prose and link definitions", () => {
    const md = "See [the CLI](cli.md) and [layout](../spec/layout.md).\n[cli]: cli.md#flags";
    assert.equal(
      rewriteLinks(md, site),
      "See [the CLI](/seshi/cli/) and [layout](https://github.com/dosu-ai/seshi/blob/main/spec/layout.md).\n[cli]: /seshi/cli/#flags",
    );
  });

  it("keeps a link's title", () => {
    assert.equal(rewriteLinks('[x](cli.md "The CLI")', site), '[x](/seshi/cli/ "The CLI")');
  });

  it("leaves fenced blocks and inline code as they are", () => {
    const md = ["`[x](cli.md)` and [y](cli.md)", "```md", "[z](cli.md)", "```", "[w](cli.md)"];
    assert.deepEqual(rewriteLinks(md.join("\n"), site).split("\n"), [
      "`[x](cli.md)` and [y](/seshi/cli/)",
      "```md",
      "[z](cli.md)",
      "```",
      "[w](/seshi/cli/)",
    ]);
  });
});

describe("splitPage", () => {
  it("takes the title from the first heading and leaves the rest as the body", () => {
    const page = splitPage("# Search\n\nFind what [agents](cli.md) said,\nand did.\n\n## Queries\n");
    assert.equal(page.title, "Search");
    assert.equal(page.body, "Find what [agents](cli.md) said,\nand did.\n\n## Queries\n");
  });

  it("fails on a page with no first-level heading", () => {
    assert.throws(() => splitPage("## Only a section\n"), /no first-level heading/);
  });
});

describe("convertCallouts", () => {
  it("converts GitHub-Flavored Markdown alerts to Starlight asides outside code blocks", () => {
    const md = [
      "> [!NOTE]",
      "> First line.",
      "> Second line.",
      "",
      "> [!IMPORTANT]",
      "> Critical detail.",
      "",
      "1. Step one",
      "   > [!WARNING]",
      "   > Indented warning.",
      "",
      "```md",
      "> [!WARNING]",
      "> Inside code fence.",
      "```not-a-closing-fence",
      "> [!NOTE]",
      "> Still inside code fence.",
      "```",
    ].join("\n");
    assert.equal(
      convertCallouts(md),
      [
        ":::note",
        "First line.",
        "Second line.",
        ":::",
        "",
        ":::note[Important]",
        "Critical detail.",
        ":::",
        "",
        "1. Step one",
        "   :::caution",
        "   Indented warning.",
        "   :::",
        "",
        "```md",
        "> [!WARNING]",
        "> Inside code fence.",
        "```not-a-closing-fence",
        "> [!NOTE]",
        "> Still inside code fence.",
        "```",
      ].join("\n"),
    );
  });
});

describe("toStarlightPage", () => {
  it("writes frontmatter Starlight accepts, quoting the title, and an edit link to docs/", () => {
    const page = toStarlightPage(
      "cli.md",
      '# The "seshi" CLI: commands\n\nRun one.\n',
      "Every command.",
      site,
    );
    assert.equal(
      page,
      [
        "---",
        'title: "The \\"seshi\\" CLI: commands"',
        'description: "Every command."',
        'editUrl: "https://github.com/dosu-ai/seshi/edit/main/docs/cli.md"',
        "---",
        "Run one.\n",
      ].join("\n"),
    );
  });
});

describe("toMarkdownPage", () => {
  const origin = "https://docs.dosu.dev";

  it("keeps the title as a heading and makes every link absolute", () => {
    const page = toMarkdownPage(
      "# Install\n\nSee [the CLI](cli.md#flags), [layout](../spec/layout.md) and [above](#top).\n\n\n",
      site,
      origin,
    );
    assert.equal(
      page,
      [
        "# Install",
        "",
        "See [the CLI](https://docs.dosu.dev/seshi/cli/#flags), [layout](https://github.com/dosu-ai/seshi/blob/main/spec/layout.md) and [above](#top).",
        "",
      ].join("\n"),
    );
  });

  it("has no frontmatter and leaves code as it is", () => {
    const page = toMarkdownPage("# CLI\n\n```md\n[z](cli.md)\n```\n", site, origin);
    assert.equal(page, "# CLI\n\n```md\n[z](cli.md)\n```\n");
  });
});

describe("sidebarFromIndex", () => {
  const index = [
    "# seshi docs",
    "## Using it",
    "| Page | For |",
    "|---|---|",
    "| [CLI reference](cli.md) | Every `seshi` command |",
    "| [../SECURITY.md](../SECURITY.md) | Not a page here |",
    "## Running a server",
    "| [S3 sync](s3-sync.md) | Polling a bucket |",
  ].join("\n");

  it("makes one group per heading with the pages its table links to", () => {
    assert.deepEqual(sidebarFromIndex(index, site.pages), [
      {
        label: "Using it",
        items: [{ slug: "cli", label: "CLI reference", description: "Every seshi command" }],
      },
      {
        label: "Running a server",
        items: [{ slug: "s3-sync", label: "S3 sync", description: "Polling a bucket" }],
      },
    ]);
  });

  it("fails when a page is in no table", () => {
    const pages = new Set([...site.pages, "fleet.md"]);
    assert.throws(() => sidebarFromIndex(index, pages), /does not list fleet\.md/);
  });

  it("fails when a page's row says nothing about it", () => {
    for (const row of ["| [CLI reference](cli.md) | |", "| [CLI reference](cli.md) |"]) {
      assert.throws(
        () => sidebarFromIndex(`## Using it\n${row}`, site.pages),
        /does not describe cli\.md/,
      );
    }
  });

  it("reads a row without its closing pipe, which Markdown allows", () => {
    const open = index.replace("Every `seshi` command |", "Every `seshi` command");
    assert.deepEqual(sidebarFromIndex(open, site.pages), sidebarFromIndex(index, site.pages));
  });
});
