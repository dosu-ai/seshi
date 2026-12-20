import { readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  acquireUploaderLock,
  ambiguousRoot,
  appendLog,
  appendSpool,
  backfillSkips,
  captureRules,
  clearUploadScope,
  climbsAfterName,
  type Decision,
  decide,
  denialOf,
  foldersOf,
  forgetBackfillsGone,
  freeze,
  historyFacts,
  historyGap,
  identifySafely,
  isIn,
  keepHistory,
  keepPlaces,
  markExcluded,
  noteDenial,
  placeKeys,
  placesAgreeing,
  readHead,
  readSpool,
  readState,
  recordBackfillSkip,
  recordedOutside,
  resolveLabels,
  type ScanCache,
  type SessionState,
  StateUnreadable,
  sendLimit,
  sessionHistory,
  sessionKey,
  sessionToggle,
  sessionWord,
  sweepAgent,
  takeHookEntries,
  updateState,
  withFound,
} from "@seshi/capture";
import { parseDuration, parseTime } from "@seshi/config";
import type { CaptureAgent, TranscriptInfo } from "@seshi/kit";
import { allCaptureAgents } from "../capture-agents";
import { captureRuntime } from "../capture-runtime";
import { EXIT } from "../cli/exit";
import { failWith } from "../cli/failures";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { printable, styleFor } from "../cli/style";
import { pathsOf } from "./capture-host";
import type { CommandContext } from "./index";
import { sendInBatches } from "./passes";

const USAGE = [
  "usage: seshi upload <path>… [--agent <agent>] [--in <folder>] [--private] [--json]",
  "       seshi upload (--since <age|time> | --all) [--agent <agent>] [--in <folder>] [--limit <n>] [--private] [--dry-run] [--json]",
  "",
  "  --all       every past session of the installed agents, however old (no date range)",
  "  --dry-run   count what would be sent (sessions, repos, dates); reads transcripts here, sends nothing",
  "  --in        only sessions in this folder or below it",
  "  --limit     send only the <n> most recently active sessions not yet stored",
  "  --private   store the sessions it adds owner-only (seshi share makes one visible later)",
  "  Ctrl-C      stops after the sessions being sent; the ones not sent yet are forgotten",
].join("\n");

const WAIT_MS = 120_000;

/** The exit code of an upload Ctrl-C cut short (128 + SIGINT, as a shell reports it). */
export const CANCELLED_EXIT = 130;

/** How many sessions one foreground step sends before it reports progress and checks for a
 * cancel: small enough that Ctrl-C stops soon, large enough to keep passes few. */
export const BATCH = 10;

export function transcriptsUnder(path: string, depth = 8): string[] {
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(path);
  } catch {
    return [];
  }
  if (stat.isFile()) return [path];
  if (!stat.isDirectory() || depth === 0) return [];
  const out: string[] = [];
  for (const name of readdirSync(path).sort()) {
    if (name.startsWith(".")) continue;
    const full = join(path, name);
    let entry: ReturnType<typeof statSync>;
    try {
      entry = statSync(full);
    } catch {
      continue;
    }
    if (entry.isDirectory()) out.push(...transcriptsUnder(full, depth - 1));
    else if (/\.jsonl?$/.test(name)) out.push(full);
  }
  return out;
}

interface Candidate {
  path: string;
  agent: CaptureAgent;
  info: TranscriptInfo;
  /** When the session was last active (its transcript's mtime), for `--limit` and the preview. */
  activeMs: number;
  /** For a session found in the agent's own store: writes it to `path`, once it is captured. */
  keep?: () => void;
  /** Named on the command line: `--in` says why it leaves one out, as it doesn't for a find. */
  named?: true;
}

export interface Outcome {
  path: string;
  key?: string;
  result: string;
  reason?: string;
}

/** What `--dry-run` found: what a real run would send, before anything is read into state. */
export interface UploadPreview {
  /** Sessions the run would send: the rules let them through and they are not stored yet. */
  sessions: number;
  /** Of the sessions found, those left out by `--limit` (the least recently active). */
  over_limit: number;
  /** Sessions already stored: a real run sends only what they grew by. */
  already_stored: number;
  /** Repositories (or folders) of the sessions it would send, most sessions first. */
  repos: { name: string; sessions: number }[];
  agents: Record<string, number>;
  /** When the oldest and newest of them were last active. */
  from?: string;
  to?: string;
}

export interface UploadOptions {
  agents: CaptureAgent[];
  positionals: string[];
  sinceMs: number | undefined;
  /** `--since` as a time: sessions that started at or after it. */
  sinceAt?: number;
  /** Every past session of the agents, however old: `--all`, a backfill with no date range. */
  all?: boolean;
  /** New sessions are stored owner-only. */
  private?: boolean;
  /** Only sessions in this folder or below it (`--in`), as given: `~` and a relative path are
   * resolved here. */
  in?: string;
  limit?: number;
  dryRun?: boolean;
  /** Aborted: stop after the sessions being sent, and forget the ones this run added but did
   * not send. */
  signal?: AbortSignal;
  /** Progress lines on stderr. */
  progress?: boolean;
}

export interface UploadReport {
  code: number;
  outcomes: Outcome[];
  preview?: UploadPreview;
  /** Sessions `--limit` left out of a real run. */
  overLimit?: number;
  /** The run was cancelled: how many of the sessions it added it forgot unsent. */
  /** `skipped`: sessions an earlier backfill skipped, left to a later run again. */
  cancelled?: { forgotten: number; skipped?: number };
  signIn?: string;
  held?: string;
}

/** Run `step` with Ctrl-C turned into a cancel: the first stops the upload after the sessions
 * being sent (`signal`), a second quits at once. */
export async function withInterrupt<T>(
  ctx: CommandContext,
  quiet: boolean,
  step: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const abort = new AbortController();
  const onSigint = () => {
    // A second Ctrl-C quits now: the uploader lock it held goes stale and is taken over (no
    // beat), and what it queued is sent by the background uploader.
    if (abort.signal.aborted) process.exit(CANCELLED_EXIT);
    abort.abort();
    if (!quiet) {
      ctx.stderr(
        "seshi: stopping after the sessions being sent now (Ctrl-C again quits at once; what is queued is then sent in the background)",
      );
    }
  };
  process.on("SIGINT", onSigint);
  try {
    return await step(abort.signal);
  } finally {
    process.off("SIGINT", onSigint);
  }
}

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  let values: {
    agent?: string;
    since?: string;
    all?: boolean;
    limit?: string;
    private?: boolean;
    in?: string;
    "dry-run"?: boolean;
  };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      options: {
        agent: { type: "string" },
        since: { type: "string" },
        all: { type: "boolean" },
        limit: { type: "string" },
        private: { type: "boolean" },
        in: { type: "string" },
        "dry-run": { type: "boolean" },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  if (values.all && values.since !== undefined) {
    return helpOrUsageError(ctx, json, "give --since or --all, not both", USAGE);
  }
  if (positionals.length === 0 && values.since === undefined && !values.all) {
    return helpOrUsageError(
      ctx,
      json,
      "name a transcript or a folder, or --since <age|time>, or --all",
      USAGE,
    );
  }
  // An age (7d), or a time: what a CI job passes, as it started.
  const sinceMs = values.since === undefined ? undefined : parseDuration(values.since);
  const sinceAt =
    values.since === undefined || sinceMs !== undefined ? undefined : parseTime(values.since);
  if (values.since !== undefined && sinceMs === undefined && sinceAt === undefined) {
    return helpOrUsageError(
      ctx,
      json,
      `--since takes an age (7d, 30d), a date (2026-11-01) or a time with its offset (2026-11-01T10:00:00Z), not '${values.since}'`,
      USAGE,
    );
  }
  if (values.in !== undefined && ambiguousRoot(values.in)) {
    return helpOrUsageError(
      ctx,
      json,
      "--in needs a nonempty folder with no trailing literal backslash",
      USAGE,
    );
  }
  if (values.in !== undefined && climbsAfterName(values.in, process.platform)) {
    return helpOrUsageError(
      ctx,
      json,
      `--in takes a folder with no '..' after a folder name, not '${values.in}'`,
      USAGE,
    );
  }
  let limit: number | undefined;
  if (values.limit !== undefined) {
    limit = /^\d+$/.test(values.limit) ? Number(values.limit) : Number.NaN;
    if (!(limit >= 1)) {
      return helpOrUsageError(
        ctx,
        json,
        `--limit takes a number of sessions, 1 or more, not '${values.limit}'`,
        USAGE,
      );
    }
  }
  let agents = await allCaptureAgents();
  if (values.agent !== undefined) {
    agents = agents.filter((a) => a.name === values.agent);
    if (agents.length === 0) {
      return helpOrUsageError(ctx, json, `seshi does not capture '${values.agent}'`, USAGE);
    }
  }
  const options: UploadOptions = {
    agents,
    positionals,
    sinceMs,
    ...(sinceAt !== undefined ? { sinceAt } : {}),
    ...(values.all ? { all: true } : {}),
    ...(values.private ? { private: true } : {}),
    ...(values.in !== undefined ? { in: values.in } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(values["dry-run"] ? { dryRun: true } : {}),
    progress: !json,
  };
  const report = values["dry-run"]
    ? await collect(ctx, json, options)
    : await withInterrupt(ctx, json, (signal) => collect(ctx, json, { ...options, signal }));
  if (typeof report === "number") return report;
  const style = await styleFor(ctx, { json });
  if (report.preview) {
    const preview = report.preview;
    emit(ctx, json, { dry_run: true, preview, sessions: report.outcomes }, () =>
      previewLines(preview, report.outcomes, style),
    );
    return report.code;
  }
  emitReport(ctx, json, report, style);
  return report.code;
}

/** Everything `seshi upload` does but print: the preview of a dry run, or what was sent. A
 * failure it already reported comes back as its exit code. */
export async function collect(
  ctx: CommandContext,
  json: boolean,
  options: UploadOptions,
): Promise<UploadReport | number> {
  const { host, paths } = pathsOf(ctx);
  const log = (line: string) => appendLog(paths.log, `upload: ${line}`);
  try {
    const runtime = await captureRuntime(ctx, { log });
    try {
      return await upload(ctx, { ...options, runtime, host, paths });
    } finally {
      await runtime.close();
    }
  } catch (err) {
    if (err instanceof StateUnreadable) return fail(ctx, json, EXIT.config, "state", err.message);
    return failWith(ctx, json, err);
  }
}

/** Lines for a dry run: what a real run would send. */
export function previewLines(
  preview: UploadPreview,
  outcomes: readonly Outcome[],
  style: Awaited<ReturnType<typeof styleFor>>,
): string[] {
  const skipped = outcomes.filter((o) => o.result === "skipped").length;
  const day = (iso: string) => iso.slice(0, 10);
  const repos = preview.repos
    .slice(0, 5)
    .map((r) => `${printable(r.name)} (${r.sessions})`)
    .join(", ");
  const more = preview.repos.length > 5 ? `, and ${preview.repos.length - 5} more` : "";
  return [
    preview.sessions === 0
      ? `${style.status("Nothing to send", "success")}: no past sessions found that are not stored already`
      : `${style.status("Would send", "progress")} ${preview.sessions} session${preview.sessions === 1 ? "" : "s"}${preview.from && preview.to ? `, last active ${day(preview.from)} to ${day(preview.to)}` : ""}`,
    ...(repos ? [`  repos:   ${repos}${more}`] : []),
    ...(Object.keys(preview.agents).length > 0
      ? [
          `  agents:  ${Object.entries(preview.agents)
            .map(([a, n]) => `${a} (${n})`)
            .join(", ")}`,
        ]
      : []),
    ...(preview.over_limit > 0
      ? [`  left out by --limit: ${preview.over_limit} less recently active`]
      : []),
    ...(preview.already_stored > 0 ? [`  already stored: ${preview.already_stored}`] : []),
    ...(skipped > 0 ? [`  skipped by your capture rules or unreadable: ${skipped}`] : []),
  ];
}

function emitReport(
  ctx: CommandContext,
  json: boolean,
  report: UploadReport,
  style: Awaited<ReturnType<typeof styleFor>>,
): void {
  const { outcomes, signIn, held } = report;
  const collected = outcomes.filter((o) => o.result === "uploaded").length;
  emit(
    ctx,
    json,
    {
      sessions: outcomes,
      ...(report.overLimit ? { over_limit: report.overLimit } : {}),
      ...(report.cancelled
        ? {
            cancelled: true,
            forgotten: report.cancelled.forgotten,
            ...(report.cancelled.skipped ? { skipped_again: report.cancelled.skipped } : {}),
          }
        : {}),
      ...(signIn ? { sign_in: signIn, held: held as string } : {}),
    },
    () => [
      ...(outcomes.length === 0
        ? [`${style.status("All done", "success")}: nothing to upload`]
        : []),
      ...outcomes.map((o) => {
        const role =
          o.result === "uploaded" || o.result === "up to date"
            ? "success"
            : o.result === "skipped" || o.result === "cancelled"
              ? "warn"
              : o.result.startsWith("refused")
                ? "error"
                : "progress";
        return `${style.status(o.result, role)} ${printable(o.key ?? o.path)}${o.reason ? `: ${printable(o.reason)}` : ""}`;
      }),
      ...(signIn
        ? signIn
            .split("\n")
            .map((line, i) =>
              i === 0
                ? `${style.status(held as string, "warn")}: ${printable(line)}`
                : printable(line),
            )
        : []),
      ...(collected > 0
        ? [
            `${style.status("Collected", "success")} ${collected} session${collected === 1 ? "" : "s"}`,
          ]
        : []),
      ...(report.overLimit
        ? [`Left out ${report.overLimit} less recently active (--limit); raise it to send them`]
        : []),
      ...(report.cancelled
        ? [
            `${style.status("Cancelled", "warn")}: ${report.cancelled.forgotten} session${report.cancelled.forgotten === 1 ? "" : "s"} not sent and forgotten${report.cancelled.skipped ? `, ${report.cancelled.skipped} previously skipped ${report.cancelled.skipped === 1 ? "session was" : "sessions were"} left for a later run` : ""}; what was sent stays`,
          ]
        : []),
    ],
  );
}

/** Why `--in` leaves out a transcript named on the command line. */
function outsideReason(
  session: SessionState,
  gap: NonNullable<ReturnType<typeof historyGap>>,
): string {
  const self = gap.member === session;
  if (!gap.refused) {
    return `${self ? "its parent session" : "a parent session's parent"} is not known, which --in needs`;
  }
  if (gap.member.cwd || gap.member.folders?.length) {
    return self ? "not only in the --in folder" : "a parent session worked outside the --in folder";
  }
  return `${self ? "" : "a parent session "}names no folder, which --in needs`;
}

async function upload(
  ctx: CommandContext,
  options: UploadOptions & {
    runtime: Awaited<ReturnType<typeof captureRuntime>>;
    host: ReturnType<typeof pathsOf>["host"];
    paths: ReturnType<typeof pathsOf>["paths"];
  },
): Promise<UploadReport> {
  const { agents, runtime, host, paths, signal } = options;
  const inFolders = options.in === undefined ? undefined : foldersOf(options.in, host.home);
  const dryRun = options.dryRun === true;
  const progress = options.progress === true;
  const now = new Date();
  const outcomes: Outcome[] = [];
  const candidates: Candidate[] = [];
  for (const given of options.positionals) {
    const files = transcriptsUnder(resolve(given));
    if (files.length === 0)
      outcomes.push({ path: given, result: "skipped", reason: "no transcript there" });
    for (const path of files) {
      const head = readHead(path);
      let found: Candidate | undefined;
      for (const agent of agents) {
        const info = identifySafely(agent, path, head);
        if (info) {
          const activeMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? now.getTime();
          found = { path, agent, info, activeMs, named: true };
          break;
        }
      }
      if (found) candidates.push(found);
      else
        outcomes.push({
          path,
          result: "skipped",
          reason: "not a transcript of an agent seshi captures",
        });
    }
  }
  // Session ids in each store `--all` read whole, to forget backfill records of chats gone from it.
  const inStore = new Map<string, Set<string>>();
  const skippedBefore = options.all ? backfillSkips(readState(paths)) : new Map<string, string>();
  if (options.all || options.sinceMs !== undefined || options.sinceAt !== undefined) {
    // `--all`: from the epoch, so every transcript the agents still keep, however old.
    const floor = options.all
      ? 0
      : (options.sinceAt ?? now.getTime() - (options.sinceMs as number));
    for (const agent of agents) {
      let read = true;
      const found = await sweepAgent(agent, host, floor, {
        onProblem: (problem) => {
          read = false;
          outcomes.push({ path: agent.name, result: "skipped", reason: problem });
        },
      });
      if (options.all && agent.stored && read) {
        inStore.set(agent.name, new Set(found.map((f) => f.info.session_id)));
      }
      for (const f of found)
        candidates.push({
          path: f.path,
          agent,
          info: f.info,
          activeMs: f.mtimeMs,
          ...(f.keep ? { keep: f.keep } : {}),
        });
    }
  }
  // Most recently active first, so `--limit` keeps the newest.
  candidates.sort((a, b) => b.activeMs - a.activeMs);

  const snapshot = await captureRules(host, paths);
  // Judged with what hooks queued too, which can be all that says where a session worked: under
  // SESHI_NO_UPLOADER=1 (CI) no uploader has taken it in yet. Read here, not taken: the uploader
  // still takes it in.
  const state = readState(paths);
  const names = new Set(agents.map((a) => a.name));
  const queued = readSpool(paths).items.map(({ entry }) => entry);
  // Known to the state itself, not only from the spool: a session only a hook queued is
  // recorded by this run like one it found.
  const onDisk = new Set(Object.keys(state.sessions));
  takeHookEntries(state, queued, (agent) => names.has(agent));
  const keys = new Map<string, string>();
  const additions: SessionState[] = [];
  // What candidates' histories learned of parents the state knows (a parent link read from a log).
  const parents = new Map<string, SessionState>();
  const stopped: { session: SessionState; offset: number }[] = [];
  // Judged sessions' folders, and new sessions a rule skipped: recorded so a later run holds
  // them once their repo is gone.
  const recorded = new Map<string, Record<string, string>>();
  const leftOut: SessionState[] = [];
  // Earlier backfill skips this run picks: a cancel puts back those it didn't send.
  const reopened = new Map<string, string>();
  // Known sessions' decisions and readings, for `noteDenial`.
  const decided = new Map<string, { decision: Decision; places?: Record<string, string> }>();
  // Known sessions the exclude list skipped: kept out for good, as the uploader would.
  const excluded = new Map<string, Parameters<typeof markExcluded>[1] & { reason: string }>();
  const seen = new Set<string>();
  let overLimit = 0;
  let alreadyStored = 0;
  let toSend = 0;
  const repos = new Map<string, number>();
  const agentCounts: Record<string, number> = {};
  let fromMs: number | undefined;
  let toMs: number | undefined;
  const scans: ScanCache = new Map();
  for (const { path, agent, info, activeMs, keep, named } of candidates) {
    const key = sessionKey(agent.name, info.session_id);
    if (seen.has(key)) continue;
    seen.add(key);
    const known = state.sessions[key];
    // Under `--in`, a folder the state already records outside it settles one found (not named)
    // before any log is read: reading them only adds folders.
    if (inFolders && !named && known && recordedOutside(state, known, inFolders, host.platform)) {
      continue;
    }
    // Judged by its whole history, as the uploader judges it: the folder its transcript says it
    // is in now, every one it was in, and its parents', read from their logs if need be.
    const history = sessionHistory(
      agent,
      host,
      state,
      // What the find says (OpenCode's database for a session with no log to read) fills what
      // the state's entry lacks.
      known
        ? withFound(known, info)
        : {
            agent: agent.name,
            session_id: info.session_id,
            ...(info.cwd ? { cwd: info.cwd } : {}),
            // Every workspace it mounted (an Antigravity conversation's), judged with its folder.
            ...(info.folders?.length ? { folders: info.folders } : {}),
            ...(info.parent_session_id ? { parent_session_id: info.parent_session_id } : {}),
            first_seen: now.toISOString(),
          },
      keep ? undefined : path,
      scans,
    );
    // Under `--in`, one found that can't be read isn't even listed: in CI it may be someone else's.
    if (history.unreadable) {
      if (!inFolders || named) {
        outcomes.push({ path, key, result: "skipped", reason: "could not be read; try again" });
      }
      continue;
    }
    // A session that names no folder (Grok Build's, which no hook saw) is never in it.
    const gap =
      inFolders &&
      historyGap(history.state, history.session, (s) => isIn(s, inFolders, host.platform));
    if (gap) {
      if (named)
        outcomes.push({
          path,
          key,
          result: "skipped",
          reason: outsideReason(history.session, gap),
        });
      continue;
    }
    if (!dryRun) for (const [parent, found] of history.parents) parents.set(parent, found);
    const cwd = history.session.cwd;
    const { read, ...facts } = historyFacts(agent, history, now);
    const place = facts.place;
    const places = placeKeys(read);
    if (!dryRun && places) recorded.set(key, places);
    const input = {
      rules: snapshot.rules,
      ...(snapshot.error ? { rulesError: snapshot.error } : {}),
      ...facts,
      ...(info.started_at ? { started: info.started_at } : {}),
    };
    const decision = decide(input, host.platform);
    if (!dryRun && known) decided.set(key, { decision, ...(places ? { places } : {}) });
    if (!decision.capture) {
      outcomes.push({ path, key, result: "skipped", reason: decision.reason });
      if (!dryRun && decision.frozen !== undefined && !known?.frozen) {
        stopped.push({
          offset: decision.frozen,
          session: {
            agent: agent.name,
            session_id: info.session_id,
            path,
            ...learned(history.session),
            first_seen: now.toISOString(),
            last_seen: now.toISOString(),
          },
        });
      }
      if (!dryRun && known && decision.excluded) {
        excluded.set(key, { ...decision.excluded, reason: decision.reason });
      }
      // Recorded with this run's flags and left to a later run (`backfill_skipped`).
      if (
        !dryRun &&
        !onDisk.has(key) &&
        decision.frozen === undefined &&
        // One only a queued hook knows: what that hook read of its folders is recorded with it.
        (places || decision.excluded || known)
      ) {
        const at = now.toISOString();
        const denial = denialOf(decision, places);
        const session: SessionState = {
          agent: agent.name,
          session_id: info.session_id,
          ...(keep ? {} : { path }),
          ...learned(history.session),
          first_seen: at,
          last_seen: at,
          left_out: at,
          backfill_skipped: at,
          ...(denial ? { denied: denial } : {}),
          ...(options.private ? { visibility: "owner" as const } : {}),
        };
        if (decision.excluded) markExcluded(session, decision.excluded, decision.reason, at);
        leftOut.push(session);
      }
      continue;
    }
    const isNew = !known?.stored;
    if (isNew && options.limit !== undefined && toSend >= options.limit) {
      overLimit++;
      continue;
    }
    if (!dryRun && keep) {
      try {
        keep();
      } catch (err) {
        outcomes.push({ path, key, result: "skipped", reason: (err as Error).message });
        // Another copy of the same session (later in the list) may still be kept.
        seen.delete(key);
        continue;
      }
    }
    // Counted once kept, so `--limit` slots go to sessions that are sent. A dry run calls no
    // `keep`: its count is an upper bound.
    if (!isNew) {
      alreadyStored++;
    } else {
      toSend++;
      const repo = place.repo?.name ?? (cwd ? basename(cwd) : "(no folder)");
      repos.set(repo, (repos.get(repo) ?? 0) + 1);
      agentCounts[agent.name] = (agentCounts[agent.name] ?? 0) + 1;
      fromMs = Math.min(fromMs ?? activeMs, activeMs);
      toMs = Math.max(toMs ?? activeMs, activeMs);
    }
    if (dryRun) continue;
    keys.set(key, path);
    if (known?.backfill_skipped !== undefined) reopened.set(key, known.backfill_skipped);
    // A session no hook saw: its labels come from this environment and the folder its
    // transcript names. A session already known keeps the ones it has.
    let labels: Record<string, string> | undefined;
    if (known?.labels === undefined) {
      const resolved = resolveLabels(snapshot.labels, place, host.env, host.platform);
      for (const problem of resolved.problems) {
        appendLog(paths.log, `upload: labels: left out ${problem}`);
      }
      labels = resolved.labels;
    }
    additions.push({
      agent: agent.name,
      session_id: info.session_id,
      path,
      ...(labels ? { labels } : {}),
      // A known session not stored yet (a hook saw it) goes private too: nothing of it is out.
      ...(options.private && !known?.stored && !known?.sent
        ? { visibility: "owner" as const }
        : {}),
      ...learned(history.session),
      first_seen: now.toISOString(),
      last_seen: now.toISOString(),
    });
  }

  if (dryRun) {
    return {
      code: EXIT.ok,
      outcomes,
      preview: {
        sessions: toSend,
        over_limit: overLimit,
        already_stored: alreadyStored,
        repos: [...repos]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([name, sessions]) => ({ name, sessions })),
        agents: agentCounts,
        ...(fromMs !== undefined ? { from: new Date(fromMs).toISOString() } : {}),
        ...(toMs !== undefined ? { to: new Date(toMs).toISOString() } : {}),
      },
    };
  }

  /** The sessions this run brought into the state: a cancel forgets those not sent. */
  const added = new Set([...keys.keys()].filter((key) => !state.sessions[key]));
  await updateState(paths, (st) => {
    for (const { session: seen, offset } of stopped) {
      const key = sessionKey(seen.agent, seen.session_id);
      const session = st.sessions[key] ?? seen;
      freeze(session, now.toISOString(), offset);
      st.sessions[key] = session;
    }
    for (const [key, found] of parents) {
      const session = st.sessions[key];
      if (session) keepHistory(session, found);
    }
    for (const session of leftOut) recordBackfillSkip(st, session);
    for (const addition of additions) {
      const key = sessionKey(addition.agent, addition.session_id);
      const session = st.sessions[key] ?? addition;
      // Store the scope atomically with a new backfill. Another uploader may
      // already hold the lock and process it before this command gets a turn.
      // Existing live capture stays independent, unless it was held back (an
      // error, a backoff or a hold this run lifts below): what --in frees, the
      // background uploader may send only within --in. A later manual upload can
      // explicitly select a new scope or lift the original restriction.
      const heldBack =
        session.error !== undefined ||
        session.next_attempt_at !== undefined ||
        session.held_at_size !== undefined;
      if (
        !st.sessions[key] ||
        session.upload_folders !== undefined ||
        (inFolders !== undefined && heldBack)
      ) {
        clearUploadScope(session);
        if (inFolders) {
          session.upload_folders = inFolders;
          session.upload_scoped_at = now.toISOString();
        }
      }
      session.path = addition.path;
      if (session.labels === undefined && addition.labels) session.labels = addition.labels;
      if (addition.visibility && !session.stored && !session.sent) {
        session.visibility = addition.visibility;
      }
      keepHistory(session, addition);
      delete session.backfill_skipped;
      delete session.error;
      delete session.next_attempt_at;
      delete session.failures;
      delete session.held_at_size;
      st.sessions[key] = session;
    }
    // A hook's record still in the spool came first: the repo it names for a folder is the one
    // to compare with, not this run's reading (the uploader takes the spool only later).
    for (const { entry } of readSpool(paths).items) {
      if (entry.kind !== "capture" && entry.kind !== "seen" && entry.kind !== "paused") continue;
      const session = st.sessions[sessionKey(entry.agent, entry.session_id)];
      if (session) keepPlaces(session, placesAgreeing(st, session, entry.places));
    }
    for (const [key, places] of recorded) {
      const session = st.sessions[key];
      if (session) keepPlaces(session, places);
    }
    for (const [key, { decision, places }] of decided) {
      const session = st.sessions[key];
      if (session) noteDenial(session, decision, places);
    }
    for (const [key, { reason, ...entry }] of excluded) {
      const session = st.sessions[key];
      if (session) markExcluded(session, entry, reason, now.toISOString());
    }
    forgetBackfillsGone(st, skippedBefore, inStore);
  });

  // Cancelled: the sessions this run added that no uploader has started on leave the state, so
  // the background uploader does not send them later. A session gets its retraction secret
  // just before its first upload, so one without a secret was never sent, nor is being sent.
  // Run while this command holds the uploader lock, when it does.
  let cancelled: UploadReport["cancelled"];
  const forgetUnsent = async () => {
    if (!signal?.aborted || cancelled) return;
    const forgotten = new Set<string>();
    const leftAgain = new Set<string>();
    await updateState(paths, (st) => {
      for (const key of added) {
        const s = st.sessions[key];
        if (s && !s.secret && !s.sent && !s.stored) {
          delete st.sessions[key];
          forgotten.add(key);
        }
      }
      for (const [key, at] of reopened) {
        const s = st.sessions[key];
        if (s && !s.secret && !s.sent && !s.stored && s.backfill_skipped === undefined) {
          s.backfill_skipped = at;
          leftAgain.add(key);
        }
      }
      return forgotten.size + leftAgain.size > 0;
    });
    cancelled = {
      forgotten: forgotten.size,
      ...(leftAgain.size > 0 ? { skipped: leftAgain.size } : {}),
    };
    for (const key of [...forgotten, ...leftAgain]) {
      outcomes.push({ path: keys.get(key) as string, key, result: "cancelled" });
      keys.delete(key);
    }
  };

  let signIn: string | undefined;
  if (keys.size > 0) {
    const all = [...keys.keys()];
    const lock = acquireUploaderLock(paths);
    if (lock) {
      try {
        // Progress on stderr: a backfill of many sessions takes minutes, more when the server
        // is busy, and the list of outcomes only comes at the end. Sent in batches, most
        // recently active first, so a cancel stops soon and keeps the newest.
        let lastLine = 0;
        if (progress && all.length > 1) ctx.stderr(`seshi: uploading ${all.length} sessions…`);
        const sent = await sendInBatches(runtime.uploader, lock, all, {
          batch: BATCH,
          ...(signal ? { signal } : {}),
          // Again as it sends: an agent still running may have moved out since.
          ...(inFolders ? { admits: (s) => isIn(s, inFolders, host.platform) } : {}),
          onPass: (pass, sentSoFar) => {
            if (!progress || pass.busyMs === undefined || Date.now() - lastLine < 10_000) return;
            lastLine = Date.now();
            ctx.stderr(
              `seshi: the server is busy; ${sentSoFar} sent so far, trying again in ${Math.ceil(pass.busyMs / 1000)}s`,
            );
          },
          onBatch: (done) => {
            if (progress && all.length > BATCH && done < all.length) {
              ctx.stderr(`seshi: ${done} of ${all.length} sessions done (Ctrl-C to stop)`);
            }
          },
        });
        signIn = sent.signIn;
        if (sent.gaveUp && progress) {
          ctx.stderr(
            `seshi: the server stayed busy; ${sent.sent} sent, the rest is left to the background uploader`,
          );
        }
        await forgetUnsent();
      } finally {
        lock.release();
      }
    } else {
      appendSpool(paths, { v: 1, kind: "wake", at: now.toISOString() });
      const deadline = Date.now() + WAIT_MS;
      while (Date.now() < deadline && !signal?.aborted) {
        const st = readState(paths);
        const settled = all.every((key) => {
          const s = st.sessions[key];
          if (!s?.path) return true;
          if (s.upload_blocked) return true;
          if (s.error || sessionToggle(st, s.agent, s) === "off") return true;
          const size = statSync(s.path, { throwIfNoEntry: false })?.size ?? 0;
          const limit = sendLimit(s, size);
          return s.stored ? (s.file_offset ?? 0) >= limit : limit === 0 || s.held_at_size === limit;
        });
        if (settled) break;
        await Bun.sleep(250);
      }
      signIn = readState(paths).problems?.sign_in?.message;
    }
  }
  await forgetUnsent();

  const after = readState(paths);
  const held = signIn ? (after.problems?.sign_in?.word ?? "sign in") : undefined;
  let refused = false;
  let unreachable = false;
  for (const [key, path] of keys) {
    const s = after.sessions[key];
    if (s?.upload_blocked) {
      outcomes.push({
        path,
        key,
        result: "skipped",
        reason: "held by upload --in, check the session and its parents",
      });
      continue;
    }
    const was = state.sessions[key];
    const sentNothing = was?.stored === true && s?.file_offset === was.file_offset;
    const word = !s ? "forgotten" : sessionWord(s);
    const result = word === "uploaded" && sentNothing ? "up to date" : word;
    if (s?.error?.permanent) refused = true;
    else if (s?.error) unreachable = true;
    outcomes.push({ path, key, result, ...(s?.error ? { reason: s.error.message } : {}) });
  }
  const code =
    held === "needs update" || held === "needs review key" || held === "bad shared settings"
      ? EXIT.config
      : signIn
        ? EXIT.auth
        : refused
          ? EXIT.failure
          : unreachable
            ? EXIT.unavailable
            : cancelled && cancelled.forgotten + (cancelled.skipped ?? 0) > 0
              ? CANCELLED_EXIT
              : EXIT.ok;
  return {
    code,
    outcomes,
    ...(overLimit > 0 ? { overLimit } : {}),
    ...(cancelled && cancelled.forgotten + (cancelled.skipped ?? 0) > 0 ? { cancelled } : {}),
    ...(signIn ? { signIn, held: held as string } : {}),
  };
}

/** What a session's history found of it, to keep in its state entry. */
function learned(session: SessionState): Partial<SessionState> {
  const { cwd, folders, folders_read, parent_session_id } = session;
  return {
    ...(cwd ? { cwd } : {}),
    ...(folders ? { folders } : {}),
    ...(folders_read ? { folders_read } : {}),
    ...(parent_session_id ? { parent_session_id } : {}),
    ...(session.parent_stand_in ? { parent_stand_in: true } : {}),
  };
}
