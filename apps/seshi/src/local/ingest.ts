import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { forScan, identifySafely, readHead } from "@seshi/capture";
import type { CaptureAgent } from "@seshi/kit";
import type { Upload } from "@seshi/model";
import { allCaptureAgents } from "../capture-agents";
import type { CommandContext } from "../commands/index";
import {
  acquireInstanceLock,
  activeRuntime,
  assertSandboxPathsSafe,
  pathWithin,
  readLocalCredentials,
  readLocalMeta,
  type SandboxLayout,
} from "./sandbox";
import { generateSeedSessions, type SeedOptions } from "./seed";
import { openLocalInstance } from "./server";

export interface PushItem {
  path: string;
  format: string;
  encoding: "jsonl" | "json";
  session_id: string;
}

export interface PushOutcome {
  path?: string;
  session_id: string;
  format: string;
  status: "stored" | "filtered" | "skipped" | "failed";
  reason?: string;
}

export interface PushSummary {
  stored: number;
  filtered: number;
  skipped: number;
  failed: number;
  total: number;
  duration_ms: number;
  index_wait?: "ok" | "timeout";
  outcomes: PushOutcome[];
}

export function collectRegularTranscripts(inputs: readonly string[]): {
  files: string[];
  skipped: PushOutcome[];
} {
  const files: string[] = [];
  const skipped: PushOutcome[] = [];

  const visit = (target: string, root: string, depth: number): void => {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(target);
    } catch (err) {
      skipped.push({
        path: target,
        session_id: "",
        format: "",
        status: "skipped",
        reason: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    if (st.isSymbolicLink()) {
      skipped.push({
        path: target,
        session_id: "",
        format: "",
        status: "skipped",
        reason: "refusing symlink",
      });
      return;
    }
    if (st.isFile()) {
      files.push(target);
      return;
    }
    if (!st.isDirectory()) {
      skipped.push({
        path: target,
        session_id: "",
        format: "",
        status: "skipped",
        reason: "not a regular file or directory",
      });
      return;
    }
    if (depth <= 0) return;
    let canonDir: string;
    try {
      canonDir = realpathSync(target);
    } catch {
      return;
    }
    if (!pathWithin(canonDir, root)) {
      skipped.push({
        path: target,
        session_id: "",
        format: "",
        status: "skipped",
        reason: "resolves outside input directory",
      });
      return;
    }
    for (const name of readdirSync(target).sort()) {
      if (name.startsWith(".")) continue;
      const full = join(target, name);
      let child: ReturnType<typeof lstatSync>;
      try {
        child = lstatSync(full);
      } catch {
        continue;
      }
      if (child.isSymbolicLink()) continue;
      if (child.isDirectory()) {
        visit(full, root, depth - 1);
      } else if (child.isFile() && /\.jsonl?$/.test(name)) {
        files.push(full);
      }
    }
  };

  for (const input of inputs) {
    const abs = resolve(input);
    let canonRoot = abs;
    try {
      canonRoot = realpathSync(abs);
    } catch {}
    visit(abs, canonRoot, 8);
  }
  return { files, skipped };
}

export async function postSessionHttp(
  apiUrl: string,
  token: string,
  owner: string,
  upload: Upload,
): Promise<{ status: "stored" | "filtered" | "failed"; reason?: string }> {
  const body = JSON.stringify(upload);
  for (let attempt = 0; attempt < 6; attempt++) {
    let res: Response;
    try {
      res = await fetch(`${apiUrl}/v1/sessions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-seshi-user": owner,
          "content-type": "application/json",
        },
        body,
      });
    } catch (err) {
      return { status: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
    if (res.status === 429 || res.status === 503) {
      const retryAfter = Number(res.headers.get("retry-after") ?? "1");
      await Bun.sleep(
        Math.min(5000, Math.max(100, (Number.isFinite(retryAfter) ? retryAfter : 1) * 1000)),
      );
      continue;
    }
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const parsed = (await res.json()) as { error?: { message?: string }; message?: string };
        msg = parsed.error?.message ?? parsed.message ?? msg;
      } catch {}
      return { status: "failed", reason: msg };
    }
    try {
      const parsed = (await res.json()) as { status?: string };
      return { status: parsed.status === "filtered" ? "filtered" : "stored" };
    } catch (err) {
      return {
        status: "failed",
        reason: `invalid server response: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { status: "failed", reason: "server stayed busy after retries" };
}

export async function waitForLocalIndex(
  apiUrl: string,
  token: string,
  afterMs: number,
  timeoutMs = 30_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    try {
      const res = await fetch(`${apiUrl}/v1/admin/jobs`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(Math.min(3_000, remaining)),
      });
      if (res.ok) {
        const doc = (await res.json()) as {
          jobs?: {
            name: string;
            last?: {
              last_started?: string;
              last_finished?: string;
              last_ok?: string;
              last_outcome?: string;
            };
          }[];
        };
        const search = doc.jobs?.find((j) => j.name === "search-index");
        const started = search?.last?.last_started
          ? Date.parse(search.last.last_started)
          : Number.NaN;
        const okAt = search?.last?.last_ok ? Date.parse(search.last.last_ok) : Number.NaN;
        if (
          Date.now() <= deadline &&
          Number.isFinite(started) &&
          started >= afterMs &&
          Number.isFinite(okAt) &&
          okAt >= started
        ) {
          return true;
        }
      }
    } catch {}
    const sleepMs = Math.min(200, deadline - Date.now());
    if (sleepMs <= 0) return false;
    await Bun.sleep(sleepMs);
  }
}

export interface IngestUploadItem {
  path?: string;
  session_id: string;
  format: string;
  load: () => Upload;
}

export async function ingestUploadsIntoSandbox(
  ctx: CommandContext,
  layout: SandboxLayout,
  uploads: readonly IngestUploadItem[],
  options: {
    owner?: string;
    concurrency?: number;
    wait?: boolean;
    progress?: boolean;
  } = {},
): Promise<PushSummary> {
  const t0 = performance.now();
  const meta = readLocalMeta(layout.metaFile);
  const owner = options.owner ?? meta?.owner ?? "local";
  const rt = activeRuntime(layout);
  const creds = readLocalCredentials(layout.credentialsFile);
  const outcomes: PushOutcome[] = [];
  let stored = 0;
  let filtered = 0;
  let failed = 0;
  let indexWait: "ok" | "timeout" | undefined;

  if (rt && creds) {
    if (owner !== creds.owner) {
      throw new Error(
        `--owner ${JSON.stringify(owner)} cannot override sandbox owner ${JSON.stringify(creds.owner)} while the sandbox is running; run \`seshi local down\` first or omit --owner`,
      );
    }
    const concurrency = Math.max(1, Math.min(16, options.concurrency ?? 8));
    let cursor = 0;
    let done = 0;
    const worker = async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= uploads.length) return;
        const item = uploads[idx] as IngestUploadItem;
        let res: { status: "stored" | "filtered" | "failed"; reason?: string };
        try {
          const upload = item.load();
          res = await postSessionHttp(rt.api_url, creds.api_token, owner, upload);
        } catch (err) {
          res = { status: "failed", reason: err instanceof Error ? err.message : String(err) };
        }
        if (res.status === "stored") stored++;
        else if (res.status === "filtered") filtered++;
        else failed++;
        outcomes.push({
          ...(item.path ? { path: item.path } : {}),
          session_id: item.session_id,
          format: item.format,
          status: res.status,
          ...(res.reason ? { reason: res.reason } : {}),
        });
        done++;
        if (
          options.progress &&
          uploads.length >= 25 &&
          (done % 50 === 0 || done === uploads.length)
        ) {
          ctx.stderr(`seshi local: ingested ${done} of ${uploads.length} sessions…`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, uploads.length) }, worker));

    if (options.wait && stored > 0) {
      const uploadedAt = Date.now();
      if (options.progress) ctx.stderr("seshi local: waiting for search index to catch up…");
      const caughtUp = await waitForLocalIndex(rt.api_url, creds.api_token, uploadedAt);
      indexWait = caughtUp ? "ok" : "timeout";
    }
  } else {
    const lock = acquireInstanceLock(layout);
    try {
      assertSandboxPathsSafe(layout);
      const opened = await openLocalInstance(ctx, layout, { port: meta?.port ?? 7300 });
      try {
        const sessions = opened.instance.localSessions(owner, "claimed");
        let done = 0;
        for (const item of uploads) {
          try {
            const upload = item.load();
            const res = await sessions.ingest(upload);
            const status = res.status === "filtered" ? "filtered" : "stored";
            if (status === "stored") stored++;
            else filtered++;
            outcomes.push({
              ...(item.path ? { path: item.path } : {}),
              session_id: item.session_id,
              format: item.format,
              status,
            });
          } catch (err) {
            failed++;
            outcomes.push({
              ...(item.path ? { path: item.path } : {}),
              session_id: item.session_id,
              format: item.format,
              status: "failed",
              reason: err instanceof Error ? err.message : String(err),
            });
          }
          done++;
          if (
            options.progress &&
            uploads.length >= 25 &&
            (done % 50 === 0 || done === uploads.length)
          ) {
            ctx.stderr(`seshi local: ingested ${done} of ${uploads.length} sessions…`);
          }
        }
        if (stored > 0 && opened.instance.search) {
          if (options.progress) ctx.stderr("seshi local: updating search index…");
          await opened.instance.search.catchUp();
          if (options.wait) indexWait = "ok";
        }
      } finally {
        await opened.instance.close(3000);
      }
    } finally {
      lock.release();
    }
  }

  return {
    stored,
    filtered,
    skipped: 0,
    failed,
    total: uploads.length,
    duration_ms: Math.round(performance.now() - t0),
    ...(indexWait !== undefined ? { index_wait: indexWait } : {}),
    outcomes,
  };
}

export async function pushFilesToSandbox(
  ctx: CommandContext,
  layout: SandboxLayout,
  inputs: readonly string[],
  options: {
    agent?: string;
    repo?: string;
    branch?: string;
    owner?: string;
    labels?: Record<string, string>;
    private?: boolean;
    dryRun?: boolean;
    wait?: boolean;
    progress?: boolean;
  } = {},
): Promise<PushSummary> {
  const t0 = performance.now();
  const allAgents: CaptureAgent[] = (await allCaptureAgents()).map(forScan);
  let agents = allAgents;
  if (options.agent !== undefined) {
    agents = allAgents.filter((a) => a.name === options.agent);
    if (agents.length === 0) {
      throw new Error(
        `unknown agent ${JSON.stringify(options.agent)} (available: ${allAgents.map((a) => a.name).join(", ")})`,
      );
    }
  }
  const { files, skipped } = collectRegularTranscripts(inputs);
  const prepared: IngestUploadItem[] = [];
  const outcomes: PushOutcome[] = [...skipped];

  for (const file of files) {
    const head = readHead(file);
    let matched: { agent: CaptureAgent; session_id: string } | undefined;
    for (const agent of agents) {
      const info = identifySafely(agent, file, head);
      if (info) {
        matched = { agent, session_id: info.session_id };
        break;
      }
    }
    if (!matched) {
      outcomes.push({
        path: file,
        session_id: "",
        format: "",
        status: "skipped",
        reason: "not a recognized agent transcript",
      });
      continue;
    }
    if (options.dryRun) {
      outcomes.push({
        path: file,
        session_id: matched.session_id,
        format: matched.agent.format,
        status: "stored",
      });
      continue;
    }
    const { agent, session_id } = matched;
    prepared.push({
      path: file,
      session_id,
      format: agent.format,
      load: () => ({
        format: agent.format,
        encoding: agent.encoding,
        session_id,
        transcript: readFileSync(file, "utf8"),
        ...(options.repo ? { repo: options.repo } : {}),
        ...(options.branch ? { branch: options.branch } : {}),
        ...(options.labels && Object.keys(options.labels).length > 0
          ? { labels: options.labels }
          : {}),
        ...(options.private ? { visibility: "owner" } : {}),
      }),
    });
  }

  if (options.dryRun) {
    const wouldStore = outcomes.filter((o) => o.status === "stored").length;
    return {
      stored: wouldStore,
      filtered: 0,
      skipped: outcomes.length - wouldStore,
      failed: 0,
      total: outcomes.length,
      duration_ms: Math.round(performance.now() - t0),
      outcomes,
    };
  }

  const ingested = await ingestUploadsIntoSandbox(ctx, layout, prepared, {
    ...(options.owner ? { owner: options.owner } : {}),
    ...(options.wait ? { wait: true } : {}),
    ...(options.progress ? { progress: true } : {}),
  });
  return {
    ...ingested,
    skipped: outcomes.length,
    total: ingested.total + outcomes.length,
    outcomes: [...outcomes, ...ingested.outcomes],
  };
}

export async function seedSandbox(
  ctx: CommandContext,
  layout: SandboxLayout,
  seedOptions: SeedOptions,
  options: { owner?: string; wait?: boolean; progress?: boolean } = {},
): Promise<PushSummary & { agents: Record<string, number>; repos: number }> {
  const generated = generateSeedSessions(seedOptions);
  const agentCounts: Record<string, number> = {};
  const repoSet = new Set<string>();
  const uploads: IngestUploadItem[] = generated.map((g) => {
    agentCounts[g.format] = (agentCounts[g.format] ?? 0) + 1;
    repoSet.add(g.repo);
    return {
      session_id: g.session_id,
      format: g.format,
      load: () => ({
        format: g.format,
        encoding: g.encoding,
        session_id: g.session_id,
        transcript: g.transcript,
        repo: g.repo,
        branch: g.branch,
        labels: g.labels,
        replace: true,
        ...(g.parent_session_id ? { parent_session_id: g.parent_session_id } : {}),
      }),
    };
  });
  const summary = await ingestUploadsIntoSandbox(ctx, layout, uploads, options);
  return { ...summary, agents: agentCounts, repos: repoSet.size };
}
