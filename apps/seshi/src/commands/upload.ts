import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  acquireUploaderLock,
  appendLog,
  appendSpool,
  captureRules,
  decide,
  freeze,
  identifySafely,
  otherFolders,
  placeOf,
  readHead,
  readState,
  resolveLabels,
  type SessionState,
  StateUnreadable,
  seenIn,
  sendLimit,
  sessionKey,
  sessionToggle,
  sessionWord,
  stateFacts,
  sweepAgent,
  updateState,
} from "@seshi/capture";
import { parseDuration } from "@seshi/config";
import type { CaptureAgent, TranscriptInfo } from "@seshi/kit";
import { allCaptureAgents } from "../capture-agents";
import { captureRuntime } from "../capture-runtime";
import { EXIT } from "../cli/exit";
import { failWith } from "../cli/failures";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { printable, styleFor } from "../cli/style";
import { pathsOf } from "./capture-host";
import type { CommandContext } from "./index";
import { passUntilSettled } from "./passes";

const USAGE = [
  "usage: seshi upload <path>… [--agent <agent>] [--json]",
  "       seshi upload --since <duration> [--agent <agent>] [--json]",
].join("\n");

const WAIT_MS = 120_000;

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
  /** For a session found in the agent's own store: writes it to `path`, once it is captured. */
  keep?: () => void;
}

interface Outcome {
  path: string;
  key?: string;
  result: string;
  reason?: string;
}

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  let values: { agent?: string; since?: string };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      options: { agent: { type: "string" }, since: { type: "string" } },
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  if (positionals.length === 0 && values.since === undefined) {
    return helpOrUsageError(
      ctx,
      json,
      "name a transcript or a folder, or --since <duration>",
      USAGE,
    );
  }
  const sinceMs = values.since === undefined ? undefined : parseDuration(values.since);
  if (values.since !== undefined && sinceMs === undefined) {
    return helpOrUsageError(
      ctx,
      json,
      `--since takes a duration (7d, 30d), not '${values.since}'`,
      USAGE,
    );
  }
  let agents = await allCaptureAgents();
  if (values.agent !== undefined) {
    agents = agents.filter((a) => a.name === values.agent);
    if (agents.length === 0) {
      return helpOrUsageError(ctx, json, `seshi does not capture '${values.agent}'`, USAGE);
    }
  }
  const { host, paths } = pathsOf(ctx);
  const log = (line: string) => appendLog(paths.log, `upload: ${line}`);
  try {
    const runtime = await captureRuntime(ctx, { log });
    try {
      return await upload(ctx, json, { agents, positionals, sinceMs, runtime, host, paths });
    } finally {
      await runtime.close();
    }
  } catch (err) {
    if (err instanceof StateUnreadable) return fail(ctx, json, EXIT.config, "state", err.message);
    return failWith(ctx, json, err);
  }
}

async function upload(
  ctx: CommandContext,
  json: boolean,
  options: {
    agents: CaptureAgent[];
    positionals: string[];
    sinceMs: number | undefined;
    runtime: Awaited<ReturnType<typeof captureRuntime>>;
    host: ReturnType<typeof pathsOf>["host"];
    paths: ReturnType<typeof pathsOf>["paths"];
  },
): Promise<number> {
  const { agents, runtime, host, paths } = options;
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
          found = { path, agent, info };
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
  if (options.sinceMs !== undefined) {
    const floor = now.getTime() - options.sinceMs;
    for (const agent of agents) {
      const found = await sweepAgent(agent, host, floor, {
        onProblem: (problem) =>
          outcomes.push({ path: agent.name, result: "skipped", reason: problem }),
      });
      for (const f of found)
        candidates.push({ path: f.path, agent, info: f.info, ...(f.keep ? { keep: f.keep } : {}) });
    }
  }

  const snapshot = await captureRules(host, paths);
  const state = readState(paths);
  const keys = new Map<string, string>();
  const additions: SessionState[] = [];
  const stopped: { session: SessionState; offset: number }[] = [];
  for (const { path, agent, info, keep } of candidates) {
    const key = sessionKey(agent.name, info.session_id);
    if (keys.has(key)) continue;
    const known = state.sessions[key];
    const cwd = info.cwd ?? known?.cwd;
    const place = placeOf(cwd);
    const decision = decide(
      {
        rules: snapshot.rules,
        ...(snapshot.error ? { rulesError: snapshot.error } : {}),
        place,
        ...stateFacts(state, agent.name, known, now, info.parent_session_id),
        ...(info.started_at ? { started: info.started_at } : {}),
        seen: otherFolders(state, agent.name, known, cwd, info.parent_session_id).map(placeOf),
      },
      host.platform,
    );
    if (!decision.capture) {
      outcomes.push({ path, key, result: "skipped", reason: decision.reason });
      if (decision.frozen !== undefined && !known?.frozen) {
        stopped.push({
          offset: decision.frozen,
          session: {
            agent: agent.name,
            session_id: info.session_id,
            path,
            ...(info.cwd ? { cwd: info.cwd } : {}),
            ...(info.parent_session_id ? { parent_session_id: info.parent_session_id } : {}),
            first_seen: now.toISOString(),
            last_seen: now.toISOString(),
          },
        });
      }
      continue;
    }
    if (keep) {
      try {
        keep();
      } catch (err) {
        outcomes.push({ path, key, result: "skipped", reason: (err as Error).message });
        continue;
      }
    }
    keys.set(key, path);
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
      ...(info.cwd ? { cwd: info.cwd } : {}),
      ...(info.parent_session_id ? { parent_session_id: info.parent_session_id } : {}),
      first_seen: now.toISOString(),
      last_seen: now.toISOString(),
    });
  }
  await updateState(paths, (st) => {
    for (const { session: seen, offset } of stopped) {
      const key = sessionKey(seen.agent, seen.session_id);
      const session = st.sessions[key] ?? seen;
      freeze(session, now.toISOString(), offset);
      st.sessions[key] = session;
    }
    for (const addition of additions) {
      const key = sessionKey(addition.agent, addition.session_id);
      const session = st.sessions[key] ?? addition;
      session.path = addition.path;
      if (session.labels === undefined && addition.labels) session.labels = addition.labels;
      if (addition.cwd) seenIn(session, addition.cwd);
      delete session.error;
      delete session.next_attempt_at;
      delete session.failures;
      delete session.held_at_size;
      st.sessions[key] = session;
    }
  });

  let signIn: string | undefined;
  if (keys.size > 0) {
    const only = new Set(keys.keys());
    const lock = acquireUploaderLock(paths);
    if (lock) {
      try {
        // Progress on stderr: a backfill of many sessions takes minutes, more when the server
        // is busy, and the list of outcomes only comes at the end.
        let sent = 0;
        let lastLine = 0;
        if (!json && only.size > 1) ctx.stderr(`seshi: uploading ${only.size} sessions…`);
        signIn = await passUntilSettled(runtime.uploader, lock, only, {
          onPass: (pass) => {
            sent += pass.uploaded;
            if (json || pass.busyMs === undefined || Date.now() - lastLine < 10_000) return;
            lastLine = Date.now();
            ctx.stderr(
              `seshi: the server is busy; ${sent} sent so far, trying again in ${Math.ceil(pass.busyMs / 1000)}s`,
            );
          },
        });
      } finally {
        lock.release();
      }
    } else {
      appendSpool(paths, { v: 1, kind: "wake", at: now.toISOString() });
      const deadline = Date.now() + WAIT_MS;
      while (Date.now() < deadline) {
        const st = readState(paths);
        const settled = [...only].every((key) => {
          const s = st.sessions[key];
          if (!s?.path) return true;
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

  const after = readState(paths);
  const held = signIn ? (after.problems?.sign_in?.word ?? "sign in") : undefined;
  let refused = false;
  let unreachable = false;
  for (const [key, path] of keys) {
    const s = after.sessions[key];
    const was = state.sessions[key];
    const sentNothing = was?.stored === true && s?.file_offset === was.file_offset;
    const word = !s ? "forgotten" : sessionWord(s);
    const result = word === "uploaded" && sentNothing ? "up to date" : word;
    if (s?.error?.permanent) refused = true;
    else if (s?.error) unreachable = true;
    outcomes.push({ path, key, result, ...(s?.error ? { reason: s.error.message } : {}) });
  }
  const style = await styleFor(ctx, { json });
  const collected = outcomes.filter((o) => o.result === "uploaded").length;
  emit(
    ctx,
    json,
    { sessions: outcomes, ...(signIn ? { sign_in: signIn, held: held as string } : {}) },
    () => [
      ...(outcomes.length === 0
        ? [`${style.status("All done", "success")}: nothing to upload`]
        : []),
      ...outcomes.map((o) => {
        const role =
          o.result === "uploaded" || o.result === "up to date"
            ? "success"
            : o.result === "skipped"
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
    ],
  );
  if (held === "needs update" || held === "needs review key" || held === "bad shared settings") {
    return EXIT.config;
  }
  if (signIn) return EXIT.auth;
  if (refused) return EXIT.failure;
  if (unreachable) return EXIT.unavailable;
  return EXIT.ok;
}
