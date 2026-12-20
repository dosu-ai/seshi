import { firstJsonlField, lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { COPILOT_CLI_CAPTURE } from "./capture";
import { promptsFromUserMessages } from "./copilot-log";

export { COPILOT_CLI_CAPTURE } from "./capture";
export { promptsFromUserMessages } from "./copilot-log";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** One of Copilot CLI's events: `{ type: "session.start" | "user.message" | …, data, id }`. */
const isCopilotEvent = (row: Record<string, unknown>) =>
  typeof row.type === "string" &&
  /^(session|user|assistant|tool|hook|subagent)\./.test(row.type) &&
  isObject(row.data) &&
  typeof row.id === "string";

const LETTA = lettaAdapter({
  source: "copilot-cli",
  detect: { record: isCopilotEvent },
  prepare: promptsFromUserMessages,
  agentVersion: (transcript) =>
    firstJsonlField(transcript, (row) =>
      row.type === "session.start" && isObject(row.data) ? row.data.copilotVersion : undefined,
    ),
});

/** Every line of `text` is an event in Copilot's shape, of any name (`skill.invoked`,
 * `permission.assentDetected`, `prompt_cache_tool_update`, …). */
function onlyEvents(text: string): boolean {
  return text.split("\n").every((line) => {
    if (line.trim() === "") return true;
    try {
      const row: unknown = JSON.parse(line);
      return (
        isObject(row) &&
        typeof row.type === "string" &&
        row.type !== "" &&
        isObject(row.data) &&
        typeof row.id === "string"
      );
    } catch {
      return false;
    }
  });
}

/** Copilot CLI's events (and the GitHub Copilot app's, which shares its store). */
export const COPILOT_CLI_FORMAT: FormatAdapter = {
  ...LETTA,
  normalize(transcript, chunk, hints) {
    try {
      return LETTA.normalize(transcript, chunk, hints);
    } catch (err) {
      // Letta's parser refuses a log of only events it skips (a subagent starting, a change of
      // folder, a blanked prompt hook). As a chunk, that is a chunk with nothing to add.
      const refused = (err as { code?: unknown }).code === "invalid_input";
      if (chunk && refused && onlyEvents(transcript)) return [];
      throw err;
    }
  },
};

export const copilotCli = defineIntegration({
  name: "copilot-cli",
  formats: [COPILOT_CLI_FORMAT],
  capture: COPILOT_CLI_CAPTURE,
});
