import { ATIF_FORMAT } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { DEVIN_CAPTURE } from "./capture";
import { DEVIN_CLOUD_CONNECTOR } from "./cloud";
import { devinAttributes } from "./otel";

export { DEVIN_CAPTURE } from "./capture";
export * from "./cloud";
export { devinAttributes } from "./otel";

/** ATIF without detection: the document matches ATIF's too, so the uploader names the format. */
export const DEVIN_FORMAT: FormatAdapter = (() => {
  const { detect: _detect, ...atif } = ATIF_FORMAT;
  return { ...atif, source: "devin" };
})();

export const devin = defineIntegration({
  name: "devin",
  formats: [DEVIN_FORMAT],
  connectors: [DEVIN_CLOUD_CONNECTOR],
  capture: DEVIN_CAPTURE,
  spanMappers: [devinAttributes],
});
