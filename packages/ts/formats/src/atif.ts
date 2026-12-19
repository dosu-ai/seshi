/** ATIF documents, adjusted around what @letta-ai/trajectory's atif adapter does with them.
 *
 * ATIF is Harbor's Agent Trajectory Interchange Format (harbor-framework/harbor, RFC 0001): one
 * JSON document per session, exported by a tool such as Decant from whichever harness ran it.
 * The adapter reads ATIF-v1.0 through ATIF-v1.7 and loses two things a reader wants.
 *
 * ATIF-v1.8, the current version, differs from v1.7 only by the `audio` content part. The
 * adapter is handed a v1.8 document as v1.7 with each audio part turned into the text
 * `[audio]`, the placeholder it already writes for an image; one it was given as is would be
 * dropped from the text without a trace.
 *
 * The harness: the adapter stamps every meta record `source: "atif"`, so a Claude Code session
 * and a Codex session look the same in a trace. The document names the harness in `agent.name`
 * (Harbor's names: `claude-code`, `codex`, `copilot-cli`), and that becomes the meta record's
 * `source` when it is usable as one; `atif` otherwise. The session stays filed under
 * `agent: "atif"`, which is what the archive id derives from.
 *
 * Tool errors: ATIF has no standard success flag, so the adapter emits tool records with no
 * `ok`. A result whose `extra.is_error` is a boolean (Decant writes it) gets `ok` from it.
 *
 * Metrics: the adapter drops each step's `metrics`. An agent step's tokens and `cost_usd` become
 * an LLM call that the step's records name, as every source's model calls are kept.
 *
 * Subagents: the adapter leaves embedded `subagent_trajectories` unnormalized. `splitAtif` takes
 * them out of the document before it is normalized, as documents of their own, so each is
 * stored as its own session with `parent_session_id`, as a subagent posted separately is. */

import {
  type FormatAdapter,
  type FormatSplit,
  isScopeCoordinate,
  type LlmCall,
  type NormalizedRecord,
  type TokenUsage,
} from "@seshi/model";
import type { SourceCalls } from "./calls";
import { lettaAdapter } from "./letta";

export const ATIF = "atif" as const;

const SUPPORTED_VERSION = /^ATIF-v1\.[0-8]$/;

const AUDIO_VERSION = "ATIF-v1.8";

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseDocument(transcript: string): Json | null {
  try {
    const value = JSON.parse(transcript) as unknown;
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function unsupportedAtifVersion(transcript: string): string | null {
  const version = parseDocument(transcript)?.schema_version;
  if (typeof version !== "string" || SUPPORTED_VERSION.test(version)) return null;
  return `${version} is not supported: this normalizer reads ATIF-v1.0 through ATIF-v1.8`;
}

function withoutAudio(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((part) =>
    isObject(part) && part.type === "audio" ? { type: "text", text: "[audio]" } : part,
  );
}

export function asAdapterVersion(transcript: string): string {
  const document = parseDocument(transcript);
  if (document?.schema_version !== AUDIO_VERSION || !Array.isArray(document.steps)) {
    return transcript;
  }
  const steps = document.steps.map((step) => {
    if (!isObject(step)) return step;
    const observation = step.observation;
    const results = isObject(observation) ? observation.results : undefined;
    return {
      ...step,
      message: withoutAudio(step.message),
      ...(Array.isArray(results)
        ? {
            observation: {
              ...(observation as Json),
              results: results.map((result) =>
                isObject(result) ? { ...result, content: withoutAudio(result.content) } : result,
              ),
            },
          }
        : {}),
    };
  });
  return JSON.stringify({ ...document, schema_version: "ATIF-v1.7", steps });
}

export function atifSource(document: Json | null): string {
  const agent = document?.agent;
  const name = isObject(agent) ? agent.name : undefined;
  return typeof name === "string" && name.trim() !== "" && isScopeCoordinate(name) ? name : ATIF;
}

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/** The error flag of each tool record the adapter emits, by the record's `tool_call_id`.
 *
 * The adapter renames a call id the document repeats (`c`, `c__2`, …) and links each result to
 * the first call with its id that no earlier result took, dropping a result with none left. This
 * follows the same two passes over the same events, so a flag lands on the record of the result
 * that carried it: every call's final id first, then each result in document order. Only agent
 * steps' calls count, and only results with a `source_call_id`; a user step's observation is
 * never read. */
function errorFlags(document: Json | null): Map<string, boolean> {
  const flags = new Map<string, boolean>();
  const steps = document?.steps;
  if (!Array.isArray(steps)) return flags;

  const used = new Set<string>();
  const open = new Map<string, { id: string; taken: boolean }[]>();
  const results: { callId: string; isError: unknown }[] = [];
  // The adapter's event index, which names a call that has no id of its own.
  let event = 0;
  for (const step of steps) {
    if (!isObject(step)) continue;
    event += 1;
    if (step.source === "user") continue;
    if (step.source === "agent") {
      if (typeof step.reasoning_content === "string") event += 1;
      for (const call of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
        event += 1;
        const sourceId =
          nonEmpty(isObject(call) ? call.tool_call_id : undefined) ?? `call_${event}`;
        let id = sourceId;
        for (let suffix = 2; used.has(id); suffix += 1) id = `${sourceId}__${suffix}`;
        used.add(id);
        open.set(sourceId, [...(open.get(sourceId) ?? []), { id, taken: false }]);
      }
    }
    const observed = isObject(step.observation) ? step.observation.results : undefined;
    for (const result of Array.isArray(observed) ? observed : []) {
      event += 1;
      const callId = nonEmpty(isObject(result) ? result.source_call_id : undefined);
      if (callId === undefined) continue;
      const extra = isObject(result) && isObject(result.extra) ? result.extra : undefined;
      results.push({ callId, isError: extra?.is_error });
    }
  }
  for (const { callId, isError } of results) {
    const call = open.get(callId)?.find((entry) => !entry.taken);
    if (!call) continue;
    call.taken = true;
    if (typeof isError === "boolean") flags.set(call.id, isError);
  }
  return flags;
}

export function withAtifDetails(
  transcript: string,
  records: NormalizedRecord[],
): NormalizedRecord[] {
  const document = parseDocument(transcript);
  const source = atifSource(document);
  const flags = errorFlags(document);
  return records.map((record) => {
    if (record.role === "meta") return { ...record, source };
    if (record.role !== "tool") return record;
    const isError = flags.get(record.tool_call_id);
    return isError === undefined ? record : { ...record, ok: !isError };
  });
}

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;

/** An agent step's `metrics` as token usage. ATIF's `prompt_tokens` counts the cached tokens,
 * as OpenAI's usage does, so it is `input_tokens` as is (`inputHoldsCache` reads it so for an
 * `atif` trace). */
function usageOf(metrics: Json): TokenUsage | undefined {
  const usage: TokenUsage = {};
  const input = count(metrics.prompt_tokens);
  const output = count(metrics.completion_tokens);
  const cached = count(metrics.cached_tokens);
  if (input !== undefined) usage.input_tokens = input;
  if (output !== undefined) usage.output_tokens = output;
  if (cached !== undefined) usage.cache_read_input_tokens = cached;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

/** The LLM call each agent step's `metrics` describes: its model, token usage and the cost the
 * document reports. Matched to the step's records by its timestamp (`attachCalls`), so a step
 * that shares its timestamp with another agent step names no call. Token ids and logprobs are
 * not kept. */
export function atifCalls(transcript: string): SourceCalls {
  const document = parseDocument(transcript);
  const steps = Array.isArray(document?.steps) ? document.steps : [];
  const agent = isObject(document?.agent) ? document.agent : undefined;
  const calls: LlmCall[] = [];
  const sites: SourceCalls["sites"] = [];
  // A timestamp more than one agent step has: their records cannot be told apart by it, so none
  // of them names a call, metrics or not.
  const stamps = new Map<unknown, number>();
  for (const step of steps) {
    if (!isObject(step) || step.source !== "agent") continue;
    stamps.set(step.timestamp, (stamps.get(step.timestamp) ?? 0) + 1);
  }
  steps.forEach((step, index) => {
    if (!isObject(step) || step.source !== "agent" || !isObject(step.metrics)) return;
    if ((stamps.get(step.timestamp) ?? 0) > 1) return;
    const usage = usageOf(step.metrics);
    const cost = step.metrics.cost_usd;
    const cost_usd =
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
    if (usage === undefined && cost_usd === undefined) return;
    const model = nonEmpty(step.model_name) ?? nonEmpty(agent?.model_name);
    const id = `step-${index + 1}`;
    calls.push({
      id,
      ...(model ? { model } : {}),
      ...(usage ? { usage } : {}),
      ...(cost_usd !== undefined ? { cost_usd } : {}),
    });
    sites.push({ timestamp: step.timestamp, call: id });
  });
  return { calls, sites };
}

/** The most subagents one document is split into, nested ones included: each is a write of its
 * own. A document with more is refused. */
export const MAX_SUBAGENTS = 256;

/** A document's embedded `subagent_trajectories`, nested ones too, each as a document of its own
 * with the session it is stored as, and the document without them. Each subagent is filed under
 * its own `session_id`, or under `<parent>/<trajectory_id>` when it has none or one already taken;
 * the parent's `subagent_trajectory_ref`s that name it by `trajectory_id` are given that
 * `session_id`, so the stored parent says which session each ref is. A subagent's missing
 * `schema_version` and `agent` are its parent's. `undefined` for a document with none. */
export function splitAtif(transcript: string, sessionKey: string): FormatSplit | undefined {
  const root = parseDocument(transcript);
  if (!root || !hasSubagents(root)) return undefined;
  const sessions: FormatSplit["sessions"] = [];
  const taken = new Set([sessionKey]);
  const keyOf = (sub: Json, parent: string, index: number): string => {
    const own = nonEmpty(sub.session_id);
    if (own !== undefined && !taken.has(own)) return own;
    const base = `${parent}/${nonEmpty(sub.trajectory_id) ?? `subagent-${index + 1}`}`;
    let key = base;
    for (let n = 2; taken.has(key); n += 1) key = `${base}~${n}`;
    return key;
  };
  const visit = (document: Json, key: string, inherited: Json): Json => {
    const subs = Array.isArray(document.subagent_trajectories)
      ? document.subagent_trajectories.filter(isObject)
      : [];
    const named = new Map<string, string>();
    const children: { key: string; document: Json }[] = [];
    subs.forEach((sub, index) => {
      // `taken` holds the document's own session and every subagent's so far.
      if (taken.size > MAX_SUBAGENTS) {
        throw new AtifInputError(
          `the document embeds more than ${MAX_SUBAGENTS} subagent trajectories`,
        );
      }
      const child = keyOf(sub, key, index);
      taken.add(child);
      const trajectory = nonEmpty(sub.trajectory_id);
      if (trajectory !== undefined) named.set(trajectory, child);
      children.push({ key: child, document: sub });
    });
    const { subagent_trajectories: _embedded, ...rest } = document;
    const own: Json = {
      ...(inherited.schema_version !== undefined && rest.schema_version === undefined
        ? { schema_version: inherited.schema_version }
        : {}),
      ...(inherited.agent !== undefined && rest.agent === undefined
        ? { agent: inherited.agent }
        : {}),
      ...rest,
      ...(Array.isArray(rest.steps) && named.size > 0
        ? { steps: rest.steps.map((step) => withRefSessions(step, named)) }
        : {}),
    };
    // Each subagent's entry before its own subagents', so a parent is always written first.
    for (const child of children) {
      const entry = { session_key: child.key, parent_session_id: key, transcript: "" };
      sessions.push(entry);
      entry.transcript = JSON.stringify(
        visit(child.document, child.key, { schema_version: own.schema_version, agent: own.agent }),
      );
    }
    return own;
  };
  const parent = JSON.stringify(visit(root, sessionKey, {}));
  return { transcript: parent, sessions };
}

function hasSubagents(document: Json): boolean {
  return Array.isArray(document.subagent_trajectories) && document.subagent_trajectories.length > 0;
}

/** `step` with each `subagent_trajectory_ref` that names an embedded subagent by `trajectory_id`
 * given the session it is stored as. */
function withRefSessions(step: unknown, named: ReadonlyMap<string, string>): unknown {
  if (!isObject(step) || !isObject(step.observation)) return step;
  const results = step.observation.results;
  if (!Array.isArray(results)) return step;
  return {
    ...step,
    observation: {
      ...step.observation,
      results: results.map((result) => {
        if (!isObject(result) || !Array.isArray(result.subagent_trajectory_ref)) return result;
        return {
          ...result,
          subagent_trajectory_ref: result.subagent_trajectory_ref.map((ref) => {
            const trajectory = isObject(ref) ? nonEmpty(ref.trajectory_id) : undefined;
            const session = trajectory === undefined ? undefined : named.get(trajectory);
            return session === undefined ? ref : { ...(ref as Json), session_id: session };
          }),
        };
      }),
    },
  };
}

/** Thrown for a document this normalizer refuses for a reason the adapter would not give: a
 * `schema_version` it does not read (the adapter's message would not say which), or more
 * embedded subagents than it splits. */
class AtifInputError extends Error {
  readonly code = "invalid_input";
  constructor(message: string) {
    super(message);
    this.name = "AtifInputError";
  }
}

const atifLetta = lettaAdapter({
  source: ATIF,
  chunkable: false,
  // 2: agent steps' metrics kept as LLM calls.
  revision: 2,
  detect: { document: (head) => head.get("schema_version")?.text?.startsWith("ATIF-v") === true },
  prepare: asAdapterVersion,
  finish: (records, transcript) => withAtifDetails(transcript, records),
  calls: (transcript) => atifCalls(transcript),
});

export const ATIF_FORMAT: FormatAdapter = {
  ...atifLetta,
  split: splitAtif,
  normalize(transcript, chunk, hints) {
    const unsupported = unsupportedAtifVersion(transcript);
    if (unsupported) throw new AtifInputError(unsupported);
    return atifLetta.normalize(transcript, chunk, hints);
  },
};
