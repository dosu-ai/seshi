import * as z from "zod";
import { reviewSecret, type Secret } from "../secret";
import { duration } from "../units";
import { httpUrl } from "./common";

export const PROVIDERS = [
  "anthropic",
  "bedrock",
  "vertex",
  "openai-compatible",
  "typesafe",
  "openai-decisions",
  "gemini-decisions",
  "openrouter-decisions",
] as const;
export type ReviewProvider = (typeof PROVIDERS)[number];

export const BUILT_PROVIDERS: readonly ReviewProvider[] = [
  "anthropic",
  "openai-compatible",
  "typesafe",
  "openai-decisions",
  "gemini-decisions",
  "openrouter-decisions",
];

/** Decision models: they answer the decision step with probabilities and write no text, so
 * they cannot be a redactor. */
export const DECISION_PROVIDERS: readonly ReviewProvider[] = [
  "typesafe",
  "openai-decisions",
  "gemini-decisions",
  "openrouter-decisions",
];

export function decidesOnly(provider: ReviewProvider): boolean {
  return DECISION_PROVIDERS.includes(provider);
}

export const DEFAULT_REVIEW_MODEL = "claude-haiku-5-5";

/** Each provider's model when a step names none; a provider not listed needs a model. */
/** The one model openrouter-decisions was evaluated with: its part size and thresholds are
 * tuned for it. */
export const RAVEN_MODEL = "langchain/raven-1";

export const DEFAULT_MODELS: Readonly<Partial<Record<ReviewProvider, string>>> = {
  anthropic: DEFAULT_REVIEW_MODEL,
  typesafe: "jev-latest",
  "openai-decisions": "gpt-6-luna",
  "gemini-decisions": "gemini-decision-2",
  "openrouter-decisions": RAVEN_MODEL,
};

export const DEFAULT_BASE_URLS: Readonly<Partial<Record<ReviewProvider, string>>> = {
  anthropic: "https://api.anthropic.com",
  "openai-compatible": "https://api.openai.com/v1",
  typesafe: "https://api.typesafe.ai",
  "openai-decisions": "https://api.openai.com/v1",
  "gemini-decisions": "https://generativelanguage.googleapis.com/v1beta",
  "openrouter-decisions": "https://openrouter.ai/api/v1",
};

/** Where a decision model's scores become a label (F3.1): drop at `drop` or above, else redact
 * at `redact` or above, else allow. */
export interface Thresholds {
  drop: number;
  redact: number;
}

/** Each decision model's thresholds when a policy sets none, from the eval in
 * docs/seshi/decision-models.md. Jev's drop scores fall a little as a policy lists more drop
 * cases (0.88 on true drops with five cases), while it never scored ordinary work above 0.8, so
 * drop sits between them. OpenAI's probabilities run higher on the same parts: it flags with
 * confidence, so its redact threshold is high, and its drop threshold sits just above it.
 * Gemini's values were set on Gemini Decision 1 and rechecked on Gemini Decision 2, which
 * scored true drops well above 0.75 and everything else well below 0.5
 * (docs/model-review-tuning.md).
 * raven-1 (openrouter-decisions) was tuned on the synthetic set in
 * packages/ts/review/testdata/decision-eval: drop at 0.7 caught more drops than 0.75 with no more
 * false drops (docs/model-review-tuning.md).
 * A likely drop below the drop threshold is still redacted, never allowed. */
export const DEFAULT_THRESHOLDS: Readonly<Partial<Record<ReviewProvider, Thresholds>>> = {
  typesafe: { drop: 0.85, redact: 0.5 },
  "openai-decisions": { drop: 0.91, redact: 0.9 },
  "gemini-decisions": { drop: 0.75, redact: 0.5 },
  "openrouter-decisions": { drop: 0.7, redact: 0.5 },
};

/** A decision model's call is fast; a hung one should fail over to a retry sooner. */
export const DEFAULT_DECISION_MODEL_TIMEOUT_MS = 10_000;

/** Jev with long context reads parts up to 100,000 characters and answers more slowly. */
export const DEFAULT_LONG_CONTEXT_TIMEOUT_MS = 30_000;

/** Record text per call to Jev without long context: its default limit is 32k tokens a
 * question, and 40,000 characters stayed under it on the densest parts measured. */
export const TYPESAFE_SHORT_CONTEXT_CHARS = 40_000;

/** Record text per call to openrouter-decisions (about 125k tokens): raven-1 leaked no needle in
 * parts up to 525,000 characters and leaked at 700,000. */
export const OPENROUTER_PART_CHARS = 400_000;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export const DEFAULT_REVIEW_TIMEOUT_MS = 60_000;
export const DEFAULT_DECISION_MAX_TOKENS = 4_096;
export const DEFAULT_REDACTOR_MAX_TOKENS = 16_000;
export const DEFAULT_MAX_INPUT_CHARS = 100_000;

/** Input tokens per anthropic call: Haiku's lower rate card covers prompts up to 100k tokens. */
export const DEFAULT_MAX_INPUT_TOKENS = 100_000;

const modelStep = z.strictObject({
  provider: z
    .enum(PROVIDERS)
    .optional()
    .describe(
      "Who runs the model; review sends envelopes there (F3.5). anthropic by default; the redactor defaults to the decision step's.",
    ),
  model: z
    .string()
    .min(1)
    .optional()
    .describe(
      `The model name at that provider; ${DEFAULT_REVIEW_MODEL} on anthropic by default, required for other providers.`,
    ),
  prompt: z
    .string()
    .min(1)
    .optional()
    .describe("The prompt, inline; seshi's default prompt when neither is set."),
  prompt_file: z
    .string()
    .min(1)
    .optional()
    .describe("The prompt, from a file read at start and again on every config reload."),
  api_key: reviewSecret()
    .optional()
    .describe(
      `The provider key. Required for anthropic and the decision models (${DECISION_PROVIDERS.join(", ")}), and for openai-compatible without a base_url.`,
    ),
  base_url: httpUrl
    .optional()
    .describe(
      "The provider's endpoint: a proxy, an OpenAI-compatible server or a local model. The provider's public API by default.",
    ),
  max_tokens: z
    .int()
    .positive()
    .optional()
    .describe(
      `The output cap of one call; ${DEFAULT_DECISION_MAX_TOKENS} for the decision model, ${DEFAULT_REDACTOR_MAX_TOKENS} for the redactor.`,
    ),
  effort: z
    .enum(EFFORTS)
    .optional()
    .describe(
      "anthropic only: output_config.effort for the model; the model's own default when unset.",
    ),
  timeout: duration()
    .optional()
    .describe(
      "How long one call may take before it counts as failed; 60s by default, 10s for a decision model.",
    ),
  max_input_tokens: z
    .int()
    .min(10_000)
    .optional()
    .describe(
      `anthropic only: the most input tokens one call may send, prompt included; seshi counts a part's tokens before sending it and splits a part that is over. ${DEFAULT_MAX_INPUT_TOKENS} by default.`,
    ),
});

const probability = z.number().gt(0).max(1);

const category = z.strictObject({
  name: z
    .string()
    .regex(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/, "lower-case letters and digits, joined by - or _")
    .max(40)
    .describe("The category's name; redacted text becomes [redacted:<name>]."),
  description: z.string().min(1).describe("What belongs in it, for the redactor."),
  examples: z.array(z.string()).default([]).describe("Examples of such text, for the redactor."),
});

const onePrompt = (step: { prompt?: string; prompt_file?: string }) =>
  !(step.prompt !== undefined && step.prompt_file !== undefined);

const policyBase = z.strictObject({
  id: z.string().min(1).describe("The policy's name."),
  sources: z
    .array(z.string().min(1))
    .default([])
    .describe("Source ids it applies to; all when empty."),
  agents: z
    .array(z.string().min(1))
    .default([])
    .describe("Agents (formats) it applies to; all when empty."),
  repos: z
    .array(z.string().min(1))
    .default([])
    .describe(
      "Repositories (the session's project) it applies to, as globs; all when empty. A session without a project matches only a policy with no repos.",
    ),
  on_failure: z
    .enum(["drop", "skip"])
    .default("drop")
    .describe(
      "After the last retry: drop the envelope, or store it with regex redaction only (F3.4).",
    ),
  retries: z
    .int()
    .nonnegative()
    .max(10)
    .default(3)
    .describe("Retries of a failed model call, or of an answer that does not fit (F3.4)."),
  max_input_chars: z
    .int()
    .min(1_000)
    .optional()
    .describe(
      `Record text per model call; a longer envelope is split by turn (F3.7). ${DEFAULT_MAX_INPUT_CHARS} by default, ${TYPESAFE_SHORT_CONTEXT_CHARS} for typesafe unless long_context = true, ${OPENROUTER_PART_CHARS} for openrouter-decisions with ${RAVEN_MODEL}.`,
    ),
  drop_when: z
    .array(z.string().trim().regex(/\S/, "not blank"))
    .default([])
    .describe(
      "What must never be stored, one plain-language case each: the decision step drops records that match one, and the redactor's categories catch the rest. seshi's four default cases when empty. Not with a decision prompt or prompt_file, which replaces it.",
    ),
  decision: modelStep
    .extend({
      long_context: z
        .boolean()
        .optional()
        .describe(
          "typesafe only: send Jev's long-context header (262k tokens a question) and keep 100,000-character parts. false by default: Jev's 32k-token limit, parts of 40,000 characters, faster answers.",
        ),
      thresholds: z
        .strictObject({
          drop: probability
            .optional()
            .describe(
              "Drop a part whose drop score is at least this; each decision model's own default.",
            ),
          redact: probability
            .optional()
            .describe(
              "Otherwise redact a part whose flag or drop score is at least this; each decision model's own default.",
            ),
        })
        .optional()
        .describe(
          "Decision models only: where their scores become a label. A likely drop below the drop threshold is redacted, never allowed.",
        ),
    })
    .refine(onePrompt, "prompt or prompt_file, not both")
    .prefault({})
    .describe("The decision model: allow, redact or drop (F3.1)."),
  redactor: modelStep
    .extend({
      categories: z
        .array(category)
        .default([])
        .describe("What the redactor looks for; seshi's default categories when empty."),
    })
    .refine(onePrompt, "prompt or prompt_file, not both")
    .prefault({})
    .describe("The redactor LLM, called only for redact (F3.1)."),
});

export type ReviewPolicy = z.output<typeof policyBase>;
export type ReviewStepConfig = ReviewPolicy["decision"];
export type ReviewCategory = ReviewPolicy["redactor"]["categories"][number];

export interface ResolvedStep {
  provider: ReviewProvider;
  model: string;
  base_url: string | undefined;
  api_key: Secret | undefined;
  prompt: string | undefined;
  prompt_file: string | undefined;
  max_tokens: number;
  effort: (typeof EFFORTS)[number] | undefined;
  timeout_ms: number;
  /** anthropic only: the most input tokens one call may send. */
  max_input_tokens?: number;
  /** Decision models only: the long-context header (typesafe). */
  long_context?: boolean;
  /** Decision models only: the effective thresholds, the policy's over the provider's. */
  thresholds?: Thresholds;
}

/** Record text per model call: the policy's, or the default for its decision provider. */
export function maxInputCharsOf(policy: ReviewPolicy): number {
  if (policy.max_input_chars !== undefined) return policy.max_input_chars;
  const d = policy.decision;
  if (d.provider === "typesafe" && d.long_context !== true) return TYPESAFE_SHORT_CONTEXT_CHARS;
  if (d.provider === "openrouter-decisions" && (d.model ?? RAVEN_MODEL) === RAVEN_MODEL) {
    return OPENROUTER_PART_CHARS;
  }
  return DEFAULT_MAX_INPUT_CHARS;
}

/** Record text per redactor call: the policy's, else the default, so a decision model's longer
 * default parts are split again before the redactor sees them. */
export function redactorInputCharsOf(policy: ReviewPolicy): number {
  return policy.max_input_chars ?? DEFAULT_MAX_INPUT_CHARS;
}

/** The prompt files review policies read: what `server.watch_config` watches besides the
 * config file and the rule packs. */
export function reviewPromptFiles(review: { policies: readonly ReviewPolicy[] }): string[] {
  return review.policies.flatMap((policy) =>
    [policy.decision.prompt_file, policy.redactor.prompt_file].filter(
      (file): file is string => file !== undefined,
    ),
  );
}

export function resolveSteps(policy: ReviewPolicy): {
  decision: ResolvedStep;
  redactor: ResolvedStep;
} {
  const d = policy.decision;
  const decisionProvider = d.provider ?? "anthropic";
  const scored = DEFAULT_THRESHOLDS[decisionProvider];
  const decision: ResolvedStep = {
    provider: decisionProvider,
    model: d.model ?? DEFAULT_MODELS[decisionProvider] ?? DEFAULT_REVIEW_MODEL,
    base_url: d.base_url ?? DEFAULT_BASE_URLS[decisionProvider],
    api_key: d.api_key,
    prompt: d.prompt,
    prompt_file: d.prompt_file,
    max_tokens: d.max_tokens ?? DEFAULT_DECISION_MAX_TOKENS,
    effort: d.effort,
    timeout_ms: d.timeout ?? decisionTimeoutOf(decisionProvider, d.long_context),
    ...(decisionProvider === "anthropic"
      ? { max_input_tokens: d.max_input_tokens ?? DEFAULT_MAX_INPUT_TOKENS }
      : {}),
    ...(decisionProvider === "typesafe" ? { long_context: d.long_context ?? false } : {}),
    ...(scored ? { thresholds: thresholdsOf(scored, d.thresholds) } : {}),
  };
  const r = policy.redactor;
  // A decision model writes no text, so a redactor never inherits one: it must name its own.
  const inherits =
    !decidesOnly(decisionProvider) && (r.provider === undefined || r.provider === decisionProvider);
  const redactorProvider = r.provider ?? decisionProvider;
  const base_url =
    r.base_url ?? (inherits ? decision.base_url : DEFAULT_BASE_URLS[redactorProvider]);
  const sameEndpoint = inherits && base_url === decision.base_url;
  const redactor: ResolvedStep = {
    provider: redactorProvider,
    model: r.model ?? (inherits ? decision.model : DEFAULT_REVIEW_MODEL),
    base_url,
    api_key: r.api_key ?? (sameEndpoint ? decision.api_key : undefined),
    prompt: r.prompt,
    prompt_file: r.prompt_file,
    max_tokens: r.max_tokens ?? DEFAULT_REDACTOR_MAX_TOKENS,
    effort: r.effort ?? (inherits ? decision.effort : undefined),
    timeout_ms: r.timeout ?? (inherits ? decision.timeout_ms : DEFAULT_REVIEW_TIMEOUT_MS),
    ...(redactorProvider === "anthropic"
      ? {
          max_input_tokens:
            r.max_input_tokens ??
            (inherits ? decision.max_input_tokens : undefined) ??
            DEFAULT_MAX_INPUT_TOKENS,
        }
      : {}),
  };
  return { decision, redactor };
}

type DecisionStepConfig = ReviewPolicy["decision"];

/** The policy's thresholds over the provider's. A policy that lowers only `drop` below the
 * provider's `redact` brings `redact` down with it, so a likely drop is still redacted. */
function thresholdsOf(defaults: Thresholds, own: Partial<Thresholds> | undefined): Thresholds {
  const drop = own?.drop ?? defaults.drop;
  return { drop, redact: own?.redact ?? Math.min(defaults.redact, drop) };
}

function decisionTimeoutOf(provider: ReviewProvider, longContext: boolean | undefined): number {
  if (!decidesOnly(provider)) return DEFAULT_REVIEW_TIMEOUT_MS;
  if (provider === "typesafe" && longContext === true) return DEFAULT_LONG_CONTEXT_TIMEOUT_MS;
  return DEFAULT_DECISION_MODEL_TIMEOUT_MS;
}

function stepProblem(
  step: ResolvedStep,
  own: ReviewStepConfig | DecisionStepConfig,
  role: "decision" | "redactor",
): string | undefined {
  if (!BUILT_PROVIDERS.includes(step.provider)) {
    return `provider ${step.provider} is not built yet (F3.5): use anthropic, or reach it through an openai-compatible gateway`;
  }
  if (role === "redactor" && decidesOnly(step.provider)) {
    return `${step.provider} makes decisions only; name the redactor's provider`;
  }
  if (DEFAULT_MODELS[step.provider] === undefined && own.model === undefined) {
    const inherited = step.model !== DEFAULT_REVIEW_MODEL;
    if (!inherited) return `${step.provider} needs a model`;
  }
  if ((step.provider === "anthropic" || decidesOnly(step.provider)) && step.api_key === undefined) {
    return `${step.provider} needs an api_key (review is off until a provider key is given)`;
  }
  if (
    step.provider === "openai-compatible" &&
    step.api_key === undefined &&
    step.base_url === DEFAULT_BASE_URLS["openai-compatible"]
  ) {
    return "openai-compatible needs an api_key, or a base_url for a server that takes none";
  }
  if (step.effort !== undefined && step.provider !== "anthropic") {
    return "effort applies to anthropic only";
  }
  if (own.max_input_tokens !== undefined && step.provider !== "anthropic") {
    return "max_input_tokens applies to anthropic only: seshi counts tokens with Anthropic's API";
  }
  if (decidesOnly(step.provider) && own.max_tokens !== undefined) {
    return `${step.provider} writes no text, so max_tokens does not apply`;
  }
  const decisionOwn = role === "decision" ? (own as DecisionStepConfig) : undefined;
  if (decisionOwn?.thresholds !== undefined && !decidesOnly(step.provider)) {
    return `thresholds apply to decision models only (${DECISION_PROVIDERS.join(", ")}): an LLM answers with its own label`;
  }
  if (decisionOwn?.long_context !== undefined && step.provider !== "typesafe") {
    return "long_context applies to typesafe only";
  }
  if (step.thresholds && step.thresholds.redact > step.thresholds.drop) {
    return `thresholds.redact (${step.thresholds.redact}) is above thresholds.drop (${step.thresholds.drop}): a likely drop would be allowed`;
  }
  return undefined;
}

export const reviewPolicy = policyBase
  .superRefine((policy, ctx) => {
    const steps = resolveSteps(policy);
    const decision = stepProblem(steps.decision, policy.decision, "decision");
    if (decision) ctx.addIssue({ code: "custom", path: ["decision"], message: decision });
    const redactor = stepProblem(steps.redactor, policy.redactor, "redactor");
    if (redactor && redactor !== decision) {
      ctx.addIssue({ code: "custom", path: ["redactor"], message: redactor });
    }
    if (
      steps.decision.provider === "typesafe" &&
      steps.decision.long_context === false &&
      policy.max_input_chars !== undefined &&
      policy.max_input_chars > TYPESAFE_SHORT_CONTEXT_CHARS
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["max_input_chars"],
        message: `typesafe without long_context reads at most ${TYPESAFE_SHORT_CONTEXT_CHARS} characters a call: lower max_input_chars, or set long_context = true`,
      });
    }
    if (
      policy.drop_when.length > 0 &&
      (policy.decision.prompt !== undefined || policy.decision.prompt_file !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["drop_when"],
        message:
          "drop_when or a decision prompt, not both: the prompt replaces what seshi builds from drop_when",
      });
    }
    const names = new Set<string>();
    policy.redactor.categories.forEach((c, i) => {
      if (names.has(c.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["redactor", "categories", i, "name"],
          message: `category '${c.name}' is named twice`,
        });
      }
      names.add(c.name);
    });
  })
  .describe("A review policy (F3.3). The first policy that matches an envelope reviews it.");

export const reviewSection = z
  .strictObject({
    policies: z
      .array(reviewPolicy)
      .default([])
      .describe("Review policies, first match wins; none means no model review."),
    required: z
      .boolean()
      .default(false)
      .describe(
        "Serverless mode (F11): when a policy's key cannot be found on a laptop, keep its sessions there until one is set. false stores them with regex redaction only, recorded as skipped.",
      ),
  })
  .prefault({})
  .describe("Model review (F3).");

export type ReviewSection = z.output<typeof reviewSection>;
