import { firstJsonlField, lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { DROID_CAPTURE } from "./capture";
import { droidAsClaude } from "./droid-log";

export { DROID_CAPTURE } from "./capture";
export { droidAsClaude } from "./droid-log";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A line of Droid's log: its `session_start`, or a message, which carries a `seq`. */
const isDroidLine = (row: Record<string, unknown>) =>
  (row.type === "session_start" && typeof row.id === "string" && typeof row.version === "number") ||
  (row.type === "message" && typeof row.seq === "number" && isObject(row.message));

/** Droid's session log, read by Letta's Claude Code parser once its lines take that shape. A
 * subagent's names the session that started it on its first line (`callingSessionId`). */
export const DROID_FORMAT: FormatAdapter = {
  ...lettaAdapter({
    source: "droid",
    parser: "claude-code",
    detect: { record: isDroidLine },
    inject: droidAsClaude,
  }),
  parent: (transcript) =>
    firstJsonlField(
      transcript.trimStart(),
      (row) => (row.type === "session_start" ? row.callingSessionId : undefined),
      1,
    ),
};

export const droid = defineIntegration({
  name: "droid",
  formats: [DROID_FORMAT],
  capture: DROID_CAPTURE,
});
