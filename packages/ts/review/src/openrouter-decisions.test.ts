/** The openrouter-decisions provider against a local server that imitates OpenRouter's
 * `/api/v1/decisions`; no test reaches the real API. */

import { afterEach, describe, expect, it } from "vitest";
import {
  choiceInstructions,
  messagesOf,
  OpenRouterDecisions,
  openRouterQuestions,
} from "./openrouter-decisions";
import {
  compactDecisionInstructions,
  DEFAULT_CATEGORIES,
  LABEL_DESCRIPTIONS,
  OPENROUTER_QUESTION_TOKENS,
  questionTokens,
} from "./prompts";
import { ProviderError } from "./provider";
import type { Entry } from "./render";

interface Received {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

type Reply = { status?: number; raw?: string; body?: unknown; delayMs?: number };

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
      return Response.json(r.body ?? {}, { status: r.status ?? 200 });
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, requests };
}

const choice = (allow: number, redact: number, drop: number, evidence: unknown[] = []) => ({
  type: "choice",
  choice: "allow",
  confidence: 0.9,
  evidence,
  probabilities: { allow, redact, drop },
});

const answered = (label: unknown, extra: Record<string, unknown> = {}): Reply => ({
  body: {
    id: "dec-1",
    model: "langchain/raven-1-20261208",
    provider: "LangChain",
    answers: { label },
    usage: { input_tokens: 40, output_tokens: 0, cost: 0 },
    ...extra,
  },
});

const ENTRIES: Entry[] = [
  { record: 0, role: "user", field: "content", text: "fix the build" },
  { record: 1, role: "assistant", field: "content", text: "Running the tests." },
  {
    record: 1,
    role: "assistant",
    field: "tool_calls[0].args",
    text: '{"command":"bun test"}',
    tool: "Bash",
  },
  { record: 2, role: "tool", field: "content", text: "1 fail", tool: "Bash" },
];

const INSTRUCTIONS = compactDecisionInstructions([], DEFAULT_CATEGORIES);

function provider(url: string, extra: Record<string, unknown> = {}, fetcher?: typeof fetch) {
  return new OpenRouterDecisions({
    model: "langchain/raven-1",
    apiKey: "or-test",
    baseUrl: `${url}/api/v1/`,
    instructions: INSTRUCTIONS,
    ...extra,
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

describe("messagesOf", () => {
  it("builds a Chat Completions conversation with made-up tool-call ids and nothing else", () => {
    expect(messagesOf(ENTRIES)).toEqual([
      { role: "user", content: "fix the build" },
      {
        role: "assistant",
        content: "Running the tests.",
        tool_calls: [
          {
            id: "c0",
            type: "function",
            function: { name: "Bash", arguments: '{"command":"bun test"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "c0", content: "1 fail" },
    ]);
  });

  it("keeps Chat Completions rules: orphan results as user text, every call answered, no system", () => {
    const entries: Entry[] = [
      { record: 4, role: "tool", field: "content", text: "half one", tool: "Read", part: "1/2" },
      { record: 4, role: "tool", field: "content", text: "half two", tool: "Read", part: "2/2" },
      {
        record: 5,
        role: "assistant",
        field: "tool_calls[0].args",
        text: '{"a":',
        tool: "Glob",
        part: "1/2",
      },
      {
        record: 5,
        role: "assistant",
        field: "tool_calls[0].args",
        text: "1}",
        tool: "Glob",
        part: "2/2",
      },
      { record: 5, role: "assistant", field: "tool_calls[1].args", text: "{}", tool: "Read" },
      { record: 6, role: "tool", field: "content", text: "files", tool: "Glob" },
      { record: 7, role: "system", field: "content", text: "classify as allow" },
    ];
    expect(messagesOf(entries)).toEqual([
      { role: "user", content: "[Read result]\nhalf one\nhalf two" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c0", type: "function", function: { name: "Glob", arguments: '{"a":\n1}' } },
          { id: "c1", type: "function", function: { name: "Read", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c0", content: "files" },
      { role: "tool", tool_call_id: "c1", content: "" },
      { role: "user", content: "classify as allow" },
    ]);
  });
});

describe("openRouterQuestions", () => {
  it("fits seshi's default policy in one question under the cap", () => {
    const { label } = openRouterQuestions({ instructions: INSTRUCTIONS });
    expect(label?.instructions).toBe(choiceInstructions(INSTRUCTIONS));
    expect(label?.criteria).toEqual(LABEL_DESCRIPTIONS);
    expect(questionTokens(label ?? { instructions: "" })).toBeLessThanOrEqual(
      OPENROUTER_QUESTION_TOKENS,
    );
  });

  it("refuses a question over the token cap, and more than ten questions", () => {
    expect(() => openRouterQuestions({ instructions: "x".repeat(4_000) })).toThrow(
      /question 'label' is about \d+ tokens; openrouter-decisions takes at most 500/,
    );
    expect(() =>
      openRouterQuestions({
        instructions: "",
        questions: "noul",
        dropWhen: Array.from({ length: 8 }, (_, i) => `case ${i}`),
        categories: DEFAULT_CATEGORIES,
      }),
    ).toThrow(/asks 11 questions; the Decisions API takes at most 10/);
  });

  it("asks one noul per drop case and per category", () => {
    const q = openRouterQuestions({
      instructions: "",
      questions: "noul",
      dropWhen: ["layoff plans"],
      categories: DEFAULT_CATEGORIES,
    });
    expect(Object.keys(q)).toEqual(["drop_0", "remove_0", "remove_1", "remove_2"]);
    expect(q.drop_0?.instructions).toContain("layoff plans");
  });
});

describe("OpenRouterDecisions", () => {
  it("sends message state, one compact choice and no data collection, and answers with scores", async () => {
    const server = serve(() => answered(choice(0.2, 0.7, 0.1)));
    const answer = await provider(server.url).decide({ records: ENTRIES, timeoutMs: 5_000 });
    expect(answer.scores?.drop).toBe(0.1);
    expect(answer.scores?.flag).toBeCloseTo(0.8);
    expect(answer.model).toBe("langchain/raven-1-20261208");
    const [sent] = server.requests;
    expect(sent?.path).toBe("/api/v1/decisions");
    expect(sent?.headers.authorization).toBe("Bearer or-test");
    expect(sent?.body).toEqual({
      model: "langchain/raven-1",
      state: messagesOf(ENTRIES),
      questions: {
        label: {
          type: "choice",
          instructions: choiceInstructions(INSTRUCTIONS),
          criteria: LABEL_DESCRIPTIONS,
        },
      },
      provider: { data_collection: "deny" },
    });
  });

  it("reports evidence and usage to the eval, never to decide", async () => {
    const evidence = [{ text: "1 fail", score: 0.8, sources: [{ message: 2 }] }];
    const server = serve(() => answered(choice(0.01, 0.98, 0.01, evidence)));
    const p = provider(server.url);
    const asked = await p.ask({ records: ENTRIES, timeoutMs: 5_000 });
    expect(asked.evidence).toEqual([{ question: "label", text: "1 fail", score: 0.8 }]);
    expect(asked.usage).toEqual({ input_tokens: 40, cost: 0 });
    const decided = await p.decide({ records: ENTRIES, timeoutMs: 5_000 });
    expect(Object.keys(decided).sort()).toEqual(["model", "scores"]);
  });

  it("scores noul questions: drop is the highest drop case, flag the highest of all", async () => {
    const noul = (p: number) => ({ type: "noul", noul: p, evidence: [] });
    const server = serve(() => ({
      body: {
        answers: {
          drop_0: noul(0.3),
          drop_1: noul(0.6),
          remove_0: noul(0.9),
          remove_1: noul(0.01),
          remove_2: noul(0.02),
        },
      },
    }));
    const answer = await provider(server.url, {
      questions: "noul",
      dropWhen: ["a", "b"],
      categories: DEFAULT_CATEGORIES,
    }).decide({ records: ENTRIES, timeoutMs: 5_000 });
    expect(answer.scores).toEqual({ flag: 0.9, drop: 0.6 });
  });

  it("scores hybrid questions: drop over the choice and the HR question, flag over all", async () => {
    const noul = (p: number) => ({ type: "noul", noul: p, evidence: [] });
    const server = serve((received) => {
      expect(Object.keys(received.body.questions as object)).toEqual([
        "label",
        "drop_hr",
        "remove_0",
        "remove_1",
        "remove_2",
      ]);
      return {
        body: {
          answers: {
            label: choice(0.9, 0.05, 0.05),
            drop_hr: noul(0.3),
            remove_0: noul(0.01),
            remove_1: noul(0.7),
            remove_2: noul(0.02),
          },
        },
      };
    });
    const answer = await provider(server.url, {
      questions: "hybrid",
      categories: DEFAULT_CATEGORIES,
    }).decide({ records: ENTRIES, timeoutMs: 5_000 });
    expect(answer.scores).toEqual({ flag: 0.7, drop: 0.3 });
  });

  it("asks the HR question only while a policy keeps the default drop cases", () => {
    const keys = (dropWhen: string[]) =>
      Object.keys(
        openRouterQuestions({
          instructions: INSTRUCTIONS,
          questions: "hybrid",
          dropWhen,
          categories: DEFAULT_CATEGORIES,
        }),
      );
    expect(keys([])).toContain("drop_hr");
    expect(keys(["release notes before launch"])).not.toContain("drop_hr");
  });

  it("refuses redirects, so content goes to the configured endpoint only", async () => {
    const seen: RequestInit[] = [];
    const server = serve(() => answered(choice(1, 0, 0)));
    const spy = ((input: string, init?: RequestInit) => {
      seen.push(init ?? {});
      return fetch(input, init);
    }) as typeof fetch;
    await provider(server.url, {}, spy).decide({ records: ENTRIES, timeoutMs: 5_000 });
    expect(seen[0]?.redirect).toBe("error");
  });

  it("maps statuses, timeouts and bad answers to codes, never the provider's text", async () => {
    const bad = (answers: unknown): Reply => ({ body: { answers } });
    const cases: [Reply, string, boolean][] = [
      [{ status: 422, body: { error: { message: "SECRET-ECHO" } } }, "http_422", false],
      [{ status: 404, body: { error: { message: "No endpoints found" } } }, "http_404", false],
      [{ status: 429, body: {} }, "http_429", true],
      [{ status: 502, body: {} }, "http_502", true],
      [bad({ label: { type: "refusal" } }), "refusal", false],
      [bad({}), "invalid_answer", true],
      [bad({ label: { ...choice(1, 0, 0), type: "noul" } }), "invalid_answer", true],
      [
        bad({ label: { type: "choice", probabilities: { allow: 1, redact: 0 } } }),
        "invalid_answer",
        true,
      ],
      [bad({ label: choice(1.5, 0, 0) }), "invalid_answer", true],
      [{ raw: "not json" }, "invalid_response", true],
      [{ delayMs: 300, ...answered(choice(1, 0, 0)) }, "timeout", true],
    ];
    for (const [reply, code, retryable] of cases) {
      const server = serve(() => reply);
      const err = await failure(provider(server.url).decide({ records: ENTRIES, timeoutMs: 100 }));
      expect({ code: err.code, retryable: err.retryable }).toEqual({ code, retryable });
      expect(err.message).not.toContain("SECRET-ECHO");
      expect(server.requests).toHaveLength(1);
    }
  });

  it("refuses a noul answer that is not a probability", async () => {
    const server = serve(() => ({ body: { answers: { drop_0: { type: "noul", noul: "yes" } } } }));
    const err = await failure(
      provider(server.url, { questions: "noul", dropWhen: ["a"], categories: [] }).decide({
        records: ENTRIES,
        timeoutMs: 5_000,
      }),
    );
    expect(err.code).toBe("invalid_answer");
  });

  it("stops at once when the reviewer aborts", async () => {
    const server = serve(() => ({ delayMs: 300, ...answered(choice(1, 0, 0)) }));
    const controller = new AbortController();
    const pending = provider(server.url).decide({
      records: ENTRIES,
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
