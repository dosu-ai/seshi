import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { ANTIGRAVITY_CAPTURE } from "./capture";
import { ANTIGRAVITY, isAntigravityStep, normalizeAntigravity } from "./format";

export { ANTIGRAVITY_CAPTURE } from "./capture";
export * from "./format";

/** Antigravity's step logs: the agy CLI's, its app's and its IDE's. */
export const ANTIGRAVITY_FORMAT: FormatAdapter = {
  source: ANTIGRAVITY,
  chunkable: true,
  version: "1",
  detect: { record: isAntigravityStep },
  normalize: (transcript, chunk) =>
    normalizeAntigravity(transcript, { partial: chunk !== undefined }),
};

export const antigravity = defineIntegration({
  name: ANTIGRAVITY,
  formats: [ANTIGRAVITY_FORMAT],
  capture: ANTIGRAVITY_CAPTURE,
});
