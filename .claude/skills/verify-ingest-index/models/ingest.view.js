// Plain-English view of Ingest.tla for the pstack /statechart skill.
const seq = (s) => (Array.isArray(s) ? s : Object.keys(s ?? {}).sort((a, b) => a - b).map((k) => s[k]));
const set = (s) => (Array.isArray(s) ? s : Object.values(s ?? {}));
const op = (o) => (o.kind === "publish" ? `upload ${o.hash}` : `replace with ${o.hash}`);
const missing = (v) => seq(v.meta.traces).filter((h) => !set(v.objects).includes(h));

export const title = "Trace objects vs. the pointer that names them";

export const state = (v) => {
  const named = seq(v.meta.traces).join("+");
  const lost = missing(v);
  const sweep = v.spc === "delete" ? `, sweep about to delete ${v.scur}` : "";
  return `Pointer names ${named}; objects ${set(v.objects).sort().join(",") || "none"}${
    lost.length ? ` (${lost.join(",")} MISSING)` : ""
  }; ${v.clock * 30} min${sweep}`;
};

export const group = (v) => (missing(v).length ? "named trace missing" : "consistent");
export const colors = { consistent: "teal", "named trace missing": "orange" };

// The writer whose own variables changed: a step can leave its pc alone (a read that
// appends the change entry, say), so compare all of them.
const WRITER = ["wpc", "wentry", "wread", "wnext", "wwrote", "wseen", "wmine", "wkept", "wold", "wop", "wbefore"];
const changed = (from, to) =>
  Object.keys(to.wpc).find((k) =>
    WRITER.some((f) => to[f] && JSON.stringify(to[f][k]) !== JSON.stringify(from[f]?.[k])));
const changedKey = (from, to) => changed(from, to);
const who = (from, to) => {
  const w = changed(from, to);
  return w ? `${w} (${op(to.wop[w])})` : "a writer";
};

export const step = (action, from, to) => {
  const w = who(from, to);
  switch (action) {
    case "Start": return `${w} starts`;
    case "Get": return `${w} reads its object`;
    case "Put":
      if (to.wpc[changedKey(from, to)] === "get") return `${w}'s write gets a 412`;
      return from.wseen?.[changedKey(from, to)] == null
        ? `${w} writes its object`
        : `${w} writes it again (a new ETag)`;
    case "Verify":
      return to.wpc[changedKey(from, to)] === "failed"
        ? `${w}'s verification fails (gone, or another writer's content)`
        : `${w} verifies its object`;
    case "StatOld": return `${w} reads the ETags of the traces it will replace`;
    case "WriteEntry": return `${w} writes its change entry`;
    case "Read": return `${w} reads the pointer`;
    case "Cas": return to.meta.ver !== from.meta.ver ? `${w} moves the pointer` : `${w} gets a 412`;
    case "DeleteReplaced":
      return set(to.objects).length < set(from.objects).length
        ? `${w} deletes the traces it replaced (If-Match holds)`
        : `${w}'s deletes get a 412 (written since): kept`;
    case "Fail": return `${w}'s pointer write fails`;
    case "UnlistRead": return `${w} checks whether the pointer lists its object`;
    case "UnlistDelete":
      return set(to.objects).length < set(from.objects).length
        ? `${w} deletes its object (not listed, If-Match holds)`
        : `${w}'s delete gets a 412 (written since)`;
    case "Crash": return `${w} dies`;
    case "SweepList": return "the sweep lists the session's objects";
    case "SweepNamed": return "the sweep reads the pointer";
    case "SweepNamedNow": return "the sweep reads the pointer again";
    case "SweepStat": return "the sweep stats an old unnamed object";
    case "SweepDelete":
      return set(to.objects).length < set(from.objects).length
        ? "the sweep deletes it (If-Match holds)"
        : "the sweep's delete gets a 412 (written since)";
    case "Tick": return "30 minutes pass";
    case "Finished": return null;
    default: return action;
  }
};
