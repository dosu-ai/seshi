import { lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter, type JsonObject } from "@seshi/kit";
import { PI_CAPTURE } from "./capture";
import { withEmptyChunks } from "./chunks";
import { injected } from "./injected";

export { PI_CAPTURE } from "./capture";

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const PI_FORMAT: FormatAdapter = withEmptyChunks(
  lettaAdapter({
    source: "pi",
    // 2: extensions' custom messages stored as synthetic user records, flagged ones left out.
    revision: 2,
    detect: {
      record: (row) =>
        (row.type === "session" && typeof row.id === "string" && typeof row.cwd === "string") ||
        // Droid's message lines take this shape too, and carry a `seq`.
        (row.type === "message" &&
          isObject(row.message) &&
          typeof row.message.role === "string" &&
          !("seq" in row)),
    },
    inject: injected,
  }),
);

export const pi = defineIntegration({
  name: "pi",
  formats: [PI_FORMAT],
  capture: PI_CAPTURE,
});

export { OMP_FORMAT, omp } from "./omp";
