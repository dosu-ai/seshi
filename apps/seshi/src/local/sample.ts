/**
 * Deterministic synthetic Claude Code transcript for `seshi local`.
 *
 * Designed to pass the default session filter (>= 2,000 counted characters, user + assistant/tool
 * replies) and trigger built-in redaction rules across both inline text and sensitive-file tool
 * results (`Read` on `.env`), using synthetic values assembled at runtime so static scanners never
 * mistake them for real credentials.
 */

export const SAMPLE_AGENT = "claude-code";
export const SAMPLE_SESSION_ID = "00000000-5e51-4000-8000-000000000001";
export const SAMPLE_REPO = "github.com/acme/checkout";
export const SAMPLE_MODEL = "claude-sonnet-4-6";
export const SAMPLE_SEARCH_TERM = "pool timeout";
/** AWS's documented example access key ID — recognized by built-in redaction, safe to print. */
export const SAMPLE_PLANTED_SECRET = "AKIAIOSFODNN7EXAMPLE";

export function sampleCwd(platform: NodeJS.Platform = process.platform): string {
  // Root-level path outside any repository so ancestor `.seshi/config.toml` lookup never matches.
  return platform === "win32" ? "C:\\seshi-sample" : "/seshi-sample";
}

interface SyntheticSecrets {
  pgPassword: string;
  awsKey: string;
  password: string;
  bearer: string;
  githubToken: string;
  envSecret: string;
}

function syntheticSecrets(): SyntheticSecrets {
  return {
    pgPassword: ["pg", "Sample", "Pass", "9421"].join(""),
    awsKey: SAMPLE_PLANTED_SECRET,
    password: ["hunter2", "secret", "value42"].join(""),
    bearer: ["eyJ", "sampleLocalToken", "9876543210", "abcdef012345"].join(""),
    githubToken: ["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"].join(""),
    envSecret: ["STRIPE_", "TEST_", "FAKE_", "9988776655443322"].join(""),
  };
}

/** Raw synthetic secret values planted in the sample transcript (for assertions that none leak). */
export function sampleRawSecrets(): readonly string[] {
  const s = syntheticSecrets();
  return [s.pgPassword, s.awsKey, s.password, s.bearer, s.githubToken, s.envSecret];
}

export function buildSampleTranscript(
  platform: NodeJS.Platform = process.platform,
  now: Date = new Date(),
): string {
  const cwd = sampleCwd(platform);
  const sep = platform === "win32" ? "\\" : "/";
  const envPath = `${cwd}${sep}.env`;
  const poolPath = `${cwd}${sep}src${sep}db${sep}pool.ts`;
  const s = syntheticSecrets();

  const baseMs = now.getTime() - 5 * 60 * 1000;
  let step = 0;
  const stamp = () => new Date(baseMs + 4000 * step++).toISOString();
  const usage = (input: number, output: number, cacheRead = 0, cacheCreate = 0) => ({
    input_tokens: input,
    output_tokens: output,
    ...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
    ...(cacheCreate > 0 ? { cache_creation_input_tokens: cacheCreate } : {}),
  });

  const lines: unknown[] = [
    // Turn 0: user reports checkout DB pool timeout with postgres URL credentials, AWS key, password
    {
      type: "user",
      uuid: "u0",
      timestamp: stamp(),
      cwd,
      gitBranch: "fix/db-pool-timeout",
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content:
          `Checkout integration tests keep failing with a DB pool timeout after 14 concurrent requests ` +
          `against postgres://checkout_app:${s.pgPassword}@db.local:5432/checkout. ` +
          `Our staging runner uses ${s.awsKey} and password: "${s.password}". ` +
          `Can you check .env for the pool configuration and inspect src/db/pool.ts to find where connections are leaking?`,
      },
    },
    {
      type: "assistant",
      uuid: "a0",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(1420, 210, 0, 3200),
        content: [
          {
            type: "text",
            text:
              "I'll start by reading .env to verify the connection pool limits and idle timeout settings, " +
              "then inspect src/db/pool.ts to trace how connections are acquired and released during checkout retries.",
          },
          {
            type: "tool_use",
            id: "toolu_read_env",
            name: "Read",
            input: { file_path: envPath },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "r0",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_read_env",
            content: `DB_POOL_MAX=20\nDB_POOL_IDLE_MS=5000\nBILLING_SECRET=${s.envSecret}\n`,
          },
        ],
      },
    },
    {
      type: "assistant",
      uuid: "b0",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(680, 190, 3200, 0),
        content: [
          {
            type: "text",
            text:
              "The pool is capped at 20 connections with a 5 second idle timeout. " +
              "If checkout requests hit a pool timeout at 14 concurrent callers, a retry path is likely " +
              "checking out a second connection without releasing the first one.",
          },
        ],
      },
    },

    // Turn 1: probe health endpoint with bearer token + mention GitHub token
    {
      type: "user",
      uuid: "u1",
      timestamp: stamp(),
      cwd,
      gitBranch: "fix/db-pool-timeout",
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content:
          "Can you hit the local health endpoint to confirm active pool connections under load and check " +
          "whether any stale workers are holding transactions open?",
      },
    },
    {
      type: "assistant",
      uuid: "a1",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(890, 240, 3880, 0),
        content: [
          {
            type: "text",
            text:
              `Checking the health endpoint now (also noting the CI artifact helper referenced ${s.githubToken} in its log output, ` +
              "which should never be stored raw).",
          },
          {
            type: "tool_use",
            id: "toolu_bash_health",
            name: "Bash",
            input: {
              command: `curl -s -H "Authorization: Bearer ${s.bearer}" http://127.0.0.1:3000/health`,
            },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "r1",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_bash_health",
            content:
              '{"status":"degraded","pool":{"active":20,"idle":0,"waiting":6,"max":20},"last_error":"pool timeout after 5000ms"}\n',
          },
        ],
      },
    },
    {
      type: "assistant",
      uuid: "b1",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(540, 180, 4770, 0),
        content: [
          {
            type: "text",
            text:
              "Confirmed: all 20 pool slots are active with 0 idle and 6 callers waiting, producing the pool timeout. " +
              "Let me read src/db/pool.ts next to see where release() is skipped.",
          },
        ],
      },
    },

    // Turn 2: inspect pool.ts and identify leak
    {
      type: "user",
      uuid: "u2",
      timestamp: stamp(),
      cwd,
      gitBranch: "fix/db-pool-timeout",
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content:
          "Please read src/db/pool.ts and show me the exact branch where a connection can leak before release.",
      },
    },
    {
      type: "assistant",
      uuid: "a2",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(710, 175, 5310, 0),
        content: [
          {
            type: "text",
            text: "Opening src/db/pool.ts to trace acquireConnection() and the error-handling path.",
          },
          {
            type: "tool_use",
            id: "toolu_read_pool",
            name: "Read",
            input: { file_path: poolPath },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "r2",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_read_pool",
            content:
              "export async function withCheckoutTx<T>(pool: Pool, fn: (c: Client) => Promise<T>): Promise<T> {\n" +
              "  const client = await pool.connect();\n" +
              "  await client.query('BEGIN');\n" +
              "  const result = await fn(client);\n" +
              "  await client.query('COMMIT');\n" +
              "  client.release();\n" +
              "  return result;\n" +
              "}\n",
          },
        ],
      },
    },
    {
      type: "assistant",
      uuid: "b2",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(920, 290, 6020, 0),
        content: [
          {
            type: "text",
            text:
              "Found the leak in withCheckoutTx(): whenever fn(client) throws a serialization error or validation failure, " +
              "control exits before ROLLBACK and client.release() is never called. Wrapping the transaction body in try/catch/finally " +
              "so ROLLBACK runs on error and client.release() always runs in finally fixes the exhaustion.",
          },
        ],
      },
    },

    // Turn 3: verify fix with test suite
    {
      type: "user",
      uuid: "u3",
      timestamp: stamp(),
      cwd,
      gitBranch: "fix/db-pool-timeout",
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content:
          "Apply the try/catch/finally fix in src/db/pool.ts and run the checkout pool tests to confirm the pool timeout is resolved.",
      },
    },
    {
      type: "assistant",
      uuid: "a3",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(640, 215, 6940, 0),
        content: [
          {
            type: "text",
            text: "Updated withCheckoutTx() to roll back on error and release the client in finally. Running the checkout pool test suite now.",
          },
          {
            type: "tool_use",
            id: "toolu_bash_test",
            name: "Bash",
            input: { command: "bun test src/checkout/pool.test.ts" },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: "r3",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_bash_test",
            content:
              "src/checkout/pool.test.ts:\n" +
              "  ✓ releases connection on validation error (18ms)\n" +
              "  ✓ handles 50 concurrent checkout retries without pool timeout (94ms)\n" +
              "14 pass, 0 fail\n",
          },
        ],
      },
    },
    {
      type: "assistant",
      uuid: "b3",
      timestamp: stamp(),
      sessionId: SAMPLE_SESSION_ID,
      message: {
        role: "assistant",
        model: SAMPLE_MODEL,
        usage: usage(580, 165, 7580, 0),
        content: [
          {
            type: "text",
            text:
              "All 14 checkout pool tests pass, including the 50-concurrent-retry stress test. " +
              "Connections now return to the pool immediately on errors and the pool timeout is resolved.",
          },
        ],
      },
    },
  ];

  return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}
