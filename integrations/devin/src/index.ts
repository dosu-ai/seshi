import { ATIF_FORMAT } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { DEVIN_CAPTURE } from "./capture";

export { DEVIN_CAPTURE } from "./capture";

/** A Devin CLI session: the ATIF document seshi rebuilds from Devin's database, embedded
 * subagents included. No detection: the same document is ATIF's too, and the uploader names it. */
export const DEVIN_FORMAT: FormatAdapter = (() => {
  const { detect: _detect, ...atif } = ATIF_FORMAT;
  return { ...atif, source: "devin" };
})();

export const devin = defineIntegration({
  name: "devin",
  formats: [DEVIN_FORMAT],
  capture: DEVIN_CAPTURE,
});
