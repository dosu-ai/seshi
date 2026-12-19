export type SeedAgent = "claude-code" | "codex";

export const SEED_AGENTS: readonly SeedAgent[] = ["claude-code", "codex"];

export interface SeedOptions {
  count: number;
  agents: readonly SeedAgent[];
  repos: number;
  days: number;
  seed: number;
  secrets: boolean;
  errorRate: number;
  subagents: boolean;
  turns: number;
  now?: Date;
}

export interface GeneratedSession {
  format: SeedAgent;
  encoding: "jsonl";
  session_id: string;
  transcript: string;
  repo: string;
  branch: string;
  labels: Record<string, string>;
  parent_session_id?: string;
}

const REPO_POOL = [
  "github.com/acme/checkout",
  "github.com/acme/api-gateway",
  "github.com/acme/web-app",
  "github.com/acme/billing",
  "github.com/acme/data-pipeline",
  "github.com/acme/infra",
  "github.com/acme/search-service",
  "github.com/acme/auth-service",
  "github.com/acme/mobile-sdk",
  "github.com/acme/design-system",
  "github.com/acme/docs",
  "github.com/acme/analytics",
] as const;

const BRANCHES = [
  "main",
  "fix/db-pool-timeout",
  "feat/oauth-refresh",
  "perf/sql-index-scan",
  "fix/retry-backoff",
  "feat/rate-limiter",
  "chore/upgrade-deps",
  "fix/webhook-idempotency",
  "feat/bulk-export",
  "refactor/queue-worker",
] as const;

const CLAUDE_MODELS = ["claude-sonnet-4-6", "claude-opus-5", "claude-haiku-5-5"] as const;
const CODEX_MODELS = ["gpt-5.3-codex", "gpt-5.4-2026-03-05", "gpt-6-sol"] as const;

const SCENARIOS = [
  {
    topic: "pool timeout",
    file: "src/db/pool.ts",
    cmd: "bun test src/db/pool.test.ts",
    prompt: "Investigate intermittent connection pool timeout under concurrent checkout retries.",
    analysis:
      "Traced the leak to an unhandled rejection before client.release(); wrapping the transaction in try/catch/finally returns connections immediately.",
    output: "14 pass, 0 fail (92ms)",
    errOutput: "FAIL src/db/pool.test.ts: Error: pool timeout after 5000ms",
  },
  {
    topic: "token refresh race",
    file: "src/auth/session.ts",
    cmd: "bun test src/auth/session.test.ts",
    prompt: "Fix the OAuth refresh race when two tabs renew an expired session at the same time.",
    analysis:
      "Added single-flight deduplication keyed by session id so concurrent refresh calls await one in-flight exchange.",
    output: "9 pass, 0 fail (41ms)",
    errOutput: "FAIL src/auth/session.test.ts: 401 refresh_token_reused",
  },
  {
    topic: "webhook idempotency",
    file: "src/billing/webhook.ts",
    cmd: "bun test src/billing/webhook.test.ts",
    prompt:
      "Duplicate Stripe webhook deliveries are double-crediting invoices; make handler idempotent.",
    analysis:
      "Persisted the event id with a unique constraint inside the billing transaction before applying ledger updates.",
    output: "11 pass, 0 fail (64ms)",
    errOutput: "FAIL src/billing/webhook.test.ts: Expected balance 100, received 200",
  },
  {
    topic: "query latency",
    file: "src/search/query.ts",
    cmd: "bun test src/search/query.test.ts",
    prompt:
      "p95 latency on filtered search queries jumped from 40ms to 900ms after adding repo filters.",
    analysis:
      "Added a composite index on (repo, updated_at) and pushed the time predicate into the inner scan.",
    output: "18 pass, 0 fail (115ms)",
    errOutput: "FAIL src/search/query.test.ts: p95 884ms exceeded budget 150ms",
  },
  {
    topic: "rate limiter burst",
    file: "src/gateway/limiter.ts",
    cmd: "bun test src/gateway/limiter.test.ts",
    prompt: "Token bucket limiter drops valid traffic bursts right after a cold start.",
    analysis:
      "Initialized bucket tokens to burst capacity instead of zero and returned accurate Retry-After seconds.",
    output: "12 pass, 0 fail (38ms)",
    errOutput: "FAIL src/gateway/limiter.test.ts: Received HTTP 429 on first burst",
  },
  {
    topic: "serialization failure",
    file: "src/worker/jobs.ts",
    cmd: "bun test src/worker/jobs.test.ts",
    prompt: "Background worker crashes with SQLITE_BUSY serialization failure during backfill.",
    analysis:
      "Enabled busy_timeout and batched writes inside bounded transactions with jittered retry backoff.",
    output: "16 pass, 0 fail (88ms)",
    errOutput: "FAIL src/worker/jobs.test.ts: SQLITE_BUSY: database is locked",
  },
] as const;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)] as T;
}

function intRange(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function syntheticSecretLine(rng: () => number): string {
  const kind = Math.floor(rng() * 3);
  if (kind === 0) return ` (staging key ${["AKIA", "IOSFODNN7EXAMPLE"].join("")})`;
  if (kind === 1) {
    return ` (CI token ${["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("")})`;
  }
  return ` (db postgres://app:${["seed", "Pass", "9421"].join("")}@db.local:5432/app)`;
}

function sessionUuid(seed: number, index: number): string {
  const s = (seed >>> 0).toString(16).padStart(8, "0");
  const n = (index + 1).toString(16).padStart(12, "0");
  return `${s}-5e51-4000-8000-${n}`;
}

function buildClaudeTranscript(params: {
  sessionId: string;
  cwd: string;
  branch: string;
  model: string;
  startMs: number;
  turns: number;
  rng: () => number;
  withSecret: boolean;
  withError: boolean;
  parentSessionId?: string;
}): string {
  const { sessionId, cwd, branch, model, startMs, turns, rng, withSecret, withError } = params;
  let tick = 0;
  const stamp = () => new Date(startMs + 5000 * tick++).toISOString();
  const lines: unknown[] = [];
  let cache = 1800;

  for (let t = 0; t < turns; t++) {
    const sc = pick(rng, SCENARIOS);
    const secretBit = withSecret && t === 0 ? syntheticSecretLine(rng) : "";
    const toolId = `toolu_${sessionId.slice(0, 8)}_${t}`;
    const inputTokens = intRange(rng, 450, 2200);
    const outputTokens = intRange(rng, 140, 620);
    const failed = withError && t === turns - 1;

    lines.push(
      {
        type: "user",
        uuid: `u${t}`,
        timestamp: stamp(),
        cwd,
        gitBranch: branch,
        sessionId,
        message: {
          role: "user",
          content: `${sc.prompt}${secretBit} [case ${sessionId.slice(-6)} turn ${t + 1}]`,
        },
      },
      {
        type: "assistant",
        uuid: `a${t}`,
        timestamp: stamp(),
        sessionId,
        message: {
          role: "assistant",
          model,
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_read_input_tokens: cache,
          },
          content: [
            { type: "text", text: `Inspecting ${sc.file} for ${sc.topic}.` },
            {
              type: "tool_use",
              id: toolId,
              name: t % 2 === 0 ? "Read" : "Bash",
              input: t % 2 === 0 ? { file_path: `${cwd}/${sc.file}` } : { command: sc.cmd },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: `r${t}`,
        timestamp: stamp(),
        sessionId,
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolId,
              ...(failed ? { is_error: true } : {}),
              content: failed ? sc.errOutput : sc.output,
            },
          ],
        },
      },
      {
        type: "assistant",
        uuid: `b${t}`,
        timestamp: stamp(),
        sessionId,
        message: {
          role: "assistant",
          model,
          usage: {
            input_tokens: Math.round(inputTokens * 0.7),
            output_tokens: Math.round(outputTokens * 1.1),
            cache_read_input_tokens: cache + inputTokens,
          },
          content: [
            {
              type: "text",
              text: failed
                ? `Reproduced the ${sc.topic} error (${sc.errOutput}); preparing a follow-up patch.`
                : sc.analysis,
            },
          ],
        },
      },
    );
    cache += inputTokens + outputTokens;
  }

  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

function buildCodexTranscript(params: {
  sessionId: string;
  cwd: string;
  branch: string;
  model: string;
  startMs: number;
  turns: number;
  rng: () => number;
  withSecret: boolean;
  withError: boolean;
  parentSessionId?: string;
}): string {
  const { sessionId, cwd, model, startMs, turns, rng, withSecret, withError, parentSessionId } =
    params;
  let tick = 0;
  const stamp = () => new Date(startMs + 5000 * tick++).toISOString();
  const lines: unknown[] = [
    {
      timestamp: stamp(),
      type: "session_meta",
      payload: {
        id: sessionId,
        timestamp: new Date(startMs).toISOString(),
        cwd,
        ...(parentSessionId
          ? { parent_thread_id: parentSessionId, thread_source: "subagent" }
          : {}),
      },
    },
    {
      timestamp: stamp(),
      type: "turn_context",
      payload: { cwd, model },
    },
  ];

  let totalIn = 0;
  let totalCached = 0;
  let totalOut = 0;

  for (let t = 0; t < turns; t++) {
    const sc = pick(rng, SCENARIOS);
    const secretBit = withSecret && t === 0 ? syntheticSecretLine(rng) : "";
    const callId = `call_${sessionId.slice(0, 8)}_${t}`;
    const inTok = intRange(rng, 600, 2400);
    const cachedTok = intRange(rng, 200, Math.min(1200, inTok));
    const outTok = intRange(rng, 120, 520);
    const failed = withError && t === turns - 1;
    totalIn += inTok;
    totalCached += cachedTok;
    totalOut += outTok;

    lines.push(
      {
        timestamp: stamp(),
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `${sc.prompt}${secretBit}` }],
        },
      },
      {
        timestamp: stamp(),
        type: "response_item",
        payload: {
          type: "function_call",
          name: "shell",
          arguments: JSON.stringify({ command: sc.cmd.split(" ") }),
          call_id: callId,
        },
      },
      {
        timestamp: stamp(),
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: callId,
          output: failed ? `Exit code: 1\n${sc.errOutput}` : `Exit code: 0\n${sc.output}`,
        },
      },
      {
        timestamp: stamp(),
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: failed
                ? `Hit failure while investigating ${sc.topic}: ${sc.errOutput}`
                : sc.analysis,
            },
          ],
        },
      },
      {
        timestamp: stamp(),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: totalIn,
              cached_input_tokens: totalCached,
              output_tokens: totalOut,
              reasoning_output_tokens: Math.round(totalOut * 0.25),
              total_tokens: totalIn + totalOut,
            },
            last_token_usage: {
              input_tokens: inTok,
              cached_input_tokens: cachedTok,
              output_tokens: outTok,
              reasoning_output_tokens: Math.round(outTok * 0.25),
              total_tokens: inTok + outTok,
            },
          },
        },
      },
    );
  }

  return `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
}

const RECENT_DAY_BIAS_EXPONENT = 1.3;

export function generateSeedSessions(options: SeedOptions): GeneratedSession[] {
  const rng = mulberry32(options.seed);
  const nowMs = (options.now ?? new Date()).getTime();
  const windowMs = Math.max(1, options.days) * 24 * 60 * 60 * 1000;
  const repos = Array.from({ length: Math.max(1, options.repos) }, (_, i) =>
    i < REPO_POOL.length ? (REPO_POOL[i] as string) : `github.com/acme/service-${i + 1}`,
  );
  const agents = options.agents.length > 0 ? options.agents : SEED_AGENTS;
  const out: GeneratedSession[] = [];
  const parents: Partial<Record<SeedAgent, string[]>> = {};

  for (let i = 0; i < options.count; i++) {
    const format = pick(rng, agents);
    const repo = pick(rng, repos);
    const branch = pick(rng, BRANCHES);
    const model = format === "claude-code" ? pick(rng, CLAUDE_MODELS) : pick(rng, CODEX_MODELS);
    const sessionId = sessionUuid(options.seed, i);
    const ageFraction = rng() ** RECENT_DAY_BIAS_EXPONENT;
    const startMs = nowMs - Math.floor(ageFraction * (windowMs - 10 * 60 * 1000)) - 10 * 60 * 1000;
    const cwd = `/workspace/${repo.split("/").pop() ?? "app"}`;
    const withSecret = options.secrets && (i === 0 || rng() < 0.2);
    const withError = options.errorRate > 0 && rng() < options.errorRate;

    const agentParents = parents[format] ?? [];
    const parentSessionId =
      options.subagents && agentParents.length > 0 && rng() < 0.15
        ? pick(rng, agentParents)
        : undefined;
    if (!parentSessionId) {
      agentParents.push(sessionId);
      parents[format] = agentParents;
    }

    const transcript =
      format === "claude-code"
        ? buildClaudeTranscript({
            sessionId,
            cwd,
            branch,
            model,
            startMs,
            turns: Math.max(1, options.turns),
            rng,
            withSecret,
            withError,
            ...(parentSessionId ? { parentSessionId } : {}),
          })
        : buildCodexTranscript({
            sessionId,
            cwd,
            branch,
            model,
            startMs,
            turns: Math.max(1, options.turns),
            rng,
            withSecret,
            withError,
            ...(parentSessionId ? { parentSessionId } : {}),
          });

    out.push({
      format,
      encoding: "jsonl",
      session_id: sessionId,
      transcript,
      repo,
      branch,
      labels: {
        env: "local",
        seed: String(options.seed),
      },
      ...(parentSessionId ? { parent_session_id: parentSessionId } : {}),
    });
  }
  return out;
}
