import type { FormatAdapter } from "@seshi/kit";
import { CURSOR_CLOUD_API, isRunLine, normalizeCursorCloudTranscript } from "./format";

export * from "./api";
export * from "./connector";
export * from "./format";

/** `cursor-cloud-api` logs (F7): one line per run, each line normalizing on its own. */
export const CURSOR_CLOUD_FORMAT: FormatAdapter = {
  source: CURSOR_CLOUD_API,
  chunkable: true,
  // 2: a tool call's arguments or result Cursor cut (`truncated: { args, result }`) is marked.
  // 3: each run's usage is an LLM call, with its tokens and Cursor's cost.
  version: "3",
  detect: { record: isRunLine },
  normalize: (transcript, chunk) =>
    normalizeCursorCloudTranscript(transcript, { partial: chunk !== undefined }),
};
