import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { ReviewDecision } from "@seshi/client";
import {
  type EventRole,
  isRenderFormat,
  labelPairs,
  RENDER_FORMATS,
  type RenderFormat,
  type SessionEventsRequest,
  type SessionMetadata,
  type SessionsPage,
  type Trace,
  type Visibility,
} from "@seshi/model";
import { redactedSessionId } from "@seshi/store";
import { type Account, openAccount } from "../account/account";
import {
  type Backend,
  type DeleteConfirmation,
  openBackend,
  parseSessionRef,
  type SessionRef,
} from "../backend";
import { EXIT } from "../cli/exit";
import { failWith, Refused } from "../cli/failures";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { printable, type Style, styleFor } from "../cli/style";
import { eventsLines, listLines as summaryLines, timeOrAge } from "../session-text";
import type { CommandContext } from "./index";

const USAGE = `usage: seshi sessions ls [--owner <id>] [--limit N] [--after <cursor>] [--all] [--subagents]
       seshi sessions recent [--owner <id>] [--agent <a>] [--repo <r>] [--branch <b>] [--harness <h>]
                             [--model <m>] [--label key=value]… [--source <id>]
                             [--since <time|7d>] [--until <time|7d>] [--limit N] [--after <cursor>]
       seshi sessions read <session> [--from N] [--to N] | [--around N [--context N]] | [--event N [--offset N]]
                           [--full] [--roles user,assistant,…] [--max-chars N] [--head <h>]
                           (<session>: <format> <session-id>, format/session-id or owner/archive-id)
       seshi sessions show <format> <session-id> [--owner <id>] [--trace]
       seshi sessions export <format> <session-id> [--format seshi|letta|otlp|atif] [--hash <h>] [-o <file>] [--owner <id>]
       seshi sessions rm <format> <session-id> [--owner <id>] [--purge] [--yes]
       seshi sessions visibility <format> <session-id> org|owner [--owner <id>]
       (each also takes --server <url> and --json)
       In serverless mode, ls, read, show and export take --include-private.
       For recent, --include-private requires search.scope = "all".`;

const OPTIONS = {
  server: { type: "string" },
  owner: { type: "string" },
  limit: { type: "string" },
  after: { type: "string" },
  all: { type: "boolean" },
  subagents: { type: "boolean" },
  trace: { type: "boolean" },
  format: { type: "string" },
  hash: { type: "string" },
  output: { type: "string", short: "o" },
  yes: { type: "boolean", short: "y" },
  purge: { type: "boolean" },
  "include-private": { type: "boolean" },
  agent: { type: "string" },
  repo: { type: "string" },
  branch: { type: "string" },
  harness: { type: "string" },
  model: { type: "string" },
  label: { type: "string", multiple: true },
  source: { type: "string" },
  since: { type: "string" },
  until: { type: "string" },
  from: { type: "string" },
  to: { type: "string" },
  around: { type: "string" },
  context: { type: "string" },
  event: { type: "string" },
  offset: { type: "string" },
  full: { type: "boolean" },
  roles: { type: "string" },
  "max-chars": { type: "string" },
  head: { type: "string" },
} as const;

interface Values {
  "include-private"?: boolean;
  server?: string;
  owner?: string;
  limit?: string;
  after?: string;
  all?: boolean;
  subagents?: boolean;
  trace?: boolean;
  format?: string;
  hash?: string;
  output?: string;
  yes?: boolean;
  purge?: boolean;
  agent?: string;
  repo?: string;
  branch?: string;
  harness?: string;
  model?: string;
  label?: string[];
  source?: string;
  since?: string;
  until?: string;
  from?: string;
  to?: string;
  around?: string;
  context?: string;
  event?: string;
  offset?: string;
  full?: boolean;
  roles?: string;
  "max-chars"?: string;
  head?: string;
}

const SUBCOMMANDS = ["ls", "list", "recent", "read", "show", "export", "rm", "visibility"] as const;

class UsageError extends Error {}

export function sessionRef(args: readonly string[]): {
  format: string;
  sessionId: string;
  rest: string[];
} {
  const [first, second, ...more] = args;
  if (first === undefined) throw new UsageError("name a session: <format> <session-id>");
  const slash = first.indexOf("/");
  if (slash > 0 && slash < first.length - 1) {
    return {
      format: first.slice(0, slash),
      sessionId: first.slice(slash + 1),
      rest: second === undefined ? more : [second, ...more],
    };
  }
  if (second === undefined) throw new UsageError("name a session: <format> <session-id>");
  return { format: first, sessionId: second, rest: more };
}

function positiveInt(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    throw new UsageError(`--${name} must be a whole number from 1 to 1000`);
  }
  return n;
}

function recordCount(m: SessionMetadata): number | undefined {
  if (m.normalized) return m.normalized.records;
  return m.traces.find((t) => t.content_hash === m.head)?.records;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A timestamp in this machine's time zone, to the minute. */
function when(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const activeAt = (m: SessionMetadata) => m.active_at ?? m.updated_at;
const refOf = (format: string, id: string) => `${format}/${id}`;
const displayRef = (m: SessionMetadata) =>
  m.status === "redacted" &&
  /^[0-9a-f]{64}$/.test(m.archive_id) &&
  m.session_id === redactedSessionId(m.archive_id)
    ? `${m.owner}/${m.archive_id}`
    : refOf(m.format, m.session_id);

function listLines(
  page: SessionsPage,
  owner: string,
  style: Style,
  withSubagents: boolean,
): string[] {
  if (page.sessions.length === 0) return [`No sessions for ${printable(owner)}.`];
  const sorted = [...page.sessions].sort((a, b) => (activeAt(a) < activeAt(b) ? 1 : -1));
  const listed = new Set(sorted.map((m) => refOf(m.format, m.session_id)));
  const parentOf = (m: SessionMetadata) =>
    m.parent_session_id ? refOf(m.format, m.parent_session_id) : undefined;
  const children = new Map<string, SessionMetadata[]>();
  for (const m of sorted) {
    const parent = parentOf(m);
    if (parent && listed.has(parent)) children.set(parent, [...(children.get(parent) ?? []), m]);
  }
  const subagents = sorted.filter((m) => m.parent_session_id).length;
  const rows: { m: SessionMetadata; child: boolean }[] = [];
  for (const m of sorted) {
    if (m.parent_session_id) {
      const parent = parentOf(m) as string;
      if (withSubagents && !listed.has(parent)) rows.push({ m, child: false });
      continue;
    }
    rows.push({ m, child: false });
    if (withSubagents) {
      for (const c of children.get(refOf(m.format, m.session_id)) ?? [])
        rows.push({ m: c, child: true });
    }
  }
  const refs = rows.map(({ m, child }) => `${child ? "  └ " : ""}${printable(displayRef(m))}`);
  const width = Math.min(60, Math.max(...refs.map((r) => r.length)));
  const sessions = rows.filter((r) => !r.m.parent_session_id).length;
  const counted = [
    `${sessions} session${sessions === 1 ? "" : "s"}`,
    ...(subagents > 0
      ? [
          withSubagents
            ? `${subagents} subagent${subagents === 1 ? "" : "s"}`
            : `${subagents} subagent${subagents === 1 ? "" : "s"} not shown (--subagents)`,
        ]
      : []),
  ].join(", ");
  const lines = [
    style.muted(`${printable(owner)}: ${counted}; most recently active first, in local time`),
  ];
  rows.forEach(({ m, child }, i) => {
    const records = recordCount(m);
    const state =
      m.status === "redacted"
        ? style.status("deleted".padEnd(11), "warn")
        : `${records ?? "?"} records`.padEnd(11);
    const kids =
      child || withSubagents ? 0 : (children.get(refOf(m.format, m.session_id)) ?? []).length;
    const where = printable(
      [
        m.project,
        m.branch ? `(${m.branch})` : undefined,
        kids > 0 ? `+${kids} subagent${kids === 1 ? "" : "s"}` : undefined,
      ]
        .filter(Boolean)
        .join(" "),
    );
    lines.push(
      `${(refs[i] as string).padEnd(width)}  ${when(activeAt(m))}  ${state}  ${m.visibility.padEnd(5)}  ${style.muted(where)}`.trimEnd(),
    );
  });
  if (page.truncated && page.cursor) {
    lines.push(style.muted(`… more: seshi sessions ls --after ${page.cursor}`));
  }
  return lines;
}

export function reviewSummary(reviews: readonly ReviewDecision[], style: Style): string {
  const role = (d: ReviewDecision["decision"]) => (d === "allow" ? "success" : "warn");
  if (reviews.length <= 8) {
    return reviews.map((r) => `#${r.n} ${style.status(r.decision, role(r.decision))}`).join(", ");
  }
  const counts = new Map<ReviewDecision["decision"], number>();
  for (const r of reviews) counts.set(r.decision, (counts.get(r.decision) ?? 0) + 1);
  return `${reviews.length} writes: ${[...counts]
    .map(([d, n]) => `${style.status(d, role(d))} ${n}`)
    .join(", ")}`;
}

function showLines(
  m: SessionMetadata,
  style: Style,
  reviews: readonly ReviewDecision[] = [],
): string[] {
  const line = (label: string, value: string) => [`  ${label.padEnd(11)} ${value}`];
  const row = (label: string, value: string | undefined) =>
    value === undefined || value === "" ? [] : line(label, printable(value));
  const records = recordCount(m);
  const status =
    m.status === "redacted"
      ? style.status("deleted (redacted)", "warn")
      : style.status("stored", "success");
  const counts = m.redaction?.counts ?? {};
  const matches = Object.values(counts).reduce((a, b) => a + b, 0);
  const claims = Object.entries(m.claims ?? {})
    .filter(([, v]) => typeof v === "string")
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  return [
    style.bold(printable(`${m.format}/${m.session_id}`)),
    ...row("owner", `${m.owner} (${m.owner_basis})`),
    ...line("status", status),
    ...row("visibility", m.visibility),
    ...row("project", m.project),
    ...row("branch", m.branch),
    ...Object.entries(m.labels ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([key, value], i) => row(i === 0 ? "labels" : "", `${key}=${value}`)),
    ...row("subagent of", m.parent_session_id),
    ...row("active", m.active_at),
    ...row("created", m.created_at),
    ...row("updated", m.updated_at),
    ...row(
      "records",
      records === undefined
        ? undefined
        : `${records} in ${m.traces.length} trace(s)${m.head ? `, head ${m.head.slice(0, 12)}` : ""}`,
    ),
    ...row(
      "writer",
      `${m.writer.kind} ${m.writer.principal} via ${m.writer.source_id}${m.writer.credential_id ? ` (credential ${m.writer.credential_id})` : ""}`,
    ),
    ...row(
      "redaction",
      m.redaction
        ? `${matches} match(es)${
            matches
              ? ` (${Object.entries(counts)
                  .map(([k, v]) => `${k} ${v}`)
                  .join(", ")})`
              : ""
          }`
        : undefined,
    ),
    ...row("claims", claims),
    ...row("origin", m.origin_agent),
    ...(reviews.length > 0 ? line("review", reviewSummary(reviews, style)) : []),
  ];
}

export function traceLines(trace: Trace, style: Style, width = 100): string[] {
  const clip = (text: string) => {
    const line = printable(text.split("\n").find((l) => l.trim() !== "") ?? "");
    return line.length > width ? `${line.slice(0, width - 1)}…` : line;
  };
  const lines: string[] = [];
  for (const record of trace.records) {
    if (record.role === "meta") continue;
    if (record.role === "assistant") {
      if (record.content) lines.push(`${style.brand("assistant")}  ${clip(record.content)}`);
      for (const call of record.tool_calls ?? []) {
        lines.push(
          `${style.muted("tool call")}  ${clip(call.name)} ${style.muted(clip(call.args))}`,
        );
      }
    } else if (record.role === "tool") {
      const note = record.withheld
        ? style.status(`withheld (${printable(String(record.withheld))})`, "warn")
        : clip(record.content);
      lines.push(`${style.muted("tool")}       ${note}`);
    } else {
      lines.push(`${record.role.padEnd(10)} ${clip(record.content)}`);
    }
  }
  return lines;
}

async function ls(
  ctx: CommandContext,
  json: boolean,
  backend: Backend,
  values: Values,
  style: Style,
) {
  const limit = positiveInt(values.limit, "limit", 50);
  const owner = values.owner ?? (await backend.me()).owner;
  let page = await backend.listSessions({
    ...(values.owner ? { owner: values.owner } : {}),
    ...(values.after ? { after: values.after } : {}),
    limit,
  });
  if (values.all) {
    const sessions = [...page.sessions];
    while (page.truncated && page.cursor) {
      page = await backend.listSessions({
        ...(values.owner ? { owner: values.owner } : {}),
        after: page.cursor,
        limit,
      });
      sessions.push(...page.sessions);
    }
    page = { sessions, cursor: undefined, truncated: false };
  }
  emit(ctx, json, page, () => listLines(page, owner, style, values.subagents === true));
  return EXIT.ok;
}

function whenArg(value: string | undefined, name: string): string | undefined {
  if (value === undefined) return undefined;
  const at = timeOrAge(value, new Date());
  if (at === undefined) {
    throw new UsageError(
      `--${name} must be a date (2026-11-01), a time with its offset (2026-11-01T10:00:00Z) or an age (7d, 12h)`,
    );
  }
  return at;
}

function wholeArg(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d{1,9}$/.test(value)) throw new UsageError(`--${name} must be a whole number`);
  return Number(value);
}

async function recent(
  ctx: CommandContext,
  json: boolean,
  backend: Backend,
  values: Values,
): Promise<number> {
  let labels: Record<string, string> | undefined;
  if (values.label !== undefined && values.label.length > 0) {
    const parsed = labelPairs(values.label);
    if ("problem" in parsed) throw new UsageError(`--label: ${parsed.problem}`);
    labels = parsed.labels;
  }
  const since = whenArg(values.since, "since");
  const until = whenArg(values.until, "until");
  const limit = wholeArg(values.limit, "limit");
  const list = await backend.searchSessions(
    {
      ...(values.owner !== undefined ? { owner: values.owner } : {}),
      ...(values.agent !== undefined ? { agent: values.agent } : {}),
      ...(values.repo !== undefined ? { repo: values.repo } : {}),
      ...(values.branch !== undefined ? { branch: values.branch } : {}),
      ...(values.harness !== undefined ? { harness: values.harness } : {}),
      ...(values.model !== undefined ? { model: values.model } : {}),
      ...(labels !== undefined ? { labels } : {}),
      ...(values.source !== undefined ? { source: values.source } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(until !== undefined ? { until } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(values.after !== undefined ? { after: values.after } : {}),
    },
    {
      building: () => {
        if (!json) ctx.stderr("seshi: building the search index from the change feed (first use)…");
      },
    },
  );
  const prefix = ctx.env.SESHI_NO_SYSTEM_CONFIG === "1" ? "seshi local" : "seshi";
  emit(ctx, json, list, () => [
    `sessions overlapping ${list.window.since} → ${list.window.until ?? "now"}, newest first:`,
    ...summaryLines(list).map((l) =>
      l.startsWith("after: ") ? `more: ${prefix} sessions recent --after ${l.slice(7)}` : l,
    ),
  ]);
  return EXIT.ok;
}

/** The session `read` names: one argument (`format/id`, `owner/archive_id`, a URL) or two
 * (`<format> <session-id>`). */
function readRef(positionals: readonly string[], owner: string | undefined): SessionRef {
  if (positionals.length === 1) {
    const ref = parseSessionRef(positionals[0] as string);
    if (ref === undefined) {
      throw new UsageError("name a session: <format> <session-id>, format/id or owner/archive-id");
    }
    return "archiveId" in ref || owner === undefined ? ref : { ...ref, owner };
  }
  const { format, sessionId, rest } = sessionRef(positionals);
  if (rest.length > 0) throw new UsageError("sessions read takes one session");
  return { format, sessionId, ...(owner !== undefined ? { owner } : {}) };
}

async function read(
  ctx: CommandContext,
  json: boolean,
  backend: Backend,
  ref: SessionRef,
  values: Values,
): Promise<number> {
  const request: SessionEventsRequest = {};
  for (const [name, key] of [
    ["from", "from"],
    ["to", "to"],
    ["around", "around"],
    ["context", "context"],
    ["event", "event"],
    ["offset", "offset"],
    ["max-chars", "max_chars"],
  ] as const) {
    const n = wholeArg(values[name], name);
    if (n !== undefined) request[key] = n;
  }
  if (values.full) request.mode = "full";
  if (values.roles !== undefined) {
    request.roles = values.roles
      .split(",")
      .map((r) => r.trim())
      .filter((r) => r !== "") as EventRole[];
  }
  if (values.head !== undefined) request.head = values.head;
  if (values.hash !== undefined) {
    throw new UsageError("--hash is export's: read takes a search match's seq as --around");
  }
  const events = await backend.sessionEvents(ref, request);
  emit(ctx, json, events, () => eventsLines(events, "typed"));
  return EXIT.ok;
}

async function found(
  backend: Backend,
  format: string,
  sessionId: string,
  owner: string | undefined,
): Promise<SessionMetadata> {
  const metadata = await backend.getSession(format, sessionId, owner ? { owner } : {});
  if (!metadata) {
    throw new Refused(
      EXIT.notFound,
      "not_found",
      `no session ${format}/${sessionId}${owner ? ` for ${owner}` : ""}`,
    );
  }
  return metadata;
}

async function show(
  ctx: CommandContext,
  json: boolean,
  backend: Backend,
  ref: { format: string; sessionId: string },
  values: Values,
  style: Style,
) {
  const metadata = await found(backend, ref.format, ref.sessionId, values.owner);
  let trace: Trace | null = null;
  if (values.trace && metadata.status !== "redacted") {
    trace = (await backend.getTrace(ref.format, ref.sessionId, {
      ...(values.owner ? { owner: values.owner } : {}),
      render: "seshi",
    })) as Trace | null;
  }
  const reviews =
    json || metadata.status === "redacted"
      ? null
      : await backend.reviews(
          ref.format,
          ref.sessionId,
          values.owner ? { owner: values.owner } : {},
        );
  emit(ctx, json, values.trace ? { metadata, trace } : metadata, () => {
    const lines = showLines(metadata, style, reviews ?? []);
    if (trace)
      lines.push(
        "",
        style.muted(`head trace, ${trace.records.length} records:`),
        ...traceLines(trace, style),
      );
    return lines;
  });
  return EXIT.ok;
}

async function exportTrace(
  ctx: CommandContext,
  json: boolean,
  backend: Backend,
  ref: { format: string; sessionId: string },
  values: Values,
) {
  const render = (values.format ?? "seshi") as RenderFormat;
  if (!isRenderFormat(render)) {
    throw new UsageError(`--format must be one of ${RENDER_FORMATS.join(", ")}`);
  }
  if (values.hash !== undefined && !/^[0-9a-f]{64}$/.test(values.hash)) {
    throw new UsageError("--hash must be a trace's 64-character content hash");
  }
  const metadata = await found(backend, ref.format, ref.sessionId, values.owner);
  if (metadata.status === "redacted") {
    throw new Refused(
      EXIT.notFound,
      "redacted",
      `${ref.format}/${ref.sessionId} was deleted; it has no trace`,
    );
  }
  const hash = values.hash ?? metadata.head;
  const trace = await backend.getTrace(ref.format, ref.sessionId, {
    ...(values.owner ? { owner: values.owner } : {}),
    ...(values.hash ? { hash: values.hash } : {}),
    render,
  });
  if (!trace) {
    throw new Refused(
      EXIT.notFound,
      "not_found",
      `no trace ${hash ? hash.slice(0, 12) : ""} for ${ref.format}/${ref.sessionId}`,
    );
  }
  const text = `${JSON.stringify(trace, null, 2)}\n`;
  if (values.output === undefined || values.output === "-") {
    ctx.stdout(text.trimEnd());
    return EXIT.ok;
  }
  let path = values.output;
  const isDir = path.endsWith("/") || tryIsDirectory(path);
  if (isDir) {
    const name =
      `${ref.format}-${ref.sessionId}-${(hash ?? "").slice(0, 12)}.${render}.json`.replace(
        /[^A-Za-z0-9._-]/g,
        "_",
      );
    path = join(path, name);
  }
  writeFileSync(path, text);
  const bytes = Buffer.byteLength(text);
  emit(ctx, json, { path, format: render, hash, bytes }, () => [
    `Wrote ${path} (${render}, ${bytes} bytes).`,
  ]);
  return EXIT.ok;
}

function tryIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

async function confirm(ctx: CommandContext, question: string): Promise<boolean> {
  if (!ctx.terminal || !ctx.tty?.stdin) return false;
  const answer = await (await ctx.terminal()).ask(`${question} [y/N] `);
  return /^y(es)?$/i.test(answer.trim());
}

function deleteName(ref: { format: string; sessionId: string }, values: Values): string {
  return printable(`${ref.format}/${ref.sessionId}${values.owner ? ` of ${values.owner}` : ""}`);
}

async function confirmDelete(
  ctx: CommandContext,
  ref: { format: string; sessionId: string },
  values: Values,
): Promise<DeleteConfirmation | null> {
  const confirmation = {} as DeleteConfirmation;
  if (values.yes) return confirmation;
  const name = deleteName(ref, values);
  if (!ctx.terminal || !ctx.tty?.stdin) {
    throw new UsageError(
      values.purge
        ? `purging ${name} deletes every version of its objects and cannot be undone: add --yes`
        : `deleting ${name} tombstones the session and removes its traces; on a versioned bucket, old versions remain unless a lifecycle rule expires them: add --yes`,
    );
  }
  const question = values.purge
    ? `Purge ${name}? Every version and delete marker of its objects will be permanently deleted and cannot be undone.`
    : `Delete ${name}? Its traces are tombstoned. On a versioned bucket, old versions remain unless a lifecycle rule expires them.`;
  const yes = await confirm(ctx, question);
  return yes ? confirmation : null;
}

async function rm(
  ctx: CommandContext,
  json: boolean,
  backend: Backend,
  ref: { format: string; sessionId: string },
  values: Values,
  style: Style,
) {
  const name = deleteName(ref, values);
  const ownerOpt = values.owner ? { owner: values.owner } : {};
  if (values.purge) {
    const result = await backend.purge(ref.format, ref.sessionId, ownerOpt);
    if (!result) throw new Refused(EXIT.notFound, "not_found", `no session ${name}`);
    const advice = "If the session was still being uploaded, rerun --purge once uploads stop.";
    emit(ctx, json, { format: ref.format, session_id: ref.sessionId, ...result, advice }, () => [
      result.versions_removed > 0
        ? `${style.status("Purged", "success")} ${name} (${result.removed} object(s), ${result.versions_removed} version(s) removed).`
        : `${style.status("Purged", "success")} ${name} (${result.removed} object(s) removed).`,
      style.muted(advice),
    ]);
    return EXIT.ok;
  }
  const result = await backend.tombstone(ref.format, ref.sessionId, ownerOpt);
  if (!result) throw new Refused(EXIT.notFound, "not_found", `no session ${name}`);
  // --yes skips the prompt that mentions old versions, so the result says it too.
  const advice = rmAdvice(backend);
  const out = { format: ref.format, session_id: ref.sessionId, ...result };
  emit(ctx, json, advice ? { ...out, advice } : out, () => [
    `${style.status("Deleted", "success")} ${name} (${result.removed} object(s) removed).`,
    ...(advice ? [style.muted(advice)] : []),
  ]);
  return EXIT.ok;
}

/** What plain `rm` leaves behind, for its success output. A `file://` store keeps no old versions,
 * and only `s3://` stores support `--purge`. */
export function rmAdvice(backend: Pick<Backend, "mode" | "where">): string | undefined {
  const remain = "On a versioned bucket, old versions remain unless a lifecycle rule expires them.";
  if (backend.mode === "server") return remain;
  if (backend.where.startsWith("file://")) return undefined;
  if (backend.where.startsWith("s3://"))
    return `${remain} An admin can erase them now with --purge.`;
  return remain;
}

/** Who may read a session of `visibility`, said for the backend's mode. */
export function whoReads(visibility: Visibility, backend: Pick<Backend, "mode">): string {
  return visibility === "org"
    ? "every member may read it"
    : backend.mode === "serverless"
      ? "seshi shows it only to its owner, but any key that can read the bucket can read it"
      : "only its owner (and admins) may read it";
}

/** Set a session's visibility; its metadata as it now is. Throws `Refused` (exit 4, not_found)
 * when the backend has no such session, or none this credential may change. */
export async function changeVisibility(
  backend: Backend,
  ref: { format: string; sessionId: string },
  visibility: Visibility,
  owner?: string,
): Promise<SessionMetadata> {
  const metadata = await backend.setVisibility(
    ref.format,
    ref.sessionId,
    visibility,
    owner ? { owner } : {},
  );
  if (!metadata) {
    throw new Refused(EXIT.notFound, "not_found", `no session ${ref.format}/${ref.sessionId}`);
  }
  return metadata;
}

async function visibility(
  ctx: CommandContext,
  json: boolean,
  backend: Backend,
  ref: { format: string; sessionId: string },
  value: string | undefined,
  values: Values,
  style: Style,
) {
  if (value !== "org" && value !== "owner") throw new UsageError("visibility is org or owner");
  const metadata = await changeVisibility(backend, ref, value, values.owner);
  emit(ctx, json, metadata, () => [
    `${style.status("Visibility", "success")} of ${ref.format}/${ref.sessionId} is ${value}: ${whoReads(value, backend)}.`,
  ]);
  return EXIT.ok;
}

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  const [sub, ...args] = rest;
  if (!sub || !(SUBCOMMANDS as readonly string[]).includes(sub)) {
    return helpOrUsageError(
      ctx,
      json,
      sub === undefined ? "sessions needs a subcommand" : `unknown sessions command '${sub}'`,
      USAGE,
    );
  }
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: OPTIONS,
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  let account: Account | undefined;
  let backend: Backend | undefined;
  try {
    if (values.purge && sub !== "rm") throw new UsageError("--purge is for sessions rm");
    let ref: { format: string; sessionId: string; rest: string[] } | undefined;
    let named: SessionRef | undefined;
    if (sub === "ls" || sub === "list" || sub === "recent") {
      if (positionals.length > 0) throw new UsageError(`sessions ${sub} takes no arguments`);
    } else if (sub === "read") {
      named = readRef(positionals, values.owner);
    } else {
      ref = sessionRef(positionals);
      const extra = sub === "visibility" ? 1 : 0;
      if (ref.rest.length !== extra) {
        throw new UsageError(
          sub === "visibility"
            ? "sessions visibility <format> <session-id> org|owner"
            : `sessions ${sub} takes one session`,
        );
      }
    }
    let confirmed: DeleteConfirmation | null = null;
    if (sub === "rm") {
      confirmed = await confirmDelete(ctx, ref as NonNullable<typeof ref>, values);
      if (confirmed === null) return fail(ctx, json, EXIT.failure, "cancelled", "nothing deleted");
    }
    account = await openAccount(ctx);
    const style = await styleFor(ctx, { json, theme: account.cli.theme });
    const server = {
      indexedQuery: sub === "recent",
      ...(values.server ? { server: values.server } : {}),
      ...(values["include-private"] ? { includePrivate: true } : {}),
    };
    backend = await openBackend(
      ctx,
      account,
      confirmed
        ? { ...server, purpose: "delete", confirmed, ...(values.purge ? { purge: true } : {}) }
        : { ...server, purpose: values.owner ? "read_others" : "read" },
    );
    switch (sub) {
      case "ls":
      case "list":
        return await ls(ctx, json, backend, values, style);
      case "recent":
        return await recent(ctx, json, backend, values);
      case "read":
        return await read(ctx, json, backend, named as SessionRef, values);
      case "show":
        return await show(ctx, json, backend, ref as NonNullable<typeof ref>, values, style);
      case "export":
        return await exportTrace(ctx, json, backend, ref as NonNullable<typeof ref>, values);
      case "rm":
        return await rm(ctx, json, backend, ref as NonNullable<typeof ref>, values, style);
      default:
        return await visibility(
          ctx,
          json,
          backend,
          ref as NonNullable<typeof ref>,
          ref?.rest[0],
          values,
          style,
        );
    }
  } catch (err) {
    if (err instanceof UsageError) return helpOrUsageError(ctx, json, err.message, USAGE);
    return failWith(ctx, json, err);
  } finally {
    await backend?.close();
  }
}
