// Plain-English view of Index.tla for the pstack /statechart skill.
const seq = (s) => (Array.isArray(s) ? s : Object.keys(s ?? {}).sort((a, b) => a - b).map((k) => s[k]));
const set = (s) => (Array.isArray(s) ? s : Object.values(s ?? {}));
const traces = (s) => (seq(s).length ? seq(s).join("+") : "none");
const vis = (v) => (v === "owner" ? "owner-only" : "org-visible");
const op = (o) =>
  o.kind === "vis" ? `make it ${vis(o.vis)}`
  : o.kind === "publish" ? `upload continuation ${o.hash}`
  : o.kind === "replace" ? `replace it with ${o.hash}`
  : "delete it";
const gone = (m) => m.status === "redacted" || seq(m.traces).length === 0;
const session = (m) => (gone(m) ? "deleted" : `${traces(m.traces)}, ${vis(m.vis)}`);
const indexed = (i) => (i.removed ? "removed" : `${traces(i.traces)}, ${vis(i.vis)}`);
const unread = (v) => set(v.entries).filter((e) => !set(v.seen).includes(e.id)).length;

export const title = "Search index vs. one session's metadata";

export const state = (v) =>
  `Session ${session(v.meta)} / index ${indexed(v.index)} / ${unread(v)} unread notice(s)`;

const matches = (v) =>
  gone(v.meta)
    ? v.index.removed
    : !v.index.removed && traces(v.index.traces) === traces(v.meta.traces) && v.index.vis === v.meta.vis;
export const group = (v) => (matches(v) ? "index current" : "index behind");
export const colors = { "index current": "teal", "index behind": "orange" };

// The writer whose own variables changed: a step can leave its pc alone (a read that
// appends the change entry, say), so compare all of them.
const WRITER = ["wpc", "wentry", "wread", "wsaw", "wnext", "wwrote", "wop", "wbefore"];
const changed = (from, to) =>
  Object.keys(to.wpc).find((k) =>
    WRITER.some((f) => to[f] && JSON.stringify(to[f][k]) !== JSON.stringify(from[f]?.[k])));
const who = (from, to) => {
  const w = changed(from, to);
  return w ? { w, o: op(to.wop[w]) } : null;
};

export const step = (action, from, to) => {
  const x = who(from, to);
  const name = x ? `${x.w} (${x.o})` : "a writer";
  switch (action) {
    case "Start": return `${name} starts`;
    case "WriteObject": return `${name} writes its trace object`;
    case "ExpectedEntry":
    case "Read":
      return unread(to) > unread(from) ? `${name} writes its change notice` : `${name} reads the pointer`;
    case "Cas":
      return to.meta.ver !== from.meta.ver ? `${name} moves the pointer` : `${name} gets a 412 and reads again`;
    case "Cleanup": return `${name} deletes the traces it dropped`;
    case "Crash": return `${name} dies before the pointer`;
    case "AgeSome": return "a notice passes the 5-minute lag";
    case "List": return "the indexer lists the unread notices";
    case "ReadMeta": return "the indexer reads the metadata";
    case "ReadTraces": return to.ipc === "listed" ? "a trace is missing: the indexer reads the metadata again" : "the indexer reads the traces it names";
    case "Commit": return "the indexer commits and marks notices read";
    case "Finished": return null;
    default: return action;
  }
};
