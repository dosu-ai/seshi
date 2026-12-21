import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { moved } from "../src/moved.ts";

const docs = join(import.meta.dirname, "..", "..", "docs");

/** The anchors of a page's headings, as GitHub and the site write them. */
function anchors(slug: string): Set<string> {
  const text = readFileSync(join(docs, `${slug}.md`), "utf8").replace(/^```[\s\S]*?^```$/gm, "");
  return new Set(
    [...text.matchAll(/^#{2,6} (.+)$/gm)].map(([, heading = ""]) =>
      heading
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, "")
        .replaceAll(" ", "-"),
    ),
  );
}

for (const [page, sections] of Object.entries(moved)) {
  test(`every section that left ${page} is where moved.ts says`, () => {
    const here = anchors(page);
    for (const [old, target] of Object.entries(sections)) {
      const [slug = "", anchor] = target.split("#");
      assert.ok(!here.has(old), `${page}#${old} is still on its page`);
      if (anchor) assert.ok(anchors(slug).has(anchor), `${page}#${old} goes to ${target}, which is gone`);
      else readFileSync(join(docs, `${slug}.md`));
    }
  });
}
