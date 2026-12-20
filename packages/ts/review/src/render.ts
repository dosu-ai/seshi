import type { NormalizedRecord } from "@seshi/model";

export interface Entry {
  record: number;
  role: string;
  field: string;
  text: string;
  tool?: string;
  part?: string;
}

const ENTRY_OVERHEAD = 120;

export function entriesOf(records: readonly NormalizedRecord[]): Entry[] {
  const toolNames = new Map<string, string>();
  const out: Entry[] = [];
  records.forEach((record, index) => {
    const r = record as unknown as Record<string, unknown>;
    const role = String(r.role);
    if (role === "meta") return;
    const calls = Array.isArray(r.tool_calls) ? (r.tool_calls as Record<string, unknown>[]) : [];
    for (const call of calls) {
      if (typeof call.id === "string" && typeof call.name === "string") {
        toolNames.set(call.id, call.name);
      }
    }
    if (typeof r.content === "string" && r.content !== "") {
      const tool =
        role === "tool" && typeof r.tool_call_id === "string"
          ? toolNames.get(r.tool_call_id)
          : undefined;
      out.push({
        record: index,
        role,
        field: "content",
        text: r.content,
        ...(tool ? { tool } : {}),
      });
    }
    calls.forEach((call, i) => {
      if (typeof call.args === "string" && call.args !== "") {
        out.push({
          record: index,
          role,
          field: `tool_calls[${i}].args`,
          text: call.args,
          ...(typeof call.name === "string" ? { tool: call.name } : {}),
        });
      }
    });
  });
  return out;
}

function size(entry: Entry): number {
  return entry.text.length + ENTRY_OVERHEAD;
}

/** Text two windows of a field share, so a secret across a window edge is whole in one of them. */
const WINDOW_OVERLAP = 200;

function windows(entry: Entry, budget: number, minOverlap = 0): Entry[] {
  const width = Math.max(1, budget - ENTRY_OVERHEAD);
  if (entry.text.length <= width) return [entry];
  const overlap = Math.max(
    Math.min(WINDOW_OVERLAP, Math.floor(width / 10)),
    Math.min(minOverlap, width - 1),
  );
  const step = width - overlap;
  const pieces: string[] = [];
  for (let at = 0; at < entry.text.length; at += step) {
    pieces.push(entry.text.slice(at, at + width));
    if (at + width >= entry.text.length) break;
  }
  return pieces.map((text, i) => ({ ...entry, text, part: `${i + 1}/${pieces.length}` }));
}

/** A part split in two, for a call it would make too long: its entries in halves, or one entry's
 * text in two overlapping windows. Undefined when the part is one entry too small to split. */
export function splitPart(part: readonly Entry[], minChars = 1_000): Entry[][] | undefined {
  if (part.length > 1) {
    const half = Math.ceil(part.length / 2);
    return [part.slice(0, half), part.slice(half)];
  }
  const [entry] = part;
  if (!entry || entry.text.length < minChars) return undefined;
  // Each half reaches past the middle by the full overlap, however short the field.
  const halves = windows(
    entry,
    Math.ceil(entry.text.length / 2) + WINDOW_OVERLAP + ENTRY_OVERHEAD,
    WINDOW_OVERLAP,
  );
  if (halves.length < 2) return undefined;
  // Each half goes to its own call; a window already numbered keeps its number, so the label
  // stays the plain "part" number the prompt describes.
  return halves.map((h) => [entry.part ? { ...h, part: entry.part } : h]);
}

/** A part packed again into parts of at most `budget`, in order, a field longer than that cut
 * into overlapping windows (a window already numbered keeps its number); the part itself when it
 * fits. */
export function repacked(part: Entry[], budget: number): Entry[][] {
  if (part.reduce((n, e) => n + size(e), 0) <= budget) return [part];
  const out: Entry[][] = [];
  let current: Entry[] = [];
  let used = 0;
  for (const entry of part) {
    for (const w of windows(entry, budget)) {
      const piece = entry.part ? { ...w, part: entry.part } : w;
      if (used + size(piece) > budget && current.length > 0) {
        out.push(current);
        current = [];
        used = 0;
      }
      current.push(piece);
      used += size(piece);
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

export function partsOf(records: readonly NormalizedRecord[], budget: number): Entry[][] {
  const entries = entriesOf(records);
  const turns: Entry[][] = [];
  let lastRecord = -1;
  for (const entry of entries) {
    const startsTurn =
      entry.record !== lastRecord && (records[entry.record] as { role: string }).role === "user";
    if (turns.length === 0 || startsTurn) turns.push([]);
    (turns.at(-1) as Entry[]).push(...windows(entry, budget));
    lastRecord = entry.record;
  }
  const parts: Entry[][] = [];
  let current: Entry[] = [];
  let used = 0;
  const flush = () => {
    if (current.length > 0) parts.push(current);
    current = [];
    used = 0;
  };
  for (const turn of turns) {
    const turnSize = turn.reduce((n, e) => n + size(e), 0);
    if (turnSize <= budget) {
      if (used + turnSize > budget) flush();
      current.push(...turn);
      used += turnSize;
      continue;
    }
    flush();
    for (const entry of turn) {
      if (used + size(entry) > budget) flush();
      current.push(entry);
      used += size(entry);
    }
    flush();
  }
  flush();
  return parts;
}

export function fieldText(record: NormalizedRecord, field: string): string | undefined {
  const r = record as unknown as Record<string, unknown>;
  if (field === "content") return typeof r.content === "string" ? r.content : undefined;
  const m = /^tool_calls\[(\d+)\]\.args$/.exec(field);
  if (!m || !Array.isArray(r.tool_calls)) return undefined;
  const call = (r.tool_calls as Record<string, unknown>[])[Number(m[1])];
  return typeof call?.args === "string" ? call.args : undefined;
}
