import { ATIF_FORMAT } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { DEVIN_CAPTURE } from "./capture";
import { devinAttributes } from "./otel";

export { DEVIN_CAPTURE } from "./capture";
export { devinAttributes } from "./otel";

/** ATIF without detection: the document matches ATIF's too, so the uploader names the format. */
export const DEVIN_FORMAT: FormatAdapter = (() => {
  const { detect: _detect, ...atif } = ATIF_FORMAT;
  return { ...atif, source: "devin" };
})();

export const devin = defineIntegration({
  name: "devin",
  formats: [DEVIN_FORMAT],
  capture: DEVIN_CAPTURE,
  spanMappers: [devinAttributes],
});
