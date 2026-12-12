import { firstJsonlField, lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter, type JsonObject } from "@seshi/kit";
import { withEmptyChunks } from "./chunks";
import { injected } from "./injected";
import { OMP_CAPTURE } from "./omp-capture";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** omp's logs are pi's with lines of its own (a `title` first, `model_usage`, `custom`,
 * `credential_pin`), which the library reads as pi's and skips. They are filed as `omp`, and a
 * sample is omp's, not pi's, when one of those lines is in it (`refines`). */
export const OMP_FORMAT: FormatAdapter = withEmptyChunks(
  lettaAdapter({
    source: "omp",
    parser: "pi",
    refines: "pi",
    revision: 1,
    detect: {
      record: (row) =>
        (row.type === "title" && typeof row.v === "number") ||
        (row.type === "model_usage" && typeof row.id === "string") ||
        (row.type === "model_change" && isObject(row.runtime)),
    },
    inject: injected,
    // The omp version that started the session, from its first model's `runtime`.
    agentVersion: (transcript) =>
      firstJsonlField(transcript, (row) =>
        isObject(row.runtime) ? row.runtime.version : undefined,
      ),
  }),
);

export const omp = defineIntegration({
  name: "omp",
  formats: [OMP_FORMAT],
  capture: OMP_CAPTURE,
});
