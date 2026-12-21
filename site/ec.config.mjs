// Code blocks. This lives in its own file because a plugin cannot be passed through
// astro.config.ts: the API reference draws its examples with Starlight's <Code> component, which
// reads the options from here.

import { defineEcConfig } from "@astrojs/starlight/expressive-code";

/** The name each block's bar shows for its language. */
const LANGUAGES = {
  bash: "Shell",
  json: "JSON",
  jsonc: "JSON",
  powershell: "PowerShell",
  python: "Python",
  sh: "Shell",
  shell: "Shell",
  sql: "SQL",
  toml: "TOML",
  ts: "TypeScript",
  yaml: "YAML",
};

/** Puts the language's name on the block's bar as `data-language`, which brand.css prints. It is
 * an attribute, not text, so neither search nor a copied block picks it up. */
const languageBar = {
  name: "seshi-language-bar",
  hooks: {
    postprocessRenderedBlock({ codeBlock, renderData }) {
      const bar = renderData.blockAst.children?.find((node) => node.tagName === "figcaption");
      if (bar) bar.properties.dataLanguage = LANGUAGES[codeBlock.language] ?? "Text";
    },
  },
};

export default defineEcConfig({
  themes: ["github-dark-default", "github-light"],
  minSyntaxHighlightingColorContrast: 5.5,
  defaultProps: { frame: "none", wrap: false },
  plugins: [languageBar],
  styleOverrides: {
    borderColor: "var(--sl-color-hairline)",
    borderRadius: "var(--seshi-radius)",
    borderWidth: "1px",
    codeBackground: "var(--seshi-code)",
    codeFontFamily: "var(--sl-font-mono)",
    codeFontSize: "0.84375rem",
    codeLineHeight: "1.65",
    codePaddingBlock: "0.875rem",
    codePaddingInline: "1rem",
    frames: {
      inlineButtonBackgroundIdleOpacity: "0",
      inlineButtonBorderOpacity: "0",
      shadowColor: "transparent",
    },
  },
});
