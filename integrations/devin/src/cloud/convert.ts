/** A Devin Cloud replay as the ATIF document a local Devin session becomes, so both are read
 * alike. */

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const meta = (v: Json): Json => (isObject(v._meta) ? v._meta : {});
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
const blocks = (content: unknown): Json[] =>
  (Array.isArray(content) ? content : content === undefined ? [] : [content]).filter(isObject);
const textOf = (content: unknown) =>
  blocks(content)
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("");

function when(update: Json): string | undefined {
  const t = meta(update)["cognition.ai/timestamp"];
  const d = typeof t === "string" || typeof t === "number" ? new Date(t) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined;
}

/** What a result that Devin only streamed part of ends with, so a stored preview is told apart
 * from a whole output (the format keeps no flag of a result's). */
export const CUT_OUTPUT =
  "\n… [Devin streamed only the start of this output; the rest was not downloaded]";

/** What a replay links to: full outputs, and the files around an edit. */
export function linkedKeys(updates: readonly Json[]): string[] {
  const keys = new Set<string>();
  for (const params of updates) {
    const u = isObject(params.update) ? params.update : undefined;
    if (u?.sessionUpdate !== "tool_call_update") continue;
    for (const item of blocks(u.content)) {
      const linked = [
        isObject(item.content) ? meta(item.content)["cognition.ai/contentsKey"] : undefined,
        meta(item)["cognition.ai/contentsKey"],
        meta(item)["cognition.ai/prevContentsKey"],
      ];
      for (const key of linked) if (typeof key === "string" && key !== "") keys.add(key);
    }
  }
  return [...keys];
}

/** One hunk: the lines between what both versions share at their start and end. */
export function lineDiff(before: string, after: string): string {
  const a = before.split("\n");
  const b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end++;
  }
  const removed = a.slice(start, a.length - end).map((l) => `-${l}`);
  const added = b.slice(start, b.length - end).map((l) => `+${l}`);
  return [`@@ line ${start + 1} @@`, ...removed, ...added].join("\n");
}

/** The repositories a replay names. */
export function namedRepos(updates: readonly Json[], session: Json): string[] {
  const repos = new Set<string>();
  for (const params of updates) {
    const u = isObject(params.update) ? params.update : undefined;
    const named = u ? str(meta(u)["cognition.ai/repo"]) : undefined;
    if (named) repos.add(named);
  }
  const chosen = (Array.isArray(session.configOptions) ? session.configOptions : [])
    .filter(isObject)
    .find((o) => o.configId === "repos")?.currentValue;
  for (const r of Array.isArray(chosen) ? chosen : String(chosen ?? "").split(/[\s,]+/)) {
    if (typeof r === "string" && r !== "") repos.add(r);
  }
  return [...repos];
}

/** A child session's parent: the Devin session that sent its first message. A later message
 * from another session (a child reporting back) makes no parent. */
export function parentOf(updates: readonly Json[]): string | undefined {
  for (const params of updates) {
    const u = isObject(params.update) ? params.update : undefined;
    if (u?.sessionUpdate !== "user_message" && u?.sessionUpdate !== "user_message_chunk") continue;
    const sender = meta(u)["cognition.ai/sender"];
    return isObject(sender) &&
      typeof sender.devinSessionId === "string" &&
      sender.devinSessionId !== ""
      ? `devin-${sender.devinSessionId}`
      : undefined;
  }
  return undefined;
}

/** A short, stable fingerprint of a title, so a rename makes a new revision. */
const fingerprint = (text: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};

const mcpTool = (title: unknown) => /^MCP call (\S+)/.exec(String(title ?? ""))?.[1] ?? "mcp";

export interface Converted {
  document: Json;
  /** Its last event, not counting Devin's notices, and its title: what an upload is keyed by. */
  revision: string | undefined;
  complete: boolean;
  parent?: string;
  ownerEmail?: string;
  repos: string[];
}

export interface ConvertOptions {
  owner?: string;
  /** Off, Devin's start of an output is all there is, and the session is complete without the
   * rest. */
  downloads?: boolean;
  /** Downloads cut to their two ends: an edit's files among them are not diffed. */
  oversized?: ReadonlySet<string>;
}

/** `updates` are a replay's `session/update` params, in order; `session` is the
 * `session/resume` answer; `contents` the downloaded files by key. */
export function convertSession(
  sessionId: string,
  updates: readonly Json[],
  session: Json,
  contents: ReadonlyMap<string, string>,
  options: ConvertOptions = {},
): Converted {
  const { owner } = options;
  const downloads = options.downloads !== false;
  const oversized = options.oversized ?? new Set<string>();
  const steps: Json[] = [];
  /** Each call's output is settled once the replay is read: Devin's link to it and its preview
   * can come in either order. */
  const calls = new Map<
    string,
    {
      call: Json;
      args: Json;
      result: Json;
      linked: boolean;
      full?: string;
      preview?: string;
      /** An edit's change, one per file: a later update of the call rewrites its file's. */
      diffs?: Map<string, string>;
    }
  >();
  const messages = new Map<string, Json>();
  // Devin's notices (a welcome, ACU resets, its session analysis, a skill activated) come as
  // tool calls of kind `other`; a later update of one, such as its completion, rewrites it.
  const notices = new Map<string, Json>();
  const children = new Set<string>();
  let title: string | undefined;
  let revision: string | undefined;
  let complete = true;
  let ownerEmail: string | undefined;

  const add = (step: Json) => {
    const out: Json = { step_id: steps.length + 1, message: "", ...step };
    steps.push(out);
    return out;
  };
  // Tool calls and a closing message join the latest agent step until it has its message.
  const agentStep = (u: Json) => {
    const last = steps.at(-1);
    return last?.source === "agent" && !last.message
      ? last
      : add({ timestamp: when(u), source: "agent" });
  };
  const own = (u: Json) => {
    const event = str(meta(u)["cognition.ai/eventId"]);
    if (event) revision = event;
  };

  let stream: { id: unknown; step: Json } | undefined;
  for (const params of updates) {
    const u = isObject(params.update) ? params.update : undefined;
    if (!u) continue;
    if (u.sessionUpdate !== "agent_message_chunk") stream = undefined;
    switch (u.sessionUpdate) {
      case "user_message_chunk":
      case "user_message": {
        own(u);
        const sender = meta(u)["cognition.ai/sender"];
        if (isObject(sender) && owner !== undefined && sender.id === owner) {
          ownerEmail ??= str(sender.email);
        }
        const id = String(u.messageId ?? `user-${steps.length}`);
        const known = messages.get(id);
        if (known) known.message = `${String(known.message)}${textOf(u.content)}`;
        else
          messages.set(id, add({ timestamp: when(u), source: "user", message: textOf(u.content) }));
        break;
      }
      case "agent_thought":
      case "agent_thought_chunk": {
        own(u);
        const last = steps.at(-1);
        const step =
          last?.source === "agent" && !last.message && !last.tool_calls
            ? last
            : add({ timestamp: when(u), source: "agent" });
        // Separate thoughts get a break between them; chunks of one thought don't.
        const gap = step.reasoning_content && u.sessionUpdate === "agent_thought" ? "\n\n" : "";
        step.reasoning_content = `${String(step.reasoning_content ?? "")}${gap}${textOf(u.content)}`;
        break;
      }
      case "agent_message":
      case "agent_message_chunk": {
        own(u);
        const step: Json = stream && stream.id === u.messageId ? stream.step : agentStep(u);
        if (u.sessionUpdate === "agent_message_chunk") stream = { id: u.messageId, step };
        step.message =
          u.sessionUpdate === "agent_message_chunk"
            ? `${String(step.message ?? "")}${textOf(u.content)}`
            : textOf(u.content);
        break;
      }
      case "tool_call_update": {
        const id = String(u.toolCallId ?? "");
        const m = meta(u);
        // Devin's own MCP tools (starting and messaging child sessions) are calls, not notices.
        const mcp = String(m["cognition.ai/eventType"] ?? "").startsWith("mcp_tool_call");
        const notice = notices.get(id);
        if (notice || (!calls.has(id) && u.kind === "other" && !mcp)) {
          if (notice && typeof u.title === "string") notice.message = u.title;
          else if (!notice) {
            notices.set(
              id,
              add({ timestamp: when(u), source: "system", message: String(u.title ?? "") }),
            );
          }
          break;
        }
        own(u);
        let known = calls.get(id);
        if (!known) {
          const step = agentStep(u);
          const args: Json = {};
          const call: Json = {
            tool_call_id: id,
            function_name:
              u.kind === "execute"
                ? "exec"
                : mcp
                  ? mcpTool(u.title)
                  : String(u.name ?? u.kind ?? "tool"),
            arguments: args,
          };
          const result: Json = { source_call_id: id, content: "" };
          step.tool_calls = [...(Array.isArray(step.tool_calls) ? step.tool_calls : []), call];
          const observation = isObject(step.observation) ? step.observation : { results: [] };
          observation.results = [
            ...(Array.isArray(observation.results) ? observation.results : []),
            result,
          ];
          step.observation = observation;
          known = { call, args, result, linked: false };
          calls.set(id, known);
        }
        const { args, result } = known;
        if (typeof m["cognition.ai/command"] === "string") args.command = m["cognition.ai/command"];
        else if (
          u.kind === "execute" &&
          typeof u.title === "string" &&
          args.command === undefined
        ) {
          args.command = u.title;
        }
        if (typeof m["cognition.ai/cwd"] === "string") args.cwd = m["cognition.ai/cwd"];
        if (isObject(u.rawInput)) Object.assign(args, u.rawInput);
        for (const [index, item] of blocks(u.content).entries()) {
          if (item.type === "diff") {
            // ACP's inline text, else the files Devin links.
            known.diffs ??= new Map();
            const path =
              str(item.path) ??
              (Array.isArray(item.changes) ? item.changes : []).find(isObject)?.path;
            const file = typeof path === "string" ? path : `#${index}`;
            if (typeof path === "string") {
              args.file_path ??= path;
              const paths = new Set([
                String(args.file_path),
                ...(Array.isArray(args.file_paths) ? (args.file_paths as string[]) : []),
                path,
              ]);
              if (paths.size > 1) args.file_paths = [...paths];
            }
            const beforeKey = str(meta(item)["cognition.ai/prevContentsKey"]);
            const afterKey = str(meta(item)["cognition.ai/contentsKey"]);
            const edited = `Edited ${typeof path === "string" ? path : "a file"}`;
            if (
              (beforeKey !== undefined && oversized.has(beforeKey)) ||
              (afterKey !== undefined && oversized.has(afterKey))
            ) {
              known.diffs.set(file, `${edited} (too large to show the change)`);
              continue;
            }
            const before =
              typeof item.oldText === "string"
                ? item.oldText
                : beforeKey !== undefined
                  ? contents.get(beforeKey)
                  : undefined;
            const after =
              typeof item.newText === "string"
                ? item.newText
                : afterKey !== undefined
                  ? contents.get(afterKey)
                  : undefined;
            if (before !== undefined && after !== undefined)
              known.diffs.set(file, lineDiff(before, after));
            else {
              known.diffs.set(file, edited);
              // Incomplete only when there were files to download and they are missing.
              if (downloads && (beforeKey !== undefined || afterKey !== undefined))
                complete = false;
            }
            continue;
          }
          const key = isObject(item.content)
            ? meta(item.content)["cognition.ai/contentsKey"]
            : undefined;
          if (typeof key !== "string") continue;
          known.linked = true;
          known.full ??= contents.get(key);
        }
        const updates = m["cognition.ai/fileUpdates"];
        for (const f of Array.isArray(updates) ? updates.filter(isObject) : []) {
          for (const k of ["start_line", "end_line", "lines_added", "lines_removed"]) {
            if (typeof f[k] === "number") args[k] = f[k];
          }
        }
        if (u.rawOutput !== undefined && u.rawOutput !== null) {
          known.preview =
            typeof u.rawOutput === "string" ? u.rawOutput : JSON.stringify(u.rawOutput);
        }
        const exit = m["cognition.ai/exitCode"];
        if (exit !== undefined && exit !== null) {
          result.extra = {
            ...(isObject(result.extra) ? result.extra : {}),
            is_error: Number(exit) !== 0,
          };
        }
        if (u.status === "failed") {
          result.extra = { ...(isObject(result.extra) ? result.extra : {}), is_error: true };
        }
        break;
      }
      case "session_info_update": {
        if (typeof u.title === "string") title = u.title;
        const child = str(meta(u)["cognition.ai/childSessionId"]);
        if (child) children.add(child);
        break;
      }
      default:
        break;
    }
  }

  // Settled here, not as updates arrive: a preview is marked cut when Devin linked more. An
  // edit's own preview adds nothing to its diffs; output it links does.
  for (const known of calls.values()) {
    let output: string | undefined;
    if (known.full !== undefined) output = known.full;
    else if (known.linked) {
      output = `${known.preview ?? ""}${CUT_OUTPUT}`;
      if (downloads) complete = false;
    } else if (!known.diffs) output = known.preview ?? "";
    const diffs = known.diffs ? [...known.diffs.values()].join("\n\n") : undefined;
    known.result.content =
      diffs !== undefined && output !== undefined
        ? `${diffs}\n\n${output}`
        : (diffs ?? output ?? "");
  }
  const parent = parentOf(updates);
  // A rename alone changes the document, so it makes a new revision too.
  const keyed =
    revision !== undefined && title !== undefined ? `${revision}#${fingerprint(title)}` : revision;

  const sm = meta(session);
  const option = (id: string) =>
    (Array.isArray(session.configOptions) ? session.configOptions : [])
      .filter(isObject)
      .find((o) => o.configId === id)?.currentValue;
  const version = str(option("devin_version")) ?? "cloud";
  const document: Json = {
    schema_version: "ATIF-v1.7",
    session_id: sessionId,
    agent: { name: "devin", version },
    extra: {
      devin_session: sessionId,
      devin_cloud: true,
      ...(str(sm["cognition.ai/url"]) ? { url: sm["cognition.ai/url"] } : {}),
      ...(str(sm["cognition.ai/sessionOrigin"])
        ? { origin: sm["cognition.ai/sessionOrigin"] }
        : {}),
      ...(str(sm["cognition.ai/orgId"]) ? { org_id: sm["cognition.ai/orgId"] } : {}),
      ...(str(sm["cognition.ai/createdAt"]) ? { started_at: sm["cognition.ai/createdAt"] } : {}),
      ...(title ? { title } : {}),
      ...(keyed ? { devin_revision: keyed } : {}),
      ...(parent ? { parent_session: parent } : {}),
      ...(children.size > 0 ? { child_sessions: [...children] } : {}),
    },
    steps,
  };
  return {
    document,
    revision: keyed,
    complete,
    ...(parent ? { parent } : {}),
    ...(ownerEmail ? { ownerEmail } : {}),
    repos: namedRepos(updates, session),
  };
}
