/** The typesafe provider against a local server that imitates `/v1/systemone`; no test reaches
 * the real API. */

import { afterEach, describe, expect, it } from "vitest";
import { DECISION_MODEL_TAIL, LABEL_DESCRIPTIONS } from "./prompts";
import { ProviderError } from "./provider";
import { LONG_CONTEXT_HEADER, TypeSafeDecision } from "./typesafe";

interface Received {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Reply = {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  delayMs?: number;
};

const servers: { stop(force: boolean): Promise<void> | void }[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);
});

function serve(reply: (received: Received) => Reply) {
  const requests: Received[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => {
        headers[key] = value;
      });
      const received = {
        path: new URL(req.url).pathname,
        headers,
        body: (await req.json()) as Record<string, unknown>,
      };
      requests.push(received);
      const r = reply(received);
      if (r.delayMs) await Bun.sleep(r.delayMs);
      return Response.json(r.body ?? {}, {
        status: r.status ?? 200,
        ...(r.headers ? { headers: r.headers } : {}),
      });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

const answered = (probabilities: Record<string, number>, model = "jev-1.14.0"): Reply => ({
  body: {
    model,
    answers: { label: { type: "choice", choice: "allow", confidence: 0.9, probabilities } },
    usage: { input_tokens: 100, output_tokens: 0 },
  },
});

const RECORDS = [{ record: 0, role: "user", field: "content", text: "fix the build" }];

function provider(url: string, extra: Partial<{ longContext: boolean; fetch: typeof fetch }> = {}) {
  return new TypeSafeDecision({
    model: "jev-latest",
    apiKey: "ts-test",
    baseUrl: url,
    instructions: "our policy",
    longContext: extra.longContext ?? true,
    ...(extra.fetch ? { fetch: extra.fetch } : {}),
  });
}

async function failure(promise: Promise<unknown>): Promise<ProviderError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof ProviderError) return err;
    throw err;
  }
  throw new Error("expected a ProviderError");
}

describe("TypeSafeDecision", () => {
  it("asks one choice question with seshi's labels, and answers with scores and the served model", async () => {
    const server = serve(() => answered({ allow: 0.2, redact: 0.7, drop: 0.1 }));
    const answer = await provider(server.url).decide({ records: RECORDS, timeoutMs: 5_000 });
    expect(answer.scores?.drop).toBe(0.1);
    expect(answer.scores?.flag).toBeCloseTo(0.8);
    expect(answer.model).toBe("jev-1.14.0");
    const [sent] = server.requests;
    expect(sent?.path).toBe("/v1/systemone");
    expect(sent?.headers.authorization).toBe("Bearer ts-test");
    expect(sent?.headers[LONG_CONTEXT_HEADER.toLowerCase()]).toBe("true");
    expect(sent?.body).toEqual({
      model: "jev-latest",
      state: { records: RECORDS },
      questions: {
        label: {
          type: "choice",
          instructions: `our policy\n\n${DECISION_MODEL_TAIL}`,
          criteria: LABEL_DESCRIPTIONS,
        },
      },
    });
  });

  it("sends no long-context header when long context is off", async () => {
    const server = serve(() => answered({ allow: 1, redact: 0, drop: 0 }));
    await provider(server.url, { longContext: false }).decide({
      records: RECORDS,
      timeoutMs: 5_000,
    });
    expect(server.requests[0]?.headers[LONG_CONTEXT_HEADER.toLowerCase()]).toBeUndefined();
  });

  it("refuses redirects, so content goes to the configured endpoint only", async () => {
    const seen: RequestInit[] = [];
    const server = serve(() => answered({ allow: 1, redact: 0, drop: 0 }));
    const spy = ((input: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return fetch(input, init);
    }) as typeof fetch;
    await provider(server.url, { fetch: spy }).decide({ records: RECORDS, timeoutMs: 5_000 });
    expect(seen[0]?.redirect).toBe("error");
  });

  it("maps too_long, statuses, timeouts and bad answers to codes, never the provider's text", async () => {
    const cases: [Reply, string, boolean][] = [
      [
        { status: 400, body: { detail: { type: "max_tokens_exceeded", msg: "SECRET-ECHO" } } },
        "too_long",
        false,
      ],
      [{ status: 400, body: { detail: "bad" } }, "http_400", false],
      [{ status: 529, body: {} }, "http_529", true],
      [{ status: 429, body: {} }, "http_429", true],
      [
        { body: { model: "jev", answers: { label: { probabilities: { allow: 1 } } } } },
        "invalid_answer",
        true,
      ],
      [{ body: "not json" }, "invalid_answer", true],
      [{ delayMs: 300, ...answered({ allow: 1, redact: 0, drop: 0 }) }, "timeout", true],
    ];
    for (const [reply, code, retryable] of cases) {
      const server = serve(() => reply);
      const err = await failure(provider(server.url).decide({ records: RECORDS, timeoutMs: 100 }));
      expect({ code: err.code, retryable: err.retryable }).toEqual({ code, retryable });
      expect(err.message).not.toContain("SECRET-ECHO");
      expect(server.requests).toHaveLength(1);
    }
  });
});
