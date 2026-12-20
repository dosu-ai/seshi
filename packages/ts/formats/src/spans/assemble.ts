import type { AssembledSpans, LlmCall, NormalizedRecord, SpanPart, TokenUsage } from "@seshi/model";
import { compareNanos } from "./attributes";

function kindRank(kind: number | undefined): number {
  return kind === 2 ? 0 : kind === 1 || kind === undefined || kind === 0 ? 1 : 2;
}

const nanosOf = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "0" : (BigInt(ms) * 1_000_000n).toString();
};
const startOf = (part: SpanPart) => part.start_unix_nano ?? nanosOf(part.started_at);
const endOf = (part: SpanPart) =>
  part.end_unix_nano ?? (part.ended_at ? nanosOf(part.ended_at) : startOf(part));

function byStart(a: SpanPart, b: SpanPart): number {
  return (
    compareNanos(startOf(a), startOf(b)) ||
    compareNanos(endOf(b), endOf(a)) ||
    (a.trace_id < b.trace_id ? -1 : a.trace_id > b.trace_id ? 1 : 0) ||
    (a.span_id < b.span_id ? -1 : a.span_id > b.span_id ? 1 : 0)
  );
}

function keyOf(record: NormalizedRecord): string {
  const r = record as unknown as Record<string, unknown>;
  return JSON.stringify([r.role, r.content ?? null, r.tool_calls ?? null, r.tool_call_id ?? null]);
}

const compared = (record: NormalizedRecord) =>
  record.role !== "reasoning" && record.role !== "meta";

export function newInput(
  history: readonly NormalizedRecord[],
  input: readonly NormalizedRecord[],
): NormalizedRecord[] {
  const past: History = { keys: [], events: [], records: [], skipped: [], pending: [] };
  remember(past, history);
  return matchInput(past, input).fresh;
}

/** What a thread's spans have said so far, in order: each compared record's key, and the record
 * itself as it will be published; `skipped[i]` holds the records left out of the comparison
 * (reasoning) said just before `records[i]`, and `pending` those said since the last one. */
interface History {
  keys: string[];
  /** For each compared record, the kind of event whose input it came from, if any. */
  events: (string | undefined)[];
  records: NormalizedRecord[];
  skipped: NormalizedRecord[][];
  pending: NormalizedRecord[];
}

/** The index of the first record of `said` not in `used` with `record`'s text, or -1; a match
 * is added to `used`, so each held record stands for one resent record. In any order: what was
 * held in one order may be resent in another. */
function findText(
  said: readonly NormalizedRecord[],
  used: Set<number>,
  record: NormalizedRecord,
): number {
  for (let i = 0; i < said.length; i++) {
    if (!used.has(i) && sameText(said[i] as NormalizedRecord, record)) {
      used.add(i);
      return i;
    }
  }
  return -1;
}

const sameText = (a: NormalizedRecord, b: NormalizedRecord) =>
  a.role === b.role &&
  (a as { content?: unknown }).content === (b as { content?: unknown }).content;

/** An input matched against the history: the records past the longest tail of the history the
 * input starts with (`fresh`), and, for each record of the input, the published record it is
 * (the history's for the part matched, reasoning included where the history holds the same
 * text at that place, and the input's own for the fresh part; undefined for a record of the
 * matched part the history does not hold). */
function matchInput(
  history: History,
  input: readonly NormalizedRecord[],
): { fresh: NormalizedRecord[]; seen: (NormalizedRecord | undefined)[] } {
  const h = history.keys;
  const positions: number[] = [];
  input.forEach((record, i) => {
    if (compared(record)) positions.push(i);
  });
  const keys = positions.map((i) => keyOf(input[i] as NormalizedRecord));
  for (let j = Math.min(keys.length, h.length); j > 0; j--) {
    let match = true;
    for (let k = 0; k < j; k++) {
      if (keys[k] !== h[h.length - j + k]) {
        match = false;
        break;
      }
    }
    if (match) {
      const from = (positions[j - 1] as number) + 1;
      const seen: (NormalizedRecord | undefined)[] = new Array(from).fill(undefined);
      for (let k = 0; k < j; k++) {
        const at = h.length - j + k;
        const position = positions[k] as number;
        seen[position] = history.records[at];
        // Records the comparison skipped, between the previous compared record and this one,
        // are the ones the history holds at the same place, matched in order by their text.
        const said = history.skipped[at] ?? [];
        const used = new Set<number>();
        for (let i = k === 0 ? 0 : (positions[k - 1] as number) + 1; i < position; i++) {
          const found = findText(said, used, input[i] as NormalizedRecord);
          if (found >= 0) seen[i] = said[found];
        }
      }
      // Skipped records right after the match are the ones the history holds since its last
      // compared record (reasoning a reply ended with): the same records, not new ones.
      let after = from;
      const used = new Set<number>();
      const fresh: NormalizedRecord[] = [];
      for (; after < input.length && !compared(input[after] as NormalizedRecord); after++) {
        const record = input[after] as NormalizedRecord;
        const found = findText(history.pending, used, record);
        if (found < 0) {
          // Not held: new, published as said.
          seen[after] = record;
          fresh.push(record);
          continue;
        }
        seen[after] = history.pending[found];
      }
      const rest = input.slice(after);
      fresh.push(...rest);
      return { fresh, seen: [...seen, ...rest] };
    }
  }
  return { fresh: [...input], seen: [...input] };
}

function remember(history: History, records: readonly NormalizedRecord[], event?: string): void {
  for (const record of records) {
    if (record.role === "meta") continue;
    if (!compared(record)) {
      history.pending.push(record);
      continue;
    }
    history.keys.push(keyOf(record));
    history.events.push(event);
    history.records.push(record);
    history.skipped.push(history.pending);
    history.pending = [];
  }
}

/** Record indexes, in the order given, as half-open `[start, end)` runs of consecutive ones. */
function runsOf(indexes: readonly number[]): [number, number][] {
  const runs: [number, number][] = [];
  for (const i of indexes) {
    const last = runs[runs.length - 1];
    if (last && last[1] === i) last[1] = i + 1;
    else runs.push([i, i + 1]);
  }
  return runs;
}

/** How much of a response a part's output holds: the fuller of two reports wins. */
const fullness = (records: readonly NormalizedRecord[] | undefined) =>
  records
    ? JSON.stringify(records, (key, value) => (key === "timestamp" ? undefined : value)).length
    : -1;

/** Two reports of one response (an SDK's client span and the API's server span; Claude Code's
 * request span, its `api_request` event and its `assistant_response` event): `keep`, with what
 * only `other` says filled in. */
function mergeResponse(keep: SpanPart, other: SpanPart): SpanPart {
  const out: SpanPart = { ...keep, content: keep.content || other.content };
  if (!out.input && other.input) out.input = other.input;
  if (fullness(other.output) > fullness(out.output)) out.output = other.output;
  if (other.llm_call) {
    out.llm_call = out.llm_call
      ? {
          ...other.llm_call,
          ...out.llm_call,
          ...(other.llm_call.parameters || out.llm_call.parameters
            ? { parameters: { ...other.llm_call.parameters, ...out.llm_call.parameters } }
            : {}),
        }
      : other.llm_call;
  }
  if (!out.meta && other.meta) out.meta = other.meta;
  if (!out.thread && other.thread) out.thread = other.thread;
  return out;
}

/** Two reports of one tool call (a tool span and its execution span; Claude Code's tool span
 * and its `tool_result` event): `keep` (its identity and timing), with the tool's name from
 * whichever has one and what only `other` says filled in. */
function mergeTool(keep: SpanPart, other: SpanPart): SpanPart {
  const tool = { ...(other.tool ?? { name: "" }), ...(keep.tool ?? { name: "" }) };
  if (tool.name === "") tool.name = other.tool?.name ?? "";
  // The fuller of two reports of the arguments or the result (a serialized input over the
  // command alone).
  for (const key of ["args", "result"] as const) {
    const theirs = other.tool?.[key];
    if (theirs !== undefined && theirs.length > (tool[key]?.length ?? -1)) tool[key] = theirs;
  }
  if (other.tool?.ok === false || keep.tool?.ok === false) tool.ok = false;
  const out: SpanPart = { ...keep, tool, content: keep.content || other.content };
  if (other.status === "error") out.status = "error";
  if (!out.thread && other.thread) out.thread = other.thread;
  return out;
}

/** Gives each reply and tool call that names a `reply_scope` its request's response id. An
 * event is logged when the thing ends, so they are taken in order of their ends: on a tie, use
 * producer order if available, otherwise a turn's start, request, then what answers it. */
function pairReplies(parts: SpanPart[]): SpanPart[] {
  if (!parts.some((part) => part.reply_scope !== undefined)) return parts;
  const RANK = { other: 0, request: 1, reply: 2, tool: 2 } as const;
  const kindOf = (part: SpanPart): keyof typeof RANK => {
    if (part.llm_call !== undefined) return part.output ? "other" : "request";
    if (part.output !== undefined) return "reply";
    return part.tool !== undefined ? "tool" : "other";
  };
  const scoped = parts.flatMap((part) => {
    if (part.reply_scope === undefined) return [];
    const end = endOf(part);
    const scope = part.reply_scope;
    // Use one ordering per tied group even when only some events have a sequence.
    return [{ part, scope, end, key: JSON.stringify([scope, end]), kind: kindOf(part) }];
  });
  const incomplete = new Set(
    scoped.filter((s) => s.part.reply_sequence === undefined).map((s) => s.key),
  );
  scoped.sort((a, b) => {
    const time = compareNanos(a.end, b.end);
    if (time) return time;
    if (a.scope !== b.scope) return a.scope < b.scope ? -1 : 1;
    if (!incomplete.has(a.key)) {
      const order = (a.part.reply_sequence ?? 0) - (b.part.reply_sequence ?? 0);
      if (order) return order;
    }
    return RANK[a.kind] - RANK[b.kind];
  });
  /** The last request of each scope, and whether a reply answered it. */
  const last = new Map<string, { request: SpanPart; answered: boolean }>();
  const paired = new Map<SpanPart, string>();
  const pair = (request: SpanPart, part: SpanPart) => {
    const id = request.response_id ?? `${request.trace_id}-${request.span_id}`;
    paired.set(request, id);
    paired.set(part, id);
  };
  for (const { part, scope, kind } of scoped) {
    const before = last.get(scope);
    if (kind === "request") last.set(scope, { request: part, answered: false });
    else if (kind === "reply") {
      if (!before || before.answered) continue;
      before.answered = true;
      pair(before.request, part);
    } else if (kind === "tool") {
      // Made by that request, answered or not.
      if (before) pair(before.request, part);
    } else last.delete(scope);
  }
  return parts.map((part) => {
    const id = paired.get(part);
    return id === undefined ? part : { ...part, response_id: id };
  });
}

function distinct(parts: readonly SpanPart[]): SpanPart[] {
  const bySpan = new Map<string, SpanPart>();
  for (const part of parts) bySpan.set(`${part.trace_id}-${part.span_id}`, part);
  const ordered = pairReplies([...bySpan.values()]).sort(byStart);
  const byResponse = new Map<string, SpanPart>();
  const dropped = new Set<SpanPart>();
  const merged = new Map<SpanPart, SpanPart>();
  const current = (part: SpanPart) => merged.get(part) ?? part;
  for (const part of ordered) {
    if (!part.response_id || !(part.input || part.output || part.llm_call)) continue;
    const seen = byResponse.get(part.response_id);
    if (!seen) {
      byResponse.set(part.response_id, part);
      continue;
    }
    const [keep, other] = kindRank(part.kind) < kindRank(seen.kind) ? [part, seen] : [seen, part];
    dropped.add(other);
    merged.set(keep, mergeResponse(current(keep), current(other)));
    byResponse.set(part.response_id, keep);
  }
  // Parts that only report a tool call, by its id, while they overlap in time: one tool
  // record, with all they say. (A producer that reuses call ids across turns keeps them apart.)
  const keyOf = (part: SpanPart) => `${part.trace_id}-${part.span_id}`;
  const parents = new Set<string>();
  for (const part of ordered)
    if (part.parent_span_id) parents.add(`${part.trace_id}-${part.parent_span_id}`);
  const byCall = new Map<string, SpanPart>();
  for (const part of ordered) {
    if (dropped.has(part)) continue;
    const id = part.tool?.call_id;
    if (!id || part.input || part.output || part.llm_call) continue;
    const seen = byCall.get(id);
    if (!seen || compareNanos(startOf(part), endOf(current(seen))) > 0) {
      byCall.set(id, part);
      continue;
    }
    // Keep the part other spans hang under, else the first seen.
    const [keep, other] =
      parents.has(keyOf(part)) && !parents.has(keyOf(seen)) ? [part, seen] : [seen, part];
    dropped.add(other);
    merged.set(keep, mergeTool(current(keep), current(other)));
    byCall.set(id, keep);
  }
  // Still in order: a merged part keeps its own start.
  return ordered.filter((part) => !dropped.has(part)).map(current);
}

interface Segment {
  at: string;
  phase: number;
  seq: number;
  records: NormalizedRecord[];
}

function addUsage(into: TokenUsage, from: TokenUsage | undefined): TokenUsage {
  const out: TokenUsage = { ...into };
  for (const [key, value] of Object.entries(from ?? {}) as [keyof TokenUsage, number][]) {
    out[key] = (out[key] ?? 0) + value;
  }
  return out;
}

export function assembleSpanParts(
  input: readonly SpanPart[],
  session: { source: string },
): AssembledSpans {
  const parts = distinct(input);
  const byId = new Map(parts.map((p) => [`${p.trace_id}-${p.span_id}`, p]));
  const parentOf = (part: SpanPart) =>
    part.parent_span_id ? byId.get(`${part.trace_id}-${part.parent_span_id}`) : undefined;
  const ancestors = (part: SpanPart): SpanPart[] => {
    const out: SpanPart[] = [];
    const seen = new Set<SpanPart>([part]);
    for (let p = parentOf(part); p && !seen.has(p); p = parentOf(p)) {
      seen.add(p);
      out.push(p);
    }
    return out;
  };

  // Tool calls a message already names (by when it is placed), and those whose result one
  // holds.
  const called = new Map<string, string>();
  const covered = new Set<string>();
  for (const part of parts) {
    const placed = [
      ...(part.input ?? []).map((record) => [record, startOf(part)] as const),
      ...(part.output ?? []).map((record) => [record, endOf(part)] as const),
    ];
    for (const [record, at] of placed) {
      if (record.role === "assistant" && "tool_calls" in record) {
        for (const call of record.tool_calls ?? [])
          if (!called.has(call.id)) called.set(call.id, at);
      }
      if (record.role === "tool") covered.add(record.tool_call_id);
    }
  }

  const calls = new Map<SpanPart, LlmCall>();
  for (const part of parts) {
    if (!part.llm_call) continue;
    const nested = ancestors(part).some((above) => above.llm_call?.usage !== undefined);
    if (!nested) calls.set(part, part.llm_call);
  }

  const histories = new Map<string, History>();
  const systems = new Map<string, NormalizedRecord & { role: "system" }>();
  // Each span's input as the published records it is, in the order the model was sent them.
  const inputs = new Map<SpanPart, NormalizedRecord[]>();
  const segments: Segment[] = [];
  let seq = 0;
  const outputs = new Map<SpanPart, NormalizedRecord[]>();
  const toolInfo = new Map<string, { duration_ms?: number; ok?: boolean }>();
  /** A tool call's record, and the response id of the request that made it (`reply_scope`). */
  const madeBy = new Map<NormalizedRecord, string>();

  for (const part of parts) {
    const thread = part.thread ?? "";
    const history = histories.get(thread) ?? {
      keys: [],
      events: [],
      records: [],
      skipped: [],
      pending: [],
    };
    histories.set(thread, history);
    if (part.input) {
      const kept: NormalizedRecord[] = [];
      const messages: NormalizedRecord[] = [];
      const sent: (NormalizedRecord | undefined)[] = [];
      for (const record of part.input) {
        if (record.role === "system" && messages.length === 0) {
          const before = systems.get(thread);
          if (before?.content !== record.content) {
            systems.set(thread, record);
            kept.push(record);
            sent.push(record);
          } else {
            sent.push(before);
          }
        } else {
          messages.push(record);
        }
      }
      // Right after a message from the same kind of event, an event's message is new whatever
      // its words: the tool calls between them never enter the history to tell them apart.
      const event = part.input_event;
      const { fresh, seen } =
        event !== undefined && history.events.at(-1) === event
          ? { fresh: [...messages], seen: [...messages] }
          : matchInput(history, messages);
      remember(history, fresh, event);
      kept.push(...fresh);
      sent.push(...seen);
      inputs.set(
        part,
        sent.filter((r) => r !== undefined),
      );
      if (kept.length > 0)
        segments.push({ at: startOf(part), phase: 0, seq: seq++, records: kept });
    }
    if (part.output) {
      const records = part.output.map((r) => ({ ...r }));
      remember(history, records);
      outputs.set(part, records);
      segments.push({ at: endOf(part), phase: 1, seq: seq++, records });
    }
    const tool = part.tool;
    if (tool) {
      const duration =
        part.ended_at !== undefined
          ? Math.max(0, Date.parse(part.ended_at) - Date.parse(part.started_at))
          : undefined;
      const failed = tool.ok === false || part.status === "error";
      if (tool.call_id && covered.has(tool.call_id)) {
        toolInfo.set(tool.call_id, {
          ...(duration !== undefined ? { duration_ms: duration } : {}),
          ...(failed ? { ok: false } : {}),
        });
      } else if (part.content && (tool.args !== undefined || tool.result !== undefined)) {
        const id = tool.call_id ?? `span:${part.span_id}`;
        covered.add(id);
        // A response that named the call (Claude Code's response bodies, with no request that
        // sends the result back) says the call already; the result is placed after it, even
        // when the tool span ends first.
        const declared = called.get(id);
        let at = endOf(part);
        if (declared === undefined) {
          const call: NormalizedRecord = {
            role: "assistant",
            content: null,
            tool_calls: [{ id, name: tool.name, args: tool.args ?? "{}" }],
            timestamp: part.started_at,
          };
          if (part.reply_scope !== undefined && part.response_id !== undefined)
            madeBy.set(call, part.response_id);
          segments.push({ at: startOf(part), phase: 0, seq: seq++, records: [call] });
        } else {
          const after = (BigInt(declared) + 1n).toString();
          if (compareNanos(at, after) < 0) at = after;
        }
        segments.push({
          at,
          phase: 1,
          seq: seq++,
          records: [
            {
              role: "tool",
              tool_call_id: id,
              content: tool.result ?? "",
              ...(failed ? { ok: false } : {}),
              ...(duration !== undefined ? { duration_ms: duration } : {}),
              timestamp: part.ended_at ?? part.started_at,
            } as NormalizedRecord,
          ],
        });
      }
    }
  }

  const used = new Map<string, LlmCall>();
  const callIds = new Set<string>();
  const unique = (call: LlmCall, part: SpanPart): LlmCall => {
    let id = call.id;
    if (callIds.has(id)) id = `${part.trace_id}-${call.id}`;
    for (let n = 2; callIds.has(id); n++) id = `${part.trace_id}-${call.id}-${n}`;
    callIds.add(id);
    return id === call.id ? call : { ...call, id };
  };
  const label = (records: NormalizedRecord[], call: LlmCall) => {
    for (const record of records) {
      if (record.role === "assistant" || record.role === "reasoning") {
        (record as { llm_call?: string }).llm_call = call.id;
        used.set(call.id, call);
      }
    }
  };
  segments.sort((a, b) => compareNanos(a.at, b.at) || a.phase - b.phase || a.seq - b.seq);
  const records = segments.flatMap((s) => s.records);
  // A record's index in the published records, the meta record being 0.
  const indexOf = new Map<NormalizedRecord, number>();
  records.forEach((record, i) => {
    if (!indexOf.has(record)) indexOf.set(record, i + 1);
  });
  const withInput = (call: LlmCall, part: SpanPart): LlmCall => {
    const sent = inputs.get(part);
    if (!sent) return call;
    const indexes = sent.map((r) => indexOf.get(r)).filter((i) => i !== undefined);
    return indexes.length > 0 ? { ...call, input: runsOf(indexes) } : call;
  };
  const fixed = new Map<SpanPart, LlmCall>();
  for (const [part, call] of calls) fixed.set(part, withInput(unique(call, part), part));
  for (const [part, records] of outputs) {
    const own = fixed.get(part);
    if (own) {
      label(records, own);
      continue;
    }
    const under = parts.filter((p) => fixed.has(p) && !outputs.has(p) && ownerOf(p) === part);
    if (under.length === 0) continue;
    const turnCalls = under.map((p) => fixed.get(p) as LlmCall);
    const assistant = records.filter((r) => r.role === "assistant");
    if (assistant.length === 0) continue;
    const shares = turnCalls.slice(0, assistant.length);
    const extra = turnCalls.slice(assistant.length);
    if (extra.length > 0) {
      const last = shares[shares.length - 1] as LlmCall;
      // Several calls stand as one here, so no one call's input is theirs.
      const { input: _input, ...single } = last;
      let merged: LlmCall = single;
      for (const call of extra) {
        merged = {
          ...merged,
          ...(call.usage || merged.usage
            ? { usage: addUsage(merged.usage ?? {}, call.usage) }
            : {}),
          ...(call.ended_at && (!merged.ended_at || call.ended_at > merged.ended_at)
            ? { ended_at: call.ended_at }
            : {}),
          // The turn's content is cut if any of its calls' was.
          ...(call.truncated ? { truncated: true as const } : {}),
        };
      }
      shares[shares.length - 1] = merged;
    }
    let at = 0;
    for (const record of records) {
      if (record.role !== "assistant" && record.role !== "reasoning") continue;
      const call = shares[Math.min(at, shares.length - 1)] as LlmCall;
      (record as { llm_call?: string }).llm_call = call.id;
      used.set(call.id, call);
      if (record.role === "assistant") at++;
    }
  }

  // A request answered by a tool call alone still has a record to stand for it.
  if (madeBy.size > 0) {
    const byResponse = new Map<string, LlmCall>();
    for (const [part, call] of fixed) if (part.response_id) byResponse.set(part.response_id, call);
    for (const [record, response] of madeBy) {
      const call = byResponse.get(response);
      if (call) label([record], call);
    }
  }

  function ownerOf(child: SpanPart): SpanPart | undefined {
    return ancestors(child).find((p) => outputs.has(p));
  }

  for (const record of records) {
    if (record.role !== "tool") continue;
    const info = toolInfo.get(record.tool_call_id);
    if (!info) continue;
    const r = record as NormalizedRecord & { duration_ms?: number; ok?: boolean };
    if (info.duration_ms !== undefined && r.duration_ms === undefined)
      r.duration_ms = info.duration_ms;
    if (info.ok === false && r.ok === undefined) r.ok = false;
    toolInfo.delete(record.tool_call_id);
  }

  const meta: NormalizedRecord & { model?: string; cwd?: string; agent_version?: string } = {
    role: "meta",
    source: session.source,
  };
  const model = parts.find((p) => p.meta?.model)?.meta?.model;
  if (model) meta.model = model;
  const cwd = parts.find((p) => p.meta?.cwd)?.meta?.cwd;
  if (cwd) meta.cwd = cwd;
  const version = parts.find((p) => p.meta?.agent_version)?.meta?.agent_version;
  if (version) meta.agent_version = version;
  const llm_calls: LlmCall[] = [];
  const listed = new Set<string>();
  for (const record of records) {
    const ref = (record as { llm_call?: string }).llm_call;
    if (ref === undefined || listed.has(ref)) continue;
    listed.add(ref);
    llm_calls.push(used.get(ref) as LlmCall);
  }
  return { records: [meta, ...records], llm_calls };
}
