import { docsLoader } from "@astrojs/starlight/loaders";
import { docsSchema } from "@astrojs/starlight/schema";
import { defineCollection } from "astro:content";

// src/content/docs/ is written by scripts/sync-docs.ts from docs/; edit the pages there.
export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema() }),
};
