import type { RenderedTraces, RenderFormat, Trace } from "@seshi/model";
import { subagentSessionIds, toAtif } from "./atif";
import { toLetta } from "./letta";
import { toOtlp } from "./otlp";

export { type AtifSubagents, subagentRefs, subagentSessionIds, toAtif } from "./atif";
export { lettaRecord, lettaRecords, toLetta } from "./letta";
export { fromOtlp, isOtlpTrace, otlpMeta, otlpResource, toOtlp } from "./otlp";

export function renderTrace<F extends RenderFormat>(trace: Trace, format: F): RenderedTraces[F] {
  const rendered: { [K in RenderFormat]: () => RenderedTraces[K] } = {
    seshi: () => trace,
    letta: () => toLetta(trace),
    otlp: () => toOtlp(trace),
    atif: () => toAtif(trace),
  };
  return rendered[format]();
}

/** The most subagent sessions one rendering embeds, nested ones included. */
export const MAX_EMBEDDED_SUBAGENTS = 256;

/** Reads a session's current trace by its session id, in the format and folder of the session
 * being rendered; null for one that is not there or the reader may not read. */
export type SubagentLoader = (sessionId: string) => Promise<Trace | null>;

/** The subagent sessions `trace`'s ATIF rendering embeds: those its tool results name, and
 * theirs in turn, each read with `load` and kept only when it says it is the naming session's
 * subagent (its `parent_session_id`). At most `MAX_EMBEDDED_SUBAGENTS`. */
export async function subagentTraces(
  trace: Trace,
  load: SubagentLoader,
): Promise<Map<string, Trace>> {
  const found = new Map<string, Trace>();
  const seen = new Set<string>(trace.session_id === null ? [] : [trace.session_id]);
  let level: Trace[] = [trace];
  while (level.length > 0 && found.size < MAX_EMBEDDED_SUBAGENTS) {
    const next: Trace[] = [];
    for (const parent of level) {
      const ids = subagentSessionIds(parent).filter((id) => !seen.has(id));
      for (const id of ids) seen.add(id);
      const room = MAX_EMBEDDED_SUBAGENTS - found.size;
      const loaded = await Promise.all(ids.slice(0, Math.max(0, room)).map((id) => load(id)));
      ids.forEach((id, i) => {
        const sub = loaded[i];
        if (!sub || parent.session_id === null) return;
        if (sub.metadata.parent_session_id !== parent.session_id) return;
        found.set(id, sub);
        next.push(sub);
      });
    }
    level = next;
  }
  return found;
}

/** `renderTrace`, with the ATIF rendering's subagent sessions read with `load` and embedded. */
export async function renderTraceWithSubagents<F extends RenderFormat>(
  trace: Trace,
  format: F,
  load: SubagentLoader,
): Promise<RenderedTraces[F]> {
  if (format !== "atif") return renderTrace(trace, format);
  return toAtif(trace, await subagentTraces(trace, load)) as RenderedTraces[F];
}
