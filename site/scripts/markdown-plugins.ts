// What the docs' Markdown gains on its way to HTML, for brand.css to use. Both are attributes, so
// the text a reader copies or a search indexes stays as docs/ has it.

import type { HastPluginDefinition } from "satteri";

/** Copies each column's heading onto its cells as `data-column`. On a narrow screen every row is
 * stacked and its cells are labelled with it, so a reference table still reads when its columns no
 * longer fit side by side. */
export function tableLabels(): HastPluginDefinition {
  let headings: string[] = [];
  let column = 0;
  return {
    name: "table-labels",
    element: {
      filter: ["table", "tr", "th", "td"],
      visit(node, ctx) {
        if (node.tagName === "table") headings = [];
        if (node.tagName === "tr") column = 0;
        if (node.tagName === "th") headings.push(ctx.textContent(node).trim());
        if (node.tagName === "td") {
          const heading = headings[column++];
          if (heading) ctx.setProperty(node, "data-column", heading);
        }
      },
    },
  };
}

/** The longest inline code, in characters, that a line can hold whole on a phone and in a table. */
const SHORT = 20;

/** Keeps a flag whole, so that `--set` never ends one line with its dashes and starts the next
 * with its name. Short inline code stays on one line. A longer command may break, but only between
 * its words, and a long path may break anywhere. */
export function shortCode(): HastPluginDefinition {
  return {
    name: "short-code",
    element: {
      filter: ["code"],
      visit(node, ctx) {
        const text = ctx.textContent(node);
        if (text.length <= SHORT) {
          ctx.setProperty(node, "data-short", "");
          return;
        }
        const parent = ctx.parent(node);
        if (parent.type === "element" && parent.tagName === "pre") return;
        const words = text.split(/( )/);
        const whole = (word: string) => word.includes("-") && word.length <= SHORT;
        if (words.length === 1 || !words.some(whole)) return;
        ctx.setField(
          node,
          "children",
          words.map((value) =>
            whole(value)
              ? {
                  type: "element",
                  tagName: "span",
                  properties: { "data-short": "" },
                  children: [{ type: "text", value }],
                }
              : { type: "text", value },
          ),
        );
      },
    },
  };
}
