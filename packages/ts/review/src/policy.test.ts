import { type ReviewPolicy, reviewSection } from "@seshi/config";
import { describe, expect, it } from "vitest";
import { AnthropicProvider } from "./anthropic";
import { reviewerFromConfig } from "./build";
import { LlmDecision } from "./decision";
import { GeminiDecisions } from "./gemini-decisions";
import { OpenAiCompatibleProvider } from "./openai";
import { OpenAiDecisions } from "./openai-decisions";
import { OpenRouterDecisions } from "./openrouter-decisions";
import { loadPolicy, matches, policyHash, providerFactory, ReviewSetupError } from "./policy";
import { DEFAULT_CATEGORIES, DEFAULT_DECISION_PROMPT, DEFAULT_REDACTOR_PROMPT } from "./prompts";
import { FakeProvider } from "./testing";
import { TypeSafeDecision } from "./typesafe";

const parse = (policies: unknown[]): ReviewPolicy[] => reviewSection.parse({ policies }).policies;
const one = (policy: Record<string, unknown>) =>
  parse([{ id: "p", decision: { api_key: "sk-test" }, ...policy }])[0] as ReviewPolicy;
const fakes = () => new FakeProvider();

describe("loadPolicy", () => {
  it("uses seshi's default prompts and categories and the real providers (F3.5)", async () => {
    const policy = await loadPolicy(one({}));
    expect(policy.decision.provider).toBeInstanceOf(LlmDecision);
    expect((policy.decision.provider as LlmDecision).prompt).toBe(DEFAULT_DECISION_PROMPT);
    expect(policy.redactor.prompt).toBe(DEFAULT_REDACTOR_PROMPT);
    expect(policy.redactor.categories).toEqual(DEFAULT_CATEGORIES);
    expect((policy.decision.provider as LlmDecision).llm).toBeInstanceOf(AnthropicProvider);
    expect(policy.decision.provider).toMatchObject({
      model: "claude-haiku-5-5",
      endpoint: "https://api.anthropic.com",
    });
    expect(policy).toMatchObject({ onFailure: "drop", retries: 3, maxInputChars: 100_000 });
    expect(policy.hash).toMatch(/^[0-9a-f]{64}$/);
    // Anthropic counts tokens, so both steps carry Haiku's 100k-token budget.
    expect(policy.decision.maxInputTokens).toBe(100_000);
    expect(policy.redactor.maxInputTokens).toBe(100_000);
  });

  it("budgets only steps whose provider counts tokens, and hashes a budget set away from the default", async () => {
    const local = await loadPolicy(
      one({
        redactor: { provider: "openai-compatible", model: "local", base_url: "http://gpu:8000/v1" },
      }),
    );
    expect(local.redactor.maxInputTokens).toBeUndefined();
    const hash = async (decision: Record<string, unknown>) =>
      (await loadPolicy(one({ decision: { api_key: "sk-test", ...decision } }))).hash;
    const base = await hash({});
    expect(await hash({ max_input_tokens: 100_000 })).toBe(base);
    expect(await hash({ max_input_tokens: 50_000 })).not.toBe(base);
    const lowered = await loadPolicy(
      one({ decision: { api_key: "sk-test", max_input_tokens: 50_000 } }),
    );
    // The redactor inherits the decision step's budget, as it does its model.
    expect(lowered.redactor.maxInputTokens).toBe(50_000);
  });

  it("reads prompt files, and builds an OpenAI-compatible redactor", async () => {
    const read: string[] = [];
    const policy = await loadPolicy(
      one({
        decision: { api_key: "sk-test", prompt_file: "/etc/seshi/decision.md" },
        redactor: {
          provider: "openai-compatible",
          model: "local",
          base_url: "http://gpu:8000/v1",
          prompt: "find secrets",
          categories: [{ name: "pii", description: "personal data" }],
        },
      }),
      {
        readFile: async (path) => {
          read.push(path);
          return "our own decision prompt";
        },
      },
    );
    expect(read).toEqual(["/etc/seshi/decision.md"]);
    expect((policy.decision.provider as LlmDecision).prompt).toBe("our own decision prompt");
    expect(policy.redactor.prompt).toBe("find secrets");
    expect(policy.redactor.provider).toBeInstanceOf(OpenAiCompatibleProvider);
    expect(policy.redactor.categories.map((c) => c.name)).toEqual(["pii"]);
  });

  it("refuses a prompt file it cannot read, or an empty one", async () => {
    const policy = one({ decision: { api_key: "k", prompt_file: "/nope" } });
    await expect(
      loadPolicy(policy, {
        readFile: async () => {
          throw new Error("ENOENT");
        },
      }),
    ).rejects.toThrow(
      new ReviewSetupError("review policy 'p' decision: cannot read prompt_file /nope: ENOENT"),
    );
    await expect(loadPolicy(policy, { readFile: async () => "  \n" })).rejects.toThrow(
      "prompt_file /nope is empty",
    );
  });

  it("hashes what changes what is judged, never the key", async () => {
    const hash = async (policy: Record<string, unknown>) =>
      (await loadPolicy(one(policy), { providers: fakes })).hash;
    const base = await hash({});
    expect(await hash({})).toBe(base);
    expect(await hash({ decision: { api_key: "another-key" } })).toBe(base);
    for (const change of [
      { decision: { api_key: "k", prompt: "be strict" } },
      { decision: { api_key: "k", model: "claude-sonnet-5-5" } },
      { decision: { api_key: "k", effort: "low" } },
      { redactor: { categories: [{ name: "pii", description: "x" }] } },
      { on_failure: "skip" },
      { retries: 1 },
      { sources: ["upload"] },
      { max_input_chars: 5_000 },
      { drop_when: ["anything about Project Falcon"] },
    ]) {
      expect(await hash(change)).not.toBe(base);
    }
  });

  it("pins the default policy's hash", async () => {
    // The seam itself leaves a policy's hash alone; only the default prompt's text moves it. It
    // moved from 807e750d… and then from 9398edab… when the default drop cases changed (the second
    // time to name layoffs and terminations). Change it on purpose.
    const policy = await loadPolicy(one({}), { providers: fakes });
    expect(policy.hash).toBe("81943c90fa71a7105d871d44d6260057cc67fbb0cfba09285f5e4aab84ce2249");
  });

  it("builds the decision prompt from drop_when and the redactor's categories", async () => {
    const policy = await loadPolicy(
      one({
        drop_when: ["anything about Project Falcon", "HR discussion about a named person"],
        redactor: { categories: [{ name: "pii", description: "personal data" }] },
      }),
      { providers: fakes },
    );
    const prompt = (policy.decision.provider as LlmDecision).prompt;
    expect(prompt).toContain("  - pii: personal data");
    expect(prompt).toContain(
      "  - anything about Project Falcon\n  - HR discussion about a named person",
    );
    expect(prompt).toContain("Choose drop only when the records match one of the cases listed");
    expect(prompt).not.toBe(DEFAULT_DECISION_PROMPT);
  });

  it("builds typesafe as the decision step, with its thresholds and seshi's instructions", async () => {
    const jev = {
      decision: { provider: "typesafe", api_key: "ts-key" },
      redactor: { provider: "anthropic", api_key: "sk-ant" },
    };
    const policy = await loadPolicy(one({ ...jev, drop_when: ["anything about Project Falcon"] }));
    expect(policy.decision.provider).toBeInstanceOf(TypeSafeDecision);
    expect(policy.decision).toMatchObject({
      timeoutMs: 10_000,
      thresholds: { drop: 0.85, redact: 0.5 },
    });
    expect(policy.decision.provider).toMatchObject({
      kind: "typesafe",
      model: "jev-latest",
      endpoint: "https://api.typesafe.ai",
    });
    const instructions = (policy.decision.provider as TypeSafeDecision).instructions;
    expect(instructions).toContain(
      "Records should not be stored at all when they are, or contain, any of: anything about Project Falcon.",
    );
    expect(instructions).toContain("secret: Credentials of any kind");
    expect(instructions).toContain("Choose redact only when you can point to specific text");
    expect(policy.maxInputChars).toBe(40_000);

    const long = await loadPolicy(
      one({ ...jev, decision: { ...jev.decision, long_context: true } }),
    );
    expect(long.maxInputChars).toBe(100_000);
  });

  it("builds openai-decisions as the decision step, with its own thresholds", async () => {
    const policy = await loadPolicy(
      one({
        decision: { provider: "openai-decisions", api_key: "sk-openai" },
        redactor: { provider: "anthropic", api_key: "sk-ant" },
      }),
    );
    expect(policy.decision.provider).toBeInstanceOf(OpenAiDecisions);
    expect(policy.decision).toMatchObject({
      timeoutMs: 10_000,
      thresholds: { drop: 0.91, redact: 0.9 },
    });
    expect(policy.decision.provider).toMatchObject({
      kind: "openai-decisions",
      model: "gpt-6-luna",
      endpoint: "https://api.openai.com",
    });
    expect((policy.decision.provider as OpenAiDecisions).instructions).toContain(
      "Choose redact only when you can point to specific text",
    );
    expect(policy.maxInputChars).toBe(100_000);
  });

  it("builds gemini-decisions as the decision step, with its own defaults", async () => {
    const policy = await loadPolicy(
      one({
        decision: { provider: "gemini-decisions", api_key: "gm-key" },
        redactor: { provider: "anthropic", api_key: "sk-ant" },
      }),
    );
    expect(policy.decision.provider).toBeInstanceOf(GeminiDecisions);
    expect(policy.decision).toMatchObject({
      timeoutMs: 10_000,
      thresholds: { drop: 0.75, redact: 0.5 },
    });
    expect(policy.decision.provider).toMatchObject({
      kind: "gemini-decisions",
      model: "gemini-decision-2",
      endpoint: "https://generativelanguage.googleapis.com",
    });
    expect((policy.decision.provider as GeminiDecisions).instructions).toContain(
      "Choose redact only when you can point to specific text",
    );
    expect(policy.maxInputChars).toBe(100_000);
  });

  it("builds openrouter-decisions with a compact question per policy and a question per category", async () => {
    const policy = await loadPolicy(
      one({
        decision: { provider: "openrouter-decisions", api_key: "or-key" },
        redactor: { provider: "anthropic", api_key: "sk-ant" },
      }),
    );
    expect(policy.decision.provider).toBeInstanceOf(OpenRouterDecisions);
    expect(policy.decision).toMatchObject({
      timeoutMs: 10_000,
      thresholds: { drop: 0.7, redact: 0.5 },
    });
    expect(policy.decision.provider).toMatchObject({
      kind: "openrouter-decisions",
      model: "langchain/raven-1",
      endpoint: "https://openrouter.ai",
    });
    const questions = (policy.decision.provider as OpenRouterDecisions).questions;
    expect(Object.keys(questions)).toEqual([
      "label",
      "drop_hr",
      "remove_0",
      "remove_1",
      "remove_2",
    ]);
    expect(questions.label?.instructions).toContain("Choose redact only for specific text");
    expect(policy.maxInputChars).toBe(400_000);
  });

  it("passes drop_when to openrouter-decisions, which then asks no HR question", async () => {
    const policy = await loadPolicy(
      one({
        drop_when: ["customer contracts"],
        decision: { provider: "openrouter-decisions", api_key: "or-key" },
        redactor: { provider: "anthropic", api_key: "sk-ant" },
      }),
    );
    const questions = (policy.decision.provider as OpenRouterDecisions).questions;
    expect(Object.keys(questions)).not.toContain("drop_hr");
    expect(policy.redactorInputChars).toBe(100_000);
    const prompted = await loadPolicy(
      one({
        decision: { provider: "openrouter-decisions", api_key: "or-key", prompt: "Store it." },
        redactor: { provider: "anthropic", api_key: "sk-ant" },
      }),
    );
    expect(
      Object.keys((prompted.decision.provider as OpenRouterDecisions).questions),
    ).not.toContain("drop_hr");
  });

  it("refuses an openrouter-decisions prompt too long for one question", async () => {
    await expect(
      loadPolicy(
        one({
          decision: {
            provider: "openrouter-decisions",
            api_key: "or-key",
            prompt: "x".repeat(3_000),
          },
          redactor: { provider: "anthropic", api_key: "sk-ant" },
        }),
      ),
    ).rejects.toThrow(
      /review policy 'p' decision: question 'label' is about \d+ tokens; openrouter-decisions takes at most 500/,
    );
  });

  it("hashes a decision model's effective thresholds and long context", async () => {
    const jev = (decision: Record<string, unknown> = {}) =>
      one({
        decision: { provider: "typesafe", api_key: "ts-key", ...decision },
        redactor: { provider: "anthropic", api_key: "sk-ant" },
      });
    const hash = async (policy: ReviewPolicy) => (await loadPolicy(policy)).hash;
    const base = await hash(jev());
    // The defaults written out are the same policy.
    expect(await hash(jev({ thresholds: { drop: 0.85, redact: 0.5 }, long_context: false }))).toBe(
      base,
    );
    for (const change of [{ thresholds: { redact: 0.6 } }, { long_context: true }]) {
      expect(await hash(jev(change))).not.toBe(base);
    }
  });

  it("names the policy and step when a provider cannot be built", async () => {
    await expect(
      loadPolicy(one({}), {
        providers: () => {
          throw new Error("no such provider");
        },
      }),
    ).rejects.toThrow("review policy 'p' decision: no such provider");
  });
});

describe("providerFactory", () => {
  it("refuses a provider it does not have", () => {
    const factory = providerFactory();
    expect(() =>
      factory(
        {
          provider: "vertex",
          model: "m",
          base_url: undefined,
          api_key: undefined,
          prompt: undefined,
          prompt_file: undefined,
          max_tokens: 1,
          effort: undefined,
          timeout_ms: 1,
        },
        "decision",
        "p",
      ),
    ).toThrow(ReviewSetupError);
  });
});

describe("matches", () => {
  it("matches every scope list it sets; repos are globs", async () => {
    const policy = await loadPolicy(
      one({ sources: ["upload"], agents: ["claude-code", "codex"], repos: ["acme/*", "tools"] }),
      { providers: fakes },
    );
    const scope = { source_id: "upload", format: "codex", project: "acme/api" };
    expect(matches(policy, scope)).toBe(true);
    expect(matches(policy, { ...scope, project: "tools" })).toBe(true);
    expect(matches(policy, { ...scope, project: "acme" })).toBe(false);
    expect(matches(policy, { source_id: "upload", format: "codex" })).toBe(false);
    expect(matches(policy, { ...scope, format: "cursor" })).toBe(false);
    expect(matches(policy, { ...scope, source_id: "s3-logs" })).toBe(false);
  });
});

describe("policyHash", () => {
  it("is stable across key order", () => {
    const policy = one({});
    const steps = {
      decision: { provider: "anthropic", model: "m" },
      redactor: { model: "m", provider: "anthropic" },
    } as never;
    expect(policyHash(policy, steps, { decision: "a", redactor: "b" }, [])).toBe(
      policyHash(policy, steps, { redactor: "b", decision: "a" }, []),
    );
  });
});

describe("reviewerFromConfig", () => {
  it("is off without policies (F3.5)", async () => {
    expect(await reviewerFromConfig({ review: { policies: [] } })).toBeUndefined();
  });

  it("builds a reviewer over every policy, in order", async () => {
    const reviewer = await reviewerFromConfig(
      {
        review: {
          policies: parse([
            { id: "a", decision: { api_key: "k" }, sources: ["upload"] },
            { id: "b", decision: { api_key: "k" } },
          ]),
        },
      },
      { providers: fakes },
    );
    expect(reviewer?.policies.map((p) => p.id)).toEqual(["a", "b"]);
  });
});
