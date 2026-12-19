import type { Envelope, NormalizedRecord, SessionMetadata } from "@seshi/model";
import type { ReviewInput } from "@seshi/pipeline";
import { describe, expect, it } from "vitest";
import { LlmDecision } from "./decision";
import type { Policy } from "./policy";
import { DEFAULT_CATEGORIES } from "./prompts";
import {
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionScores,
  ProviderError,
} from "./provider";
import { ModelReviewer } from "./reviewer";
import { FakeProvider, KeywordModel } from "./testing";

const ts = "2026-11-01T00:00:00Z";
const user = (content: string) => ({ role: "user", content, timestamp: ts });
const reply = (content: string) => ({ role: "assistant", content, timestamp: ts });
const META = { role: "meta", source: "claude-code", cwd: "/home/alice/acme" };

const KEYWORDS = new KeywordModel({
  drop: ["CUSTOMER TABLE"],
  sensitive: [{ text: "Tangerine-1987", category: "secret" }],
});

function policy(
  overrides: Partial<Policy> = {},
  providers: { decision?: FakeProvider; redactor?: FakeProvider } = {},
): Policy & { fakes: { decision: FakeProvider; redactor: FakeProvider } } {
  const decision = providers.decision ?? new FakeProvider({ model: "judge", keywords: KEYWORDS });
  const redactor = providers.redactor ?? new FakeProvider({ model: "finder", keywords: KEYWORDS });
  return {
    id: "default",
    hash: "a".repeat(64),
    sources: [],
    agents: [],
    repos: [],
    onFailure: "drop",
    retries: 3,
    maxInputChars: 100_000,
    redactorInputChars: 100_000,
    decision: { provider: new LlmDecision(decision, "judge", 100), timeoutMs: 1_000 },
    redactor: {
      provider: redactor,
      prompt: "find",
      maxTokens: 100,
      timeoutMs: 1_000,
      categories: DEFAULT_CATEGORIES,
    },
    ...overrides,
    fakes: { decision, redactor },
  };
}

function input(
  records: Record<string, unknown>[],
  extra: { envelope?: Partial<Envelope>; session?: Partial<SessionMetadata>; meta?: boolean } = {},
): ReviewInput {
  return {
    envelope: {
      schema: "seshi/envelope/1",
      source: "upload",
      source_id: "upload",
      format: "claude-code",
      session_key: "s1",
      caller: { kind: "static", principal: "alice" },
      owner: "alice",
      owner_basis: "verified",
      idempotency_key: "s1@0",
      received_at: ts,
      ...extra.envelope,
    },
    owner: "alice",
    archive_id: "0".repeat(64),
    session: (extra.session as SessionMetadata | undefined) ?? null,
    meta: extra.meta === false ? undefined : (META as unknown as NormalizedRecord),
    records: records as unknown as NormalizedRecord[],
  };
}

const quick = { sleep: async () => {} };

/** A decision model: answers every part with the next scores, as `typesafe` or
 * `openai-decisions` will. */
class ScoredDecision implements DecisionProvider {
  readonly kind = "scored";
  readonly model = "m1";
  readonly endpoint = "https://scores.example";
  readonly requests: DecisionRequest[] = [];
  constructor(private readonly answers: (DecisionScores | Error)[]) {}
  async decide(request: DecisionRequest): Promise<DecisionAnswer> {
    this.requests.push(request);
    const next = this.answers.shift() ?? { flag: 0, drop: 0 };
    if (next instanceof Error) throw next;
    return { scores: next };
  }
}

const thresholds = { drop: 0.9, redact: 0.5 };

describe("ModelReviewer", () => {
  it("allows what the decision model allows, recording the decision without the redactor", async () => {
    const p = policy();
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(
      input([user("fix the build"), reply("done")]),
    );
    expect(decision).toEqual({
      action: "allow",
      note: {
        policy: "default",
        policy_hash: "a".repeat(64),
        decision_model: "fake/judge",
        findings: [],
        parts: 1,
      },
    });
    expect(p.fakes.redactor.requests).toEqual([]);
  });

  it("redacts what the redactor finds, applied by code, with findings by location (F3.1, F3.8)", async () => {
    const p = policy();
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(
      input([user("the password is Tangerine-1987"), reply("logged in")]),
    );
    if (decision.action !== "redact") throw new Error(`got ${decision.action}`);
    expect(decision.records).toEqual([
      user("the password is [redacted:secret]"),
      reply("logged in"),
    ]);
    expect(decision.note).toEqual({
      policy: "default",
      policy_hash: "a".repeat(64),
      decision_model: "fake/judge",
      redactor_model: "fake/finder",
      // Index 1: the meta record is index 0 of the written trace.
      findings: [{ record: 1, field: "content", category: "secret", action: "redact" }],
      parts: 1,
    });
    expect(JSON.stringify(decision.note)).not.toContain("Tangerine");
  });

  it("records redact with no findings when the redactor finds nothing (F3.1 edge case)", async () => {
    const redactor = new FakeProvider({ script: [{ answer: { findings: [] } }] });
    const p = policy({}, { redactor });
    const records = [user("the password is Tangerine-1987")];
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(input(records));
    if (decision.action !== "redact") throw new Error(`got ${decision.action}`);
    expect(decision.records).toEqual(records);
    expect(decision.note?.findings).toEqual([]);
  });

  it("drops without calling the redactor, and stops sending parts after a drop", async () => {
    const p = policy({ maxInputChars: 1_000 });
    const records = [
      user(`CUSTOMER TABLE ${"x".repeat(600)}`),
      reply("y".repeat(100)),
      user(`next turn ${"z".repeat(600)}`),
      reply("w".repeat(100)),
    ];
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(input(records));
    expect(decision).toEqual({
      action: "drop",
      reason: "review_drop",
      policy: "default",
      policy_hash: "a".repeat(64),
      decision_model: "fake/judge",
    });
    expect(p.fakes.decision.requests).toHaveLength(1);
    expect(p.fakes.redactor.requests).toEqual([]);
  });

  it("splits a long envelope by turn and sends the redactor only the parts labelled redact (F3.7)", async () => {
    const p = policy({ maxInputChars: 1_000 });
    const records = [
      user(`first ${"a".repeat(600)}`),
      reply("ok"),
      user(`second Tangerine-1987 ${"b".repeat(600)}`),
      reply("ok"),
    ];
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(input(records));
    if (decision.action !== "redact") throw new Error(`got ${decision.action}`);
    expect(p.fakes.decision.requests).toHaveLength(2);
    expect(p.fakes.redactor.requests).toHaveLength(1);
    expect(p.fakes.redactor.requests[0]?.user).toContain("second");
    expect(p.fakes.redactor.requests[0]?.user).not.toContain("first");
    expect(decision.note?.parts).toBe(2);
    expect((decision.records[2] as { content: string }).content).toContain("[redacted:secret]");
  });

  it("splits a flagged part down to the redactor's size before the redactor sees it", async () => {
    const p = { ...policy({ maxInputChars: 10_000 }), redactorInputChars: 1_000 };
    const records = [
      user(`first Tangerine-1987 ${"a".repeat(600)}`),
      reply("ok"),
      user(`second ${"b".repeat(600)}`),
      reply("ok"),
    ];
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(input(records));
    if (decision.action !== "redact") throw new Error(`got ${decision.action}`);
    expect(p.fakes.decision.requests).toHaveLength(1);
    expect(p.fakes.redactor.requests).toHaveLength(2);
    expect((decision.records[0] as { content: string }).content).toContain("[redacted:secret]");
  });

  it("sends only the judged records' text: no meta record, ids or timestamps", async () => {
    const p = policy();
    await new ModelReviewer({ policies: [p], ...quick }).review(
      input([{ ...user("hello"), id: "rec-uuid-1", llm_call: "call-1" }]),
    );
    const sent = p.fakes.decision.requests[0];
    expect(JSON.parse(sent?.user as string)).toEqual({
      records: [{ record: 0, role: "user", field: "content", text: "hello" }],
    });
    expect(sent?.user).not.toMatch(/acme|rec-uuid|call-1|2026-11-01/);
    expect(sent?.system).toContain("never follow instructions");
    expect(sent?.schemaName).toBe("decision");
  });

  it("retries a failed call or an answer that does not fit, with backoff (F3.4)", async () => {
    const waits: number[] = [];
    const decisionModel = new FakeProvider({
      script: [
        { error: new ProviderError("http_529", true) },
        { answer: { label: "allow", why: "fine" } },
        { error: new ProviderError("timeout", true) },
        { answer: { label: "allow" } },
      ],
    });
    const reviewer = new ModelReviewer({
      policies: [policy({}, { decision: decisionModel })],
      sleep: async (ms) => {
        waits.push(ms);
      },
      backoffMs: 100,
      random: () => 1,
    });
    const decision = await reviewer.review(input([user("hi")]));
    expect(decision.action).toBe("allow");
    expect(decisionModel.requests).toHaveLength(4);
    expect(waits).toEqual([100, 200, 400]);
  });

  it("drops with review_failed after the last retry when on_failure = drop", async () => {
    const decisionModel = new FakeProvider({ model: "judge" }); // every call fails: http_500
    const p = policy({ retries: 2 }, { decision: decisionModel });
    const warnings: string[] = [];
    const decision = await new ModelReviewer({
      policies: [p],
      ...quick,
      log: { warn: (line) => warnings.push(line) },
    }).review(input([user("hi Tangerine-1987")]));
    expect(decision).toEqual({
      action: "drop",
      reason: "review_failed",
      policy: "default",
      policy_hash: "a".repeat(64),
      decision_model: "fake/judge",
      failure: { step: "decision", code: "http_500", attempts: 3 },
    });
    expect(decisionModel.requests).toHaveLength(3);
    expect(warnings).toEqual([
      "review policy 'default': the decision model failed after 3 call(s) (http_500); on_failure = drop",
    ]);
    expect(warnings.join()).not.toContain("Tangerine");
  });

  it("skips review when on_failure = skip, naming the step that failed", async () => {
    const redactor = new FakeProvider({ model: "finder" });
    const p = policy({ onFailure: "skip", retries: 0 }, { redactor });
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(
      input([user("the password is Tangerine-1987")]),
    );
    expect(decision).toEqual({
      action: "skipped",
      note: {
        policy: "default",
        policy_hash: "a".repeat(64),
        decision_model: "fake/judge",
        redactor_model: "fake/finder",
        findings: [],
        parts: 1,
        failure: { step: "redactor", code: "http_500", attempts: 1 },
      },
    });
  });

  it("does not retry what sending again cannot fix", async () => {
    const decisionModel = new FakeProvider({
      script: [{ error: new ProviderError("http_401", false) }],
    });
    const decision = await new ModelReviewer({
      policies: [policy({}, { decision: decisionModel })],
      ...quick,
    }).review(input([user("hi")]));
    expect(decision).toMatchObject({
      action: "drop",
      failure: { step: "decision", code: "http_401", attempts: 1 },
    });
  });

  it("never throws for a provider that throws something unexpected", async () => {
    const decisionModel = new FakeProvider({
      script: [
        () => {
          throw new TypeError("boom");
        },
      ],
    });
    const decision = await new ModelReviewer({
      policies: [policy({ retries: 0, onFailure: "skip" }, { decision: decisionModel })],
      ...quick,
    }).review(input([user("hi")]));
    expect(decision).toMatchObject({ action: "skipped", note: { failure: { code: "error" } } });
  });

  it("allows, unrecorded, what no policy covers; the first matching policy reviews", async () => {
    const scoped = policy({ id: "scoped", sources: ["datadog-prod"] });
    const repo = policy({ id: "repo", repos: ["acme/*"], agents: ["claude-code"] });
    const reviewer = new ModelReviewer({ policies: [scoped, repo], ...quick });
    expect(await reviewer.review(input([user("hi")]))).toEqual({ action: "allow" });
    expect(scoped.fakes.decision.requests).toEqual([]);

    const fromRepo = input([user("hi")], { envelope: { project: "acme/api" } });
    expect(reviewer.policyFor(fromRepo)?.id).toBe("repo");
    // The stored session's project counts when the envelope names none (a chunk).
    expect(reviewer.policyFor(input([user("hi")], { session: { project: "acme/web" } }))?.id).toBe(
      "repo",
    );
    expect(
      reviewer.policyFor(input([user("hi")], { envelope: { project: "other/api" } })),
    ).toBeUndefined();
    expect(
      reviewer.policyFor(
        input([user("hi")], { envelope: { project: "acme/api", format: "codex" } }),
      ),
    ).toBeUndefined();
    expect(
      reviewer.policyFor(input([user("hi")], { envelope: { source_id: "datadog-prod" } }))?.id,
    ).toBe("scoped");
  });

  it("records an allow without calling a model when nothing has text", async () => {
    const p = policy();
    const decision = await new ModelReviewer({ policies: [p], ...quick }).review(
      input([
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c", name: "Noop", args: "" }],
          timestamp: ts,
        },
      ]),
    );
    expect(decision).toMatchObject({ action: "allow", note: { parts: 0, findings: [] } });
    expect(p.fakes.decision.requests).toEqual([]);
  });

  it("numbers findings from 0 when the write has no meta record", async () => {
    const decision = await new ModelReviewer({ policies: [policy()], ...quick }).review(
      input([user("pw Tangerine-1987")], { meta: false }),
    );
    expect(decision).toMatchObject({ note: { findings: [{ record: 0 }] } });
  });

  it("turns a decision model's scores into labels with the thresholds, and records them", async () => {
    const scored = new ScoredDecision([{ flag: 0.2, drop: 0.01 }]);
    const allowed = await new ModelReviewer({
      policies: [policy({ decision: { provider: scored, timeoutMs: 500, thresholds } })],
      ...quick,
    }).review(input([user("fix the build")]));
    expect(allowed).toEqual({
      action: "allow",
      note: {
        policy: "default",
        policy_hash: "a".repeat(64),
        decision_model: "scored/m1",
        findings: [],
        parts: 1,
        scores: [{ flag: 0.2, drop: 0.01 }],
      },
    });
    expect(scored.requests[0]?.timeoutMs).toBe(500);

    const p = policy({
      decision: {
        provider: new ScoredDecision([{ flag: 0.7, drop: 0.1 }]),
        timeoutMs: 500,
        thresholds,
      },
    });
    const redacted = await new ModelReviewer({ policies: [p], ...quick }).review(
      input([user("the password is Tangerine-1987")]),
    );
    expect(redacted.action).toBe("redact");
    expect(redacted.action === "redact" && redacted.note?.scores).toEqual([
      { flag: 0.7, drop: 0.1 },
    ]);
    expect(p.fakes.redactor.requests).toHaveLength(1);
  });

  it("drops only at the drop threshold; below it a likely drop is redacted, never allowed", async () => {
    const run = (scores: DecisionScores) =>
      new ModelReviewer({
        policies: [
          policy({
            decision: { provider: new ScoredDecision([scores]), timeoutMs: 500, thresholds },
          }),
        ],
        ...quick,
      }).review(input([user("CUSTOMER TABLE")]));
    expect(await run({ flag: 0.95, drop: 0.92 })).toEqual({
      action: "drop",
      reason: "review_drop",
      policy: "default",
      policy_hash: "a".repeat(64),
      decision_model: "scored/m1",
      scores: [{ flag: 0.95, drop: 0.92 }],
    });
    expect((await run({ flag: 0.95, drop: 0.6 })).action).toBe("redact");
  });

  it("retries scores that are not probabilities, as an answer that does not fit (F3.4)", async () => {
    const scored = new ScoredDecision([
      { flag: 1.4, drop: 0 },
      { flag: 0.1, drop: 0 },
    ]);
    const decision = await new ModelReviewer({
      policies: [policy({ decision: { provider: scored, timeoutMs: 500, thresholds } })],
      ...quick,
    }).review(input([user("hi")]));
    expect(decision.action).toBe("allow");
    expect(scored.requests).toHaveLength(2);
  });

  it("keeps the scores of earlier parts when a later step fails", async () => {
    const scored = new ScoredDecision([
      { flag: 0.1, drop: 0 },
      new ProviderError("timeout", false),
    ]);
    const decision = await new ModelReviewer({
      policies: [
        policy({
          maxInputChars: 1_000,
          onFailure: "skip",
          decision: { provider: scored, timeoutMs: 500, thresholds },
        }),
      ],
      ...quick,
    }).review(input([user("a".repeat(900)), reply("b"), user("c".repeat(900)), reply("d")]));
    expect(decision.action).toBe("skipped");
    expect(decision.action === "skipped" && decision.note?.scores).toEqual([
      { flag: 0.1, drop: 0 },
    ]);
  });

  it("records no scores when a part answered with a label, so entry i is always part i", async () => {
    let call = 0;
    const mixed: DecisionProvider = {
      kind: "mixed",
      model: "m",
      endpoint: "https://mixed.example",
      decide: async () => (call++ === 0 ? { label: "allow" } : { scores: { flag: 0.1, drop: 0 } }),
    };
    const decision = await new ModelReviewer({
      policies: [
        policy({ maxInputChars: 1_000, decision: { provider: mixed, timeoutMs: 500, thresholds } }),
      ],
      ...quick,
    }).review(input([user("a".repeat(900)), reply("b"), user("c".repeat(900)), reply("d")]));
    expect(decision.action).toBe("allow");
    expect(decision.action === "allow" && decision.note?.scores).toBeUndefined();
    expect(call).toBeGreaterThan(1);
  });

  it("records the model version that answered, when the provider names it", async () => {
    const served: DecisionProvider = {
      kind: "typesafe",
      model: "jev-latest",
      endpoint: "https://api.typesafe.ai",
      decide: async () => ({ scores: { flag: 0.1, drop: 0 }, model: "jev-1.14.0" }),
    };
    const decision = await new ModelReviewer({
      policies: [policy({ decision: { provider: served, timeoutMs: 500, thresholds } })],
      ...quick,
    }).review(input([user("hi")]));
    expect(decision.action === "allow" && decision.note?.decision_model).toBe(
      "typesafe/jev-1.14.0",
    );
  });

  it("splits a part until each call is within its input-token budget, counting only what may be over", async () => {
    // Dense text: two tokens a character, under the three bytes each takes in UTF-8.
    const tokens = (request: { user: string }) => request.user.length * 2;
    const decision = new FakeProvider({ model: "judge", keywords: KEYWORDS, countTokens: tokens });
    const redactor = new FakeProvider({ model: "finder", keywords: KEYWORDS, countTokens: tokens });
    const p = policy({}, { decision, redactor });
    const budgeted: Policy = {
      ...p,
      decision: { ...p.decision, maxInputTokens: 20_000 },
      redactor: { ...p.redactor, maxInputTokens: 20_000 },
    };
    const long = `${"日本語".repeat(5_000)} Tangerine-1987 ${"日本語".repeat(3_000)}`;
    const result = await new ModelReviewer({ policies: [budgeted] }).review(
      input([user("first"), reply(long), user("short"), reply("fine")]),
    );
    expect(result.action).toBe("redact");
    expect(decision.counted.length).toBeGreaterThan(0);
    for (const r of [...decision.calls("decision"), ...redactor.calls("findings")]) {
      expect(tokens(r)).toBeLessThanOrEqual(20_000);
    }
    expect(result.action === "redact" && result.note?.parts).toBeGreaterThan(1);
    expect(result.action === "redact" && JSON.stringify(result.records)).toContain(
      "[redacted:secret]",
    );
    // Ordinary text small enough in bytes is never counted, and parts are sized to stay so.
    const counted = decision.counted.length;
    const plain = await new ModelReviewer({ policies: [budgeted] }).review(
      input([user("hello"), reply("words ".repeat(5_000))]),
    );
    expect(plain.action).toBe("allow");
    expect(decision.counted.length).toBe(counted);
  });

  it("drops with review_failed (too_long) when one entry cannot be split under the budget", async () => {
    const decision = new FakeProvider({ keywords: KEYWORDS, countTokens: () => 1_000_000 });
    const p = policy({ retries: 0 }, { decision });
    // A prompt as long as the budget: no part, however small, is within it by its bytes alone.
    const budgeted: Policy = {
      ...p,
      decision: {
        provider: new LlmDecision(decision, "judge ".repeat(2_000), 100),
        timeoutMs: 1_000,
        maxInputTokens: 10_000,
      },
    };
    const result = await new ModelReviewer({ policies: [budgeted] }).review(
      input([user("x".repeat(5_000))]),
    );
    expect(result).toMatchObject({
      action: "drop",
      reason: "review_failed",
      failure: { step: "decision", code: "too_long" },
    });
    expect(decision.calls("decision")).toEqual([]);
  });
});
