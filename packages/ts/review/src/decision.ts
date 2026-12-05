import { checkLabel, type Label } from "./apply";
import { DECISION_SCHEMA, decisionSystem, recordsMessage } from "./prompts";
import {
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionScores,
  type ModelProvider,
  ProviderError,
} from "./provider";

/** Where a decision model's scores turn into a label: drop at `drop` or above, otherwise
 * redact at `redact` or above, otherwise allow. */
export interface Thresholds {
  drop: number;
  redact: number;
}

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

  async decide(request: DecisionRequest): Promise<DecisionAnswer> {
    const answer = await this.llm.complete({
      system: decisionSystem(this.prompt),
      user: recordsMessage(request.records),
      schema: DECISION_SCHEMA,
      schemaName: "decision",
      maxTokens: this.maxTokens,
      timeoutMs: request.timeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
    });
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

/** The label for one part. An LLM's label stands; scores need the policy's thresholds. A part
 * that scored high on `drop` but below its threshold has a high `flag` too, so it is redacted,
 * never allowed. */
export function labelOf(answer: DecisionAnswer, thresholds: Thresholds | undefined): Label {
  if (answer.label !== undefined) return answer.label;
  if (!thresholds) throw new Error("a decision step that answers with scores needs thresholds");
  const scores = checkScores(answer.scores);
  if (scores.drop >= thresholds.drop) return "drop";
  if (scores.flag >= thresholds.redact) return "redact";
  return "allow";
}
