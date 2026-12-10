/** The openai-decisions provider against a local server that imitates `/v1/decisions`; no test
 * reaches the real API. */

import { afterEach, describe, expect, it } from "vitest";
import { OpenAiDecisions } from "./openai-decisions";
import { DECISION_MODEL_TAIL, LABEL_DESCRIPTIONS, recordsMessage } from "./prompts";
import { ProviderError } from "./provider";

interface Received {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Reply = {
  status?: number;
  raw?: string;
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
      if (r.raw !== undefined) return new Response(r.raw, { status: r.status ?? 200 });
      return Response.json(r.body ?? {}, {
        status: r.status ?? 200,
        ...(r.headers ? { headers: r.headers } : {}),
      });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

const choice = (probabilities: [string, number][]) => ({
  type: "choice",
  name: "label",
  choice: "allow",
  confidence: 0.9,
  probabilities: probabilities.map(([value, probability]) => ({ value, probability })),
});

const answered = (probabilities: [string, number][], model = "gpt-6-luna-2026-11-01"): Reply => ({
  body: {
    model,
    answers: [choice(probabilities)],
    usage: { input_tokens: 100, output_tokens: 0 },
  },
});

const ALLOW: [string, number][] = [
  ["allow", 1],
  ["redact", 0],
  ["drop", 0],
];

const RECORDS = [{ record: 0, role: "user", field: "content", text: "fix the build" }];

function provider(url: string, fetcher?: typeof fetch) {
  return new OpenAiDecisions({
    model: "gpt-6-luna",
    apiKey: "sk-test",
    baseUrl: `${url}/v1/`,
    instructions: "our policy",
    ...(fetcher ? { fetch: fetcher } : {}),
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

describe("OpenAiDecisions", () => {
  it("asks one choice question with seshi's labels, caching off, and answers with scores", async () => {
    const server = serve(() =>
      answered([
        ["allow", 0.2],
        ["redact", 0.7],
        ["drop", 0.1],
      ]),
    );
    const answer = await provider(server.url).decide({ records: RECORDS, timeoutMs: 5_000 });
    expect(answer.scores?.drop).toBe(0.1);
    expect(answer.scores?.flag).toBeCloseTo(0.8);
    expect(answer.model).toBe("gpt-6-luna-2026-11-01");
    const [sent] = server.requests;
    expect(sent?.path).toBe("/v1/decisions");
    expect(sent?.headers.authorization).toBe("Bearer sk-test");
    expect(sent?.headers["openai-organization"]).toBeUndefined();
    expect(sent?.headers["openai-project"]).toBeUndefined();
    expect(sent?.body).toEqual({
      model: "gpt-6-luna",
      input: [{ role: "user", content: [{ type: "input_text", text: recordsMessage(RECORDS) }] }],
      questions: [
        {
          type: "choice",
          name: "label",
          instructions: `our policy\n\n${DECISION_MODEL_TAIL}`,
          choices: [
            { value: "allow", description: LABEL_DESCRIPTIONS.allow },
            { value: "redact", description: LABEL_DESCRIPTIONS.redact },
            { value: "drop", description: LABEL_DESCRIPTIONS.drop },
          ],
        },
      ],
      prompt_cache_options: { mode: "explicit" },
    });
  });

  it("reads probabilities in any order and ignores answers to other questions", async () => {
    const server = serve(() => ({
      body: {
        model: "gpt-6-luna",
        answers: [
          { type: "choice", name: "other", probabilities: [{ value: "x", probability: 1 }] },
          choice([
            ["drop", 0.95],
            ["allow", 0.01],
            ["redact", 0.04],
          ]),
        ],
      },
    }));
    const answer = await provider(server.url).decide({ records: RECORDS, timeoutMs: 5_000 });
    expect(answer.scores).toEqual({ flag: 0.99, drop: 0.95 });
  });

  it("refuses redirects, so content goes to the configured endpoint only", async () => {
    const seen: RequestInit[] = [];
    const server = serve(() => answered(ALLOW));
    const spy = ((input: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return fetch(input, init);
    }) as typeof fetch;
    await provider(server.url, spy).decide({ records: RECORDS, timeoutMs: 5_000 });
    expect(seen[0]?.redirect).toBe("error");
  });

  it("maps refusals, statuses, timeouts and bad answers to codes, never the provider's text", async () => {
    const bad = (answers: unknown): Reply => ({ body: { model: "gpt-6-luna", answers } });
    const cases: [Reply, string, boolean][] = [
      [bad([{ type: "refusal", name: "label" }]), "refusal", false],
      [{ status: 400, body: { error: { message: "SECRET-ECHO" } } }, "http_400", false],
      [{ status: 429, body: {} }, "http_429", true],
      [{ status: 500, body: {} }, "http_500", true],
      [bad([]), "invalid_answer", true],
      [bad({ label: choice(ALLOW) }), "invalid_answer", true],
      [bad([choice(ALLOW), choice(ALLOW)]), "invalid_answer", true],
      [
        bad([
          choice([
            ["allow", 1],
            ["redact", 0],
          ]),
        ]),
        "invalid_answer",
        true,
      ],
      [bad([choice([...ALLOW, ["allow", 0]])]), "invalid_answer", true],
      [
        bad([
          choice([
            ["allow", 1],
            ["redact", 0],
            ["maybe", 0],
          ]),
        ]),
        "invalid_answer",
        true,
      ],
      [
        bad([
          choice([
            ["allow", 1.5],
            ["redact", 0],
            ["drop", 0],
          ]),
        ]),
        "invalid_answer",
        true,
      ],
      [{ body: "a string" }, "invalid_answer", true],
      [{ raw: "not json" }, "invalid_response", true],
      [{ delayMs: 300, ...answered(ALLOW) }, "timeout", true],
    ];
    for (const [reply, code, retryable] of cases) {
      const server = serve(() => reply);
      const err = await failure(provider(server.url).decide({ records: RECORDS, timeoutMs: 100 }));
      expect({ code: err.code, retryable: err.retryable }).toEqual({ code, retryable });
      expect(err.message).not.toContain("SECRET-ECHO");
      expect(server.requests).toHaveLength(1);
    }
  });

  it("stops at once when the reviewer aborts", async () => {
    const server = serve(() => ({ delayMs: 300, ...answered(ALLOW) }));
    const controller = new AbortController();
    const pending = provider(server.url).decide({
      records: RECORDS,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    controller.abort();
    const err = await failure(pending);
    expect({ code: err.code, retryable: err.retryable }).toEqual({
      code: "aborted",
      retryable: false,
    });
  });
});
