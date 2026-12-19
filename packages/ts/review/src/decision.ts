import type { Thresholds } from "@seshi/config";
import { checkLabel, type Label } from "./apply";
import { DECISION_SCHEMA, decisionSystem, recordsMessage } from "./prompts";
import {
  type CompletionRequest,
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionScores,
  type ModelProvider,
  ProviderError,
} from "./provider";

export type { Thresholds };

/** An LLM as a decision step: today's prompt, schema and label check behind `decide()`, so an
 * LLM policy behaves and hashes as it did before the seam. */
export class LlmDecision implements DecisionProvider {
  readonly kind: string;
  readonly model: string;
  readonly endpoint: string;

  constructor(
    readonly llm: ModelProvider,
    readonly prompt: string,
    readonly maxTokens: number,
  ) {
    this.kind = llm.kind;
    this.model = llm.model;
    this.endpoint = llm.endpoint;
  }

  /** What `decide` sends the LLM for these records. */
  request(request: DecisionRequest): CompletionRequest {
    return {
      system: decisionSystem(this.prompt),
      user: recordsMessage(request.records),
      schema: DECISION_SCHEMA,
      schemaName: "decision",
      maxTokens: this.maxTokens,
      timeoutMs: request.timeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
    };
  }

  async decide(request: DecisionRequest): Promise<DecisionAnswer> {
    const answer = await this.llm.complete(this.request(request));
    return { label: checkLabel(answer) };
  }
}

const probability = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;

/** A decision model's scores, or `invalid_answer` (retried, F3.4) when either is not a
 * probability. */
export function checkScores(scores: unknown): DecisionScores {
  if (typeof scores === "object" && scores !== null) {
    const { flag, drop } = scores as { flag?: unknown; drop?: unknown };
    if (probability(flag) && probability(drop)) return { flag, drop };
  }
  throw new ProviderError(
    "invalid_answer",
    true,
    "the decision model's scores are not two probabilities",
  );
}

/** The label for one part, and a decision model's checked scores (only `flag` and `drop`, so
 * nothing else a provider adds reaches a record). An LLM's label is checked like any answer;
 * scores need the policy's thresholds. A part likely to need dropping but below the drop
 * threshold is redacted, never allowed, even if the model scored `flag` lower than `drop`. */
export function labelOf(
  answer: DecisionAnswer,
  thresholds: Thresholds | undefined,
): { label: Label; scores?: DecisionScores } {
  if (answer.scores === undefined) return { label: checkLabel({ label: answer.label }) };
  if (!thresholds) {
    throw new ProviderError(
      "no_thresholds",
      false,
      "a decision step that answers with scores needs thresholds",
    );
  }
  const scores = checkScores(answer.scores);
  if (scores.drop >= thresholds.drop) return { label: "drop", scores };
  if (Math.max(scores.flag, scores.drop) >= thresholds.redact) return { label: "redact", scores };
  return { label: "allow", scores };
}
