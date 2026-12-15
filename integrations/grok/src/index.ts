import { lettaAdapter } from "@seshi/formats";
import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import type { NormalizedRecord } from "@seshi/model";
import { GROK_CAPTURE } from "./capture";
import { grokAsClaude, isGrokUpdate } from "./grok-log";

export { GROK_CAPTURE } from "./capture";
export { grokAsClaude } from "./grok-log";

/** The library has no grok parser: its log is rewritten as Claude Code's and read by that one. */
const LETTA = lettaAdapter({
  source: "claude-code",
  detect: { record: isGrokUpdate },
  inject: grokAsClaude,
});

const named = (records: NormalizedRecord[]): NormalizedRecord[] => {
  const meta = records[0];
  return meta?.role === "meta" ? [{ ...meta, source: "grok" }, ...records.slice(1)] : records;
};

/** grok's session log. */
export const GROK_FORMAT: FormatAdapter = {
  ...LETTA,
  source: "grok",
  normalize(transcript, chunk, hints) {
    const out = LETTA.normalize(transcript, chunk, hints);
    return Array.isArray(out) ? named(out) : { ...out, records: named(out.records) };
  },
};

export const grok = defineIntegration({
  name: "grok",
  formats: [GROK_FORMAT],
  capture: GROK_CAPTURE,
});
