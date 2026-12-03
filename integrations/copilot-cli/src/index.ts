import { firstJsonlField, lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import { COPILOT_CLI_CAPTURE } from "./capture";
import { promptsFromUserMessages } from "./copilot-log";

export { COPILOT_CLI_CAPTURE } from "./capture";
export { promptsFromUserMessages } from "./copilot-log";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Copilot CLI's events (and the GitHub Copilot app's, which shares its store). */
export const COPILOT_CLI_FORMAT: FormatAdapter = lettaAdapter({
  source: "copilot-cli",
  // `{ type: "session.start" | "user.message" | …, data, id, timestamp, parentId }`.
  detect: {
    record: (row) =>
      typeof row.type === "string" &&
      /^(session|user|assistant|tool|hook|subagent)\./.test(row.type) &&
      isObject(row.data) &&
      typeof row.id === "string",
  },
  prepare: promptsFromUserMessages,
  agentVersion: (transcript) =>
    firstJsonlField(transcript, (row) =>
      row.type === "session.start" && isObject(row.data) ? row.data.copilotVersion : undefined,
    ),
});

export const copilotCli = defineIntegration({
  name: "copilot-cli",
  formats: [COPILOT_CLI_FORMAT],
  capture: COPILOT_CLI_CAPTURE,
});
