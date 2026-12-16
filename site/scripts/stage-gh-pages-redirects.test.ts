import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isPlaintextDocPath,
  renderRedirectHtml,
  targetUrlForHtmlPath,
} from "./stage-gh-pages-redirects.ts";

describe("stage-gh-pages-redirects", () => {
  it("maps dist HTML files to canonical docs.dosu.dev/seshi URLs", () => {
    assert.equal(targetUrlForHtmlPath("index.html"), "https://docs.dosu.dev/seshi/");
    assert.equal(targetUrlForHtmlPath("404.html"), "https://docs.dosu.dev/seshi/");
    assert.equal(targetUrlForHtmlPath("install/index.html"), "https://docs.dosu.dev/seshi/install/");
    assert.equal(
      targetUrlForHtmlPath("api/operations/health/index.html"),
      "https://docs.dosu.dev/seshi/api/operations/health/",
    );
  });

  it("renders noindex canonical meta-refresh redirect HTML", () => {
    const html = renderRedirectHtml("https://docs.dosu.dev/seshi/install/");
    assert(html.includes('<meta name="robots" content="noindex, follow">'));
    assert(html.includes('<link rel="canonical" href="https://docs.dosu.dev/seshi/install/">'));
    assert(html.includes('<meta http-equiv="refresh" content="0; url=https://docs.dosu.dev/seshi/install/">'));
    assert(html.includes("window.location.search + window.location.hash"));
  });

  it("renders dynamic path-preserving 404 fallback script", () => {
    const html = renderRedirectHtml("https://docs.dosu.dev/seshi/", true);
    assert(html.includes("window.location.pathname"));
    assert(html.includes("https://docs.dosu.dev/seshi"));
  });

  it("preserves plaintext markdown and llms files while skipping sitemaps and assets", () => {
    assert.equal(isPlaintextDocPath("install.md"), true);
    assert.equal(isPlaintextDocPath("index.md"), true);
    assert.equal(isPlaintextDocPath("llms.txt"), true);
    assert.equal(isPlaintextDocPath("llms-small.txt"), true);
    assert.equal(isPlaintextDocPath("_llms-txt/running-a-server.txt"), true);
    assert.equal(isPlaintextDocPath("sitemap-index.xml"), false);
    assert.equal(isPlaintextDocPath("_astro/main.css"), false);
  });
});
