/** Devin's pass for `capture.redact_tool_calls`, over the ATIF document seshi rebuilds. Tool
 * inputs and results lose their strings; what the person and the model said stays. Devin's own
 * text (system steps: the environment it describes, the skills it lists) and every subagent's, which
 * is all its parent's tool call, are blanked like a tool's output. Unknown fields keep only their
 * shape. Imports only `@seshi/kit` (loaded with the capture agent). */

import { blankResult, blankStrings, isJsonObject, redactRecords, reshape } from "@seshi/kit";

const list = (each: (value: unknown) => unknown) => (value: unknown) =>
  Array.isArray(value) ? value.map(each) : blankStrings(value);

const call = (value: unknown) =>
  reshape(value, {
    keep: ["tool_call_id", "function_name"],
    walk: { arguments: (args) => blankStrings(args) },
  });

const result = (value: unknown) =>
  reshape(value, {
    keep: ["source_call_id"],
    walk: {
      content: blankResult,
      extra: (extra) => reshape(extra, { keep: ["is_error"] }),
      subagent_trajectory_ref: list((ref) => reshape(ref, { keep: ["trajectory_id"] })),
    },
  });

const KEPT = ["step_id", "timestamp", "source", "model_name", "metrics"];

const toolWalks = {
  tool_calls: list(call),
  observation: (value: unknown) => reshape(value, { walk: { results: list(result) } }),
};

/** A step of the main conversation: a system step loses its text. */
function step(value: unknown): unknown {
  const spoken = isJsonObject(value) && (value.source === "user" || value.source === "agent");
  return reshape(value, {
    keep: spoken ? [...KEPT, "message", "reasoning_content"] : KEPT,
    walk: toolWalks,
  });
}

/** A subagent's step: every text goes. */
const subagentStep = (value: unknown) => reshape(value, { keep: KEPT, walk: toolWalks });

const agent = (value: unknown) => reshape(value, { keep: ["name", "model_name"] });

function trajectory(value: unknown, eachStep: (value: unknown) => unknown): unknown {
  return reshape(value, {
    keep: ["schema_version", "session_id", "trajectory_id"],
    walk: {
      agent,
      steps: list(eachStep),
      extra: (extra) =>
        reshape(extra, { keep: ["devin_session", "cwd", "workspace_dirs", "started_at"] }),
      subagent_trajectories: list((sub) => trajectory(sub, subagentStep)),
    },
  });
}

export function redactDevinToolCalls(text: string): string {
  return redactRecords(text, "json", (document) => trajectory(document, step));
}
