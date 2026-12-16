import { defineIntegration, type FormatAdapter } from "@seshi/kit";
import type { LlmCall, NormalizedRecord } from "@seshi/model";
import { ampThread } from "./thread";

export { ampThread, ampUploadFields } from "./thread";

export const AMP_FORMAT: FormatAdapter = {
  source: "amp",
  chunkable: false,
  normalize(transcript) {
    const { version, messages } = ampThread(JSON.parse(transcript));
    const records: NormalizedRecord[] = [
      { role: "meta", source: "amp", ...(version && { agent_version: version }) },
    ];
    const calls: LlmCall[] = [];
    for (const { id, role, timestamp, metrics, stopReason, blocks } of messages) {
      if (role === "assistant") {
        const call: LlmCall = { id, ...metrics };
        if (timestamp) call.started_at = timestamp;
        if (stopReason) call.stop_reason = stopReason;
        calls.push(call);
      }
      // Separate records keep prose searchable even when the same message calls tools.
      for (const block of blocks) {
        block.id = id;
        if (block.role === "assistant" || block.role === "reasoning") block.llm_call = id;
        records.push(block);
      }
    }
    return { records, llm_calls: calls };
  },
};

export const amp = defineIntegration({ name: "amp", formats: [AMP_FORMAT] });
