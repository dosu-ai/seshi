import { defineIntegration } from "@seshi/kit";
import { AMP_CAPTURE } from "./capture";

export { AMP_CAPTURE } from "./capture";
export { AmpFormatError, ampUpload } from "./convert";

/** Amp: live capture through an Amp plugin. Its threads are converted to ATIF documents and read
 * by seshi's ATIF reader, so the integration adds no format of its own. */
export const amp = defineIntegration({
  name: "amp",
  capture: AMP_CAPTURE,
});
