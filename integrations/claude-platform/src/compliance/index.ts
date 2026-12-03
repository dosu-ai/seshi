import type { FormatAdapter } from "@seshi/kit";
import { CLAUDE_COMPLIANCE_API, isMessageLine, normalizeCompliance } from "./format";

export * from "./api";
export * from "./connector";
export * from "./format";

/** `claude-compliance-api` logs: one line per message, each line normalizing on its own. */
export const CLAUDE_COMPLIANCE_FORMAT: FormatAdapter = {
  source: CLAUDE_COMPLIANCE_API,
  chunkable: true,
  detect: { record: isMessageLine },
  normalize: (transcript, chunk) =>
    normalizeCompliance(transcript, { partial: chunk !== undefined }),
};
