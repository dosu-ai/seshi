import type {
  AtifDocument,
  AtifObservationResult,
  AtifStep,
  AtifSubagentRef,
  LlmCall,
  Trace,
  TraceMetaRecord,
  TraceRecord,
} from "@seshi/model";
import { callCost, inputHoldsCache } from "@seshi/model/pricing";

/** A subagent session an ATIF rendering may embed: its trace, and the session its metadata says
 * it is the subagent of. */
export interface AtifSubagent {
  trace: Trace;
  parent_session_id: string | undefined;
}

/** The subagent sessions a session's ATIF rendering may embed, by session id
 * (`subagentTraces` gathers them). */
export type AtifSubagents = ReadonlyMap<string, AtifSubagent>;

/** The format whose tool results can be `subagent_trajectory_ref`s: an ATIF document's. */
const ATIF_FORMAT = "atif";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The refs a tool result's text holds when it is exactly an ATIF `subagent_trajectory_ref`, as
 * an ATIF document's subagent result is stored: `{"subagent_trajectory_ref":[…]}`, each ref
 * whole. */
export function subagentRefs(content: string): AtifSubagentRef[] | undefined {
  if (!content.startsWith('{"subagent_trajectory_ref"')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isObject(value) || Object.keys(value).length !== 1) return undefined;
  const refs = value.subagent_trajectory_ref;
  if (!Array.isArray(refs) || refs.length === 0 || !refs.every(isObject)) return undefined;
  return refs as AtifSubagentRef[];
}

/** The session ids of the subagents an ATIF session's tool results name, in order, each once;
 * none for a session of another format. */
export function subagentSessionIds(trace: Trace): string[] {
  const ids = new Set<string>();
  if (trace.format !== ATIF_FORMAT) return [];
  for (const record of trace.records) {
    if (record.role !== "tool") continue;
    for (const ref of subagentRefs(record.content) ?? []) {
      if (typeof ref.session_id === "string" && ref.session_id !== "") ids.add(ref.session_id);
    }
  }
  return [...ids];
}

function argumentsOf(args: string): unknown {
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function metricsOf(call: LlmCall | undefined, format: string): AtifStep["metrics"] | undefined {
  if (!call) return undefined;
  const metrics: NonNullable<AtifStep["metrics"]> = {};
  const usd = callCost(call, format);
  const usage = call.usage;
  if (!usage) {
    if (usd !== undefined) metrics.cost_usd = usd;
    return Object.keys(metrics).length > 0 ? metrics : undefined;
  }
  // ATIF's `prompt_tokens` counts the cached tokens: added to `input_tokens` only for a format
  // whose input leaves them out.
  const input =
    usage.input_tokens === undefined
      ? undefined
      : (call.input_holds_cache ?? inputHoldsCache(usage, format, call.model))
        ? usage.input_tokens
        : usage.input_tokens +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0);
  if (input !== undefined) metrics.prompt_tokens = input;
  if (usage.output_tokens !== undefined) metrics.completion_tokens = usage.output_tokens;
  if (usage.cache_read_input_tokens !== undefined) {
    metrics.cached_tokens = usage.cache_read_input_tokens;
  }
  if (usd !== undefined) metrics.cost_usd = usd;
  return Object.keys(metrics).length > 0 ? metrics : undefined;
}

/** `trace` as an ATIF-v1.7 document: token usage and cost as step metrics. An ATIF session's tool
 * results that are `subagent_trajectory_ref`s are refs again, and each session they name that
 * `subagents` holds as this session's own subagent is embedded in `subagent_trajectories`, once,
 * with its session id as its `trajectory_id`; any other ref stays as it was stored. */
export function toAtif(trace: Trace, subagents: AtifSubagents = new Map()): AtifDocument {
  return render(trace, subagents, new Set([trace.session_id ?? ""]));
}

function render(trace: Trace, subagents: AtifSubagents, path: ReadonlySet<string>): AtifDocument {
  const records = trace.records;
  const meta = records[0]?.role === "meta" ? (records[0] as TraceMetaRecord) : undefined;
  const calls = new Map((trace.llm_calls ?? []).map((call) => [call.id, call]));
  const counted = new Set<string>();
  const steps: AtifStep[] = [];
  let open: AtifStep | undefined;
  let reasoning: { text: string[]; timestamp: string } | undefined;

  const push = (step: Omit<AtifStep, "step_id">): AtifStep => {
    const full = { step_id: steps.length + 1, ...step } as AtifStep;
    steps.push(full);
    open = full.source === "user" ? undefined : full;
    return full;
  };
  const agentStep = (timestamp: string, message: string, record?: TraceRecord): AtifStep => {
    const step: Omit<AtifStep, "step_id"> = { timestamp, source: "agent", message };
    if (reasoning) step.reasoning_content = reasoning.text.join("\n\n");
    reasoning = undefined;
    const callId = record && "llm_call" in record ? record.llm_call : undefined;
    const call = callId === undefined ? undefined : calls.get(callId);
    if (call?.model) step.model_name = call.model;
    if (callId !== undefined && !counted.has(callId)) {
      counted.add(callId);
      const metrics = metricsOf(call, trace.format);
      if (metrics) step.metrics = metrics;
    }
    return push(step);
  };
  const flushReasoning = () => {
    if (reasoning) agentStep(reasoning.timestamp, "");
  };
  const embedded: AtifDocument[] = [];
  const embeddedIds = new Set<string>();
  const embed = (sessionId: string): boolean => {
    if (embeddedIds.has(sessionId)) return true;
    const sub = subagents.get(sessionId);
    // Only this session's own subagents, so each is embedded once, under its parent; one whose
    // parents loop back to it is left a ref.
    if (!sub || trace.session_id === null || sub.parent_session_id !== trace.session_id) {
      return false;
    }
    if (path.has(sessionId)) return false;
    embeddedIds.add(sessionId);
    embedded.push({
      ...render(sub.trace, subagents, new Set([...path, sessionId])),
      trajectory_id: sessionId,
    });
    return true;
  };
  const observe = (timestamp: string, result: AtifObservationResult) => {
    const step = open ?? agentStep(timestamp, "");
    step.observation ??= { results: [] };
    step.observation.results.push(result);
  };

  for (const record of records) {
    switch (record.role) {
      case "meta":
        break;
      case "user":
      case "system":
        flushReasoning();
        push({ timestamp: record.timestamp, source: record.role, message: record.content });
        break;
      case "reasoning":
        reasoning ??= { text: [], timestamp: record.timestamp };
        reasoning.text.push(record.content);
        break;
      case "assistant": {
        const step = agentStep(record.timestamp, record.content ?? "", record);
        if (record.tool_calls && record.tool_calls.length > 0) {
          step.tool_calls = record.tool_calls.map((call) => ({
            tool_call_id: call.id,
            function_name: call.name,
            arguments: argumentsOf(call.args),
          }));
        }
        break;
      }
      case "tool": {
        flushReasoning();
        const refs = trace.format === ATIF_FORMAT ? subagentRefs(record.content) : undefined;
        observe(record.timestamp, {
          source_call_id: record.tool_call_id,
          ...(refs
            ? {
                subagent_trajectory_ref: refs.map((ref) =>
                  typeof ref.session_id === "string" && embed(ref.session_id)
                    ? { ...ref, trajectory_id: ref.session_id }
                    : ref,
                ),
              }
            : { content: record.content }),
          ...(record.ok !== undefined ? { extra: { is_error: !record.ok } } : {}),
        });
        break;
      }
      case "observation":
        flushReasoning();
        observe(record.timestamp, { content: record.content });
        break;
    }
  }
  flushReasoning();

  const totals = { prompt: 0, completion: 0, cached: 0, cost: 0, any: false };
  for (const step of steps) {
    if (!step.metrics) continue;
    totals.any = true;
    totals.prompt += step.metrics.prompt_tokens ?? 0;
    totals.completion += step.metrics.completion_tokens ?? 0;
    totals.cached += step.metrics.cached_tokens ?? 0;
    totals.cost += step.metrics.cost_usd ?? 0;
  }
  // A total cost only when every call the steps count has one: a partial sum would understate it.
  const priced =
    totals.any && steps.every((step) => !step.metrics || step.metrics.cost_usd !== undefined);
  const model = trace.metadata.model ?? meta?.model;
  const document: AtifDocument = {
    schema_version: "ATIF-v1.7",
    ...(trace.session_id !== null ? { session_id: trace.session_id } : {}),
    agent: {
      name: trace.source,
      version: meta?.agent_version ?? "unknown",
      ...(model ? { model_name: model } : {}),
    },
    steps,
    final_metrics: {
      ...(totals.any
        ? {
            total_prompt_tokens: totals.prompt,
            total_completion_tokens: totals.completion,
            total_cached_tokens: totals.cached,
          }
        : {}),
      ...(priced ? { total_cost_usd: totals.cost } : {}),
      total_steps: steps.length,
    },
    ...(embedded.length > 0 ? { subagent_trajectories: embedded } : {}),
    extra: {
      seshi: {
        content_hash: trace.content_hash,
        format: trace.format,
        ...(trace.project !== undefined ? { project: trace.project } : {}),
        ...(trace.branch !== undefined ? { branch: trace.branch } : {}),
      },
    },
  };
  return document;
}
