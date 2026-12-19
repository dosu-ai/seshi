import { createHash } from "node:crypto";
import {
  DEFAULT_MAX_INPUT_TOKENS,
  decidesOnly,
  maxInputCharsOf,
  type ResolvedStep,
  type ReviewCategory,
  type ReviewPolicy,
  type ReviewProvider,
  redactorInputCharsOf,
  resolveSteps,
} from "@seshi/config";
import { canonicalJson } from "@seshi/model";
import { AnthropicProvider } from "./anthropic";
import { LlmDecision, type Thresholds } from "./decision";
import { GeminiDecisions } from "./gemini-decisions";
import { OpenAiCompatibleProvider } from "./openai";
import { OpenAiDecisions } from "./openai-decisions";
import { OpenRouterDecisions } from "./openrouter-decisions";
import {
  compactDecisionInstructions,
  DECISION_MODEL_WRAPPER_VERSION,
  DEFAULT_CATEGORIES,
  DEFAULT_DECISION_PROMPT,
  DEFAULT_REDACTOR_PROMPT,
  decisionModelInstructions,
  listedDecisionPrompt,
  WRAPPER_VERSION,
} from "./prompts";
import type { DecisionProvider, ModelProvider } from "./provider";
import { TypeSafeDecision } from "./typesafe";

export class ReviewSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewSetupError";
  }
}

export interface PolicyStep {
  provider: ModelProvider;
  prompt: string;
  maxTokens: number;
  timeoutMs: number;
  /** Set only when the provider counts tokens: the most input tokens one call may send. */
  maxInputTokens?: number;
}

/** The decision step: anything behind `decide()` (F3.1). `thresholds` turn a decision model's
 * scores into a label; an LLM answers with its own label and has none. */
export interface DecisionStep {
  provider: DecisionProvider;
  timeoutMs: number;
  thresholds?: Thresholds;
  /** An LLM decision step whose provider counts tokens: the most input tokens one call may send. */
  maxInputTokens?: number;
}

export interface Policy {
  id: string;
  hash: string;
  sources: readonly string[];
  agents: readonly string[];
  repos: readonly string[];
  onFailure: "drop" | "skip";
  retries: number;
  maxInputChars: number;
  /** Record text per redactor call: a flagged part longer than this is split before the redactor
   * sees it, so a decision model's long parts do not reach a redactor sized for shorter ones. */
  redactorInputChars: number;
  decision: DecisionStep;
  redactor: PolicyStep & { categories: readonly ReviewCategory[] };
}

export interface PolicyScope {
  source_id: string;
  format: string;
  project?: string;
}

export function matches(policy: Policy, scope: PolicyScope): boolean {
  if (policy.sources.length > 0 && !policy.sources.includes(scope.source_id)) return false;
  if (policy.agents.length > 0 && !policy.agents.includes(scope.format)) return false;
  if (policy.repos.length > 0) {
    const project = scope.project;
    if (!project) return false;
    if (!policy.repos.some((pattern) => new Bun.Glob(pattern).match(project))) return false;
  }
  return true;
}

/** The model a policy's step calls; `policy` is the policy's id. */
export type ProviderFactory = (
  step: ResolvedStep,
  role: "decision" | "redactor",
  policy: string,
) => ModelProvider;

export function providerFactory(fetcher?: typeof fetch): ProviderFactory {
  return (step) => {
    const provider: ReviewProvider = step.provider;
    const base = step.base_url;
    if (provider === "anthropic" && base) {
      const apiKey = step.api_key?.reveal();
      if (!apiKey) throw new ReviewSetupError("anthropic needs an api_key");
      return new AnthropicProvider({
        model: step.model,
        apiKey,
        baseUrl: base,
        ...(step.effort ? { effort: step.effort } : {}),
        ...(fetcher ? { fetch: fetcher } : {}),
      });
    }
    if (provider === "openai-compatible" && base) {
      const apiKey = step.api_key?.reveal();
      return new OpenAiCompatibleProvider({
        model: step.model,
        baseUrl: base,
        ...(apiKey ? { apiKey } : {}),
        ...(fetcher ? { fetch: fetcher } : {}),
      });
    }
    throw new ReviewSetupError(`provider ${provider} is not built yet`);
  };
}

/** The decision model a policy's decision step calls, given the policy's instructions, the
 * redactor's categories and the policy's drop_when (openrouter-decisions asks about each). */
export type DecisionModelFactory = (
  step: ResolvedStep,
  instructions: string,
  policy: string,
  categories?: readonly ReviewCategory[],
  dropWhen?: readonly string[],
) => DecisionProvider;

export function decisionModelFactory(fetcher?: typeof fetch): DecisionModelFactory {
  return (step, instructions, _policy, categories = DEFAULT_CATEGORIES, dropWhen = []) => {
    const kind = step.provider;
    if (!decidesOnly(kind)) {
      throw new ReviewSetupError(`provider ${kind} is not a decision model`);
    }
    if (!step.base_url) throw new ReviewSetupError(`${kind} needs a base_url`);
    const apiKey = step.api_key?.reveal();
    if (!apiKey) throw new ReviewSetupError(`${kind} needs an api_key`);
    const options = {
      model: step.model,
      apiKey,
      baseUrl: step.base_url,
      instructions,
      ...(fetcher ? { fetch: fetcher } : {}),
    };
    if (kind === "typesafe") {
      return new TypeSafeDecision({ ...options, longContext: step.long_context ?? false });
    }
    if (kind === "openrouter-decisions") {
      // The HR question belongs to seshi's default drop cases: a policy that writes its own
      // drop_when or decision prompt replaces them, so it is not asked.
      const hrQuestion =
        dropWhen.length === 0 && step.prompt === undefined && step.prompt_file === undefined;
      return new OpenRouterDecisions({
        ...options,
        questions: "hybrid",
        categories,
        dropWhen,
        hrQuestion,
      });
    }
    return kind === "openai-decisions"
      ? new OpenAiDecisions(options)
      : new GeminiDecisions(options);
  };
}

export interface LoadOptions {
  providers?: ProviderFactory;
  decisionModels?: DecisionModelFactory;
  fetch?: typeof fetch;
  readFile?: (path: string) => Promise<string>;
}

async function promptOf(
  policy: string,
  role: string,
  step: ResolvedStep,
  fallback: string,
  readFile: (path: string) => Promise<string>,
): Promise<string> {
  if (step.prompt !== undefined) return step.prompt;
  if (step.prompt_file === undefined) return fallback;
  let text: string;
  try {
    text = await readFile(step.prompt_file);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new ReviewSetupError(
      `review policy '${policy}' ${role}: cannot read prompt_file ${step.prompt_file}: ${why}`,
    );
  }
  if (text.trim() === "") {
    throw new ReviewSetupError(
      `review policy '${policy}' ${role}: prompt_file ${step.prompt_file} is empty`,
    );
  }
  return text;
}

function stepIdentity(step: ResolvedStep, prompt: string) {
  return {
    provider: step.provider,
    model: step.model,
    base_url: step.base_url,
    prompt,
    max_tokens: step.max_tokens,
    effort: step.effort,
    timeout_ms: step.timeout_ms,
    // Only a budget set away from the default, so every policy keeps the hash it had before.
    ...(step.max_input_tokens !== undefined && step.max_input_tokens !== DEFAULT_MAX_INPUT_TOKENS
      ? { max_input_tokens: step.max_input_tokens }
      : {}),
    // Decision models only, so every LLM step keeps the hash it had before they existed. The
    // thresholds are the effective ones, so a changed default changes the hash.
    ...(decidesOnly(step.provider)
      ? {
          decision_wrapper: DECISION_MODEL_WRAPPER_VERSION,
          long_context: step.long_context,
          thresholds: step.thresholds,
        }
      : {}),
  };
}

export function policyHash(
  policy: ReviewPolicy,
  steps: { decision: ResolvedStep; redactor: ResolvedStep },
  prompts: { decision: string; redactor: string },
  categories: readonly ReviewCategory[],
): string {
  const identity = {
    wrapper: WRAPPER_VERSION,
    // Only when set, so a policy without it keeps the hash it had before drop_when existed.
    ...(policy.drop_when.length > 0 ? { drop_when: policy.drop_when } : {}),
    id: policy.id,
    sources: policy.sources,
    agents: policy.agents,
    repos: policy.repos,
    on_failure: policy.on_failure,
    retries: policy.retries,
    max_input_chars: maxInputCharsOf(policy),
    decision: stepIdentity(steps.decision, prompts.decision),
    redactor: { ...stepIdentity(steps.redactor, prompts.redactor), categories },
  };
  return createHash("sha256").update(canonicalJson(identity)).digest("hex");
}

export async function loadPolicy(policy: ReviewPolicy, options: LoadOptions = {}): Promise<Policy> {
  const steps = resolveSteps(policy);
  const readFile = options.readFile ?? ((path: string) => Bun.file(path).text());
  const providers = options.providers ?? providerFactory(options.fetch);
  const decisionModels = options.decisionModels ?? decisionModelFactory(options.fetch);
  const categories =
    policy.redactor.categories.length > 0 ? policy.redactor.categories : DEFAULT_CATEGORIES;
  const scored = decidesOnly(steps.decision.provider);
  const prompts = {
    decision: await promptOf(
      policy.id,
      "decision",
      steps.decision,
      steps.decision.provider === "openrouter-decisions"
        ? compactDecisionInstructions(policy.drop_when, categories)
        : scored
          ? decisionModelInstructions(policy.drop_when, categories)
          : policy.drop_when.length > 0
            ? listedDecisionPrompt(policy.drop_when, categories)
            : DEFAULT_DECISION_PROMPT,
      readFile,
    ),
    redactor: await promptOf(
      policy.id,
      "redactor",
      steps.redactor,
      DEFAULT_REDACTOR_PROMPT,
      readFile,
    ),
  };
  const setup = <T>(role: "decision" | "redactor", make: () => T): T => {
    try {
      return make();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new ReviewSetupError(`review policy '${policy.id}' ${role}: ${why}`);
    }
  };
  const build = (role: "decision" | "redactor") =>
    setup(role, () => providers(steps[role], role, policy.id));
  const decider: DecisionProvider = scored
    ? setup("decision", () =>
        decisionModels(steps.decision, prompts.decision, policy.id, categories, policy.drop_when),
      )
    : new LlmDecision(build("decision"), prompts.decision, steps.decision.max_tokens);
  const redactor = build("redactor");
  // A budget the provider cannot count is no budget: only anthropic steps carry one.
  const decisionBudget =
    decider instanceof LlmDecision && decider.llm.countTokens
      ? steps.decision.max_input_tokens
      : undefined;
  const redactorBudget = redactor.countTokens ? steps.redactor.max_input_tokens : undefined;
  return {
    id: policy.id,
    hash: policyHash(policy, steps, prompts, categories),
    sources: policy.sources,
    agents: policy.agents,
    repos: policy.repos,
    onFailure: policy.on_failure,
    retries: policy.retries,
    maxInputChars: maxInputCharsOf(policy),
    redactorInputChars: redactorInputCharsOf(policy),
    decision: {
      provider: decider,
      timeoutMs: steps.decision.timeout_ms,
      ...(steps.decision.thresholds ? { thresholds: steps.decision.thresholds } : {}),
      ...(decisionBudget ? { maxInputTokens: decisionBudget } : {}),
    },
    redactor: {
      provider: redactor,
      prompt: prompts.redactor,
      maxTokens: steps.redactor.max_tokens,
      timeoutMs: steps.redactor.timeout_ms,
      ...(redactorBudget ? { maxInputTokens: redactorBudget } : {}),
      categories,
    },
  };
}

export async function loadPolicies(
  policies: readonly ReviewPolicy[],
  options: LoadOptions = {},
): Promise<Policy[]> {
  const out: Policy[] = [];
  for (const policy of policies) out.push(await loadPolicy(policy, options));
  return out;
}
