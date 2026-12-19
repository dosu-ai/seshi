import type { ReviewDecision, Reviewer, ReviewInput, ReviewNote } from "@seshi/pipeline";
import type { ReviewFailure } from "@seshi/store";
import { applyFindings, checkFindings, type Label, type RawFinding } from "./apply";
import { LlmDecision, labelOf } from "./decision";
import { matches, type Policy } from "./policy";
import { FINDINGS_SCHEMA, recordsMessage, redactorSystem } from "./prompts";
import { type CompletionRequest, type DecisionScores, ProviderError, tokenBound } from "./provider";
import { type Entry, partsOf, splitPart } from "./render";

export interface ReviewLogger {
  warn(message: string): void;
}

export interface ModelReviewerOptions {
  policies: readonly Policy[];
  sleep?: (ms: number) => Promise<void>;
  backoffMs?: number;
  maxBackoffMs?: number;
  random?: () => number;
  log?: ReviewLogger;
}

export function modelName(step: { provider: { kind: string; model: string } }): string {
  return `${step.provider.kind}/${step.provider.model}`;
}

type CallResult<T> = { ok: true; value: T } | { ok: false; failure: ReviewFailure };

/** Record characters per part: the policy's, or less when a token budget would leave a full part
 * just over its byte bound, so ordinary text needs no count and only dense text is counted. */
function charBudget(maxInputChars: number, budgets: readonly Budget[]): number {
  let chars = maxInputChars;
  for (const budget of budgets) {
    const overhead = tokenBound(budget.request([]));
    // Never below what keeps the full overlap between windows of a long field.
    chars = Math.min(chars, Math.max(2_500, budget.maxInputTokens - overhead));
  }
  return chars;
}

/** Parts split in halves until each holds at most `chars` of record text, or cannot split. */
function sized(parts: readonly Entry[][], chars: number): Entry[][] {
  const out: Entry[][] = [];
  const queue = [...parts];
  for (let part = queue.shift(); part; part = queue.shift()) {
    const halves =
      part.reduce((n, e) => n + e.text.length, 0) > chars ? splitPart(part) : undefined;
    if (halves) queue.unshift(...halves);
    else out.push(part);
  }
  return out;
}

/** A step whose calls must stay within an input-token budget, and how to count one. */
interface Budget {
  role: "decision" | "redactor";
  maxInputTokens: number;
  request(part: Entry[]): CompletionRequest;
  count(request: CompletionRequest): Promise<number>;
}

export class ModelReviewer implements Reviewer {
  readonly policies: readonly Policy[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly backoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly random: () => number;
  private readonly log: ReviewLogger | undefined;

  constructor(options: ModelReviewerOptions) {
    this.policies = options.policies;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.backoffMs = options.backoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.random = options.random ?? Math.random;
    this.log = options.log;
  }

  policyFor(input: ReviewInput): Policy | undefined {
    const project = input.envelope.project ?? input.session?.project;
    return this.policies.find((p) =>
      matches(p, {
        source_id: input.envelope.source_id,
        format: input.envelope.format,
        ...(project ? { project } : {}),
      }),
    );
  }

  async review(input: ReviewInput): Promise<ReviewDecision> {
    const policy = this.policyFor(input);
    if (!policy) return { action: "allow" };
    const base = {
      policy: policy.id,
      policy_hash: policy.hash,
      decision_model: modelName(policy.decision),
    };
    const budgets = this.budgets(policy);
    const decisionBudget = budgets.filter((b) => b.role === "decision");
    const fitted = await this.fit(
      policy,
      decisionBudget,
      partsOf(input.records, charBudget(policy.maxInputChars, decisionBudget)),
    );
    if (!fitted.ok) return this.failed(policy, base, fitted.failure, 0, []);
    const parts = fitted.value;
    if (parts.length === 0) {
      return { action: "allow", note: { ...base, findings: [], parts: 0 } };
    }

    const labelled: { label: Label; part: Entry[] }[] = [];
    // A decision model's scores, part by part up to the one that decided; numbers, never text.
    const scores: DecisionScores[] = [];
    // Kept only while every part so far answered with scores, so entry i is always part i.
    let aligned = true;
    const scored = () => (aligned && scores.length > 0 ? { scores } : {});
    for (const part of parts) {
      const result = await this.call(policy, "decision", () => this.decide(policy, part));
      if (!result.ok) {
        return this.failed(policy, base, result.failure, parts.length, aligned ? scores : []);
      }
      // The version that answered, when the provider says (an alias may have moved).
      if (result.value.model) {
        base.decision_model = `${policy.decision.provider.kind}/${result.value.model}`;
      }
      if (result.value.scores) scores.push(result.value.scores);
      else aligned = false;
      if (result.value.label === "drop") {
        return { action: "drop", reason: "review_drop", ...base, ...scored() };
      }
      labelled.push({ label: result.value.label, part });
    }
    const flagged = labelled.filter((l) => l.label === "redact");
    if (flagged.length === 0) {
      return {
        action: "allow",
        note: { ...base, findings: [], parts: parts.length, ...scored() },
      };
    }

    // The redactor's budget is checked only for the parts it is shown, split further if need be.
    const redactorBudget = budgets.filter((b) => b.role === "redactor");
    const shown = await this.fit(
      policy,
      redactorBudget,
      sized(
        flagged.map((l) => l.part),
        policy.redactorInputChars ?? policy.maxInputChars,
      ),
    );
    if (!shown.ok) {
      return this.failed(policy, base, shown.failure, parts.length, aligned ? scores : []);
    }
    const answers: { findings: RawFinding[]; shown: Entry[] }[] = [];
    for (const part of shown.value) {
      const result = await this.call(policy, "redactor", () => this.redact(policy, part));
      if (!result.ok) {
        return this.failed(policy, base, result.failure, parts.length, aligned ? scores : []);
      }
      answers.push({ findings: result.value, shown: part });
    }
    const applied = applyFindings(
      input.records,
      answers,
      new Set(policy.redactor.categories.map((c) => c.name)),
      input.meta ? 1 : 0,
    );
    const note: ReviewNote = {
      ...base,
      redactor_model: modelName(policy.redactor),
      findings: applied.findings,
      parts: parts.length,
      ...(applied.unmatched > 0 ? { unmatched: applied.unmatched } : {}),
      ...scored(),
    };
    return { action: "redact", records: applied.records, note };
  }

  private failed(
    policy: Policy,
    base: { policy: string; policy_hash: string; decision_model: string },
    failure: ReviewFailure,
    parts: number,
    scores: readonly DecisionScores[],
  ): ReviewDecision {
    this.log?.warn(
      failure.code === "too_long" && failure.attempts === 0
        ? `review policy '${policy.id}': a field is too long to send the ${failure.step} model within max_input_tokens (too_long); on_failure = ${policy.onFailure}`
        : `review policy '${policy.id}': the ${failure.step} model failed after ${failure.attempts} call(s) (${failure.code}); on_failure = ${policy.onFailure}`,
    );
    const redactor =
      failure.step === "redactor" ? { redactor_model: modelName(policy.redactor) } : {};
    const scored = scores.length > 0 ? { scores: [...scores] } : {};
    if (policy.onFailure === "skip") {
      return {
        action: "skipped",
        note: { ...base, ...redactor, findings: [], parts, ...scored, failure },
      };
    }
    return { action: "drop", reason: "review_failed", ...base, ...redactor, ...scored, failure };
  }

  private async decide(
    policy: Policy,
    part: Entry[],
  ): Promise<{ label: Label; scores?: DecisionScores; model?: string }> {
    const step = policy.decision;
    const answer = await step.provider.decide({ records: part, timeoutMs: step.timeoutMs });
    const decided = labelOf(answer, step.thresholds);
    return answer.model ? { ...decided, model: answer.model } : decided;
  }

  private redactRequest(policy: Policy, part: Entry[]): CompletionRequest {
    const step = policy.redactor;
    return {
      system: redactorSystem(step.prompt, step.categories),
      user: recordsMessage(part),
      schema: FINDINGS_SCHEMA,
      schemaName: "findings",
      maxTokens: step.maxTokens,
      timeoutMs: step.timeoutMs,
    };
  }

  private async redact(policy: Policy, part: Entry[]): Promise<RawFinding[]> {
    const answer = await policy.redactor.provider.complete(this.redactRequest(policy, part));
    return checkFindings(answer);
  }

  private budgets(policy: Policy): Budget[] {
    const out: Budget[] = [];
    const decision = policy.decision;
    const decider = decision.provider;
    const countDecision = decider instanceof LlmDecision ? decider.llm.countTokens : undefined;
    if (decision.maxInputTokens && decider instanceof LlmDecision && countDecision) {
      out.push({
        role: "decision",
        maxInputTokens: decision.maxInputTokens,
        request: (part) => decider.request({ records: part, timeoutMs: decision.timeoutMs }),
        count: (request) => countDecision.call(decider.llm, request),
      });
    }
    const redactor = policy.redactor;
    const countRedactor = redactor.provider.countTokens;
    if (redactor.maxInputTokens && countRedactor) {
      out.push({
        role: "redactor",
        maxInputTokens: redactor.maxInputTokens,
        request: (part) => this.redactRequest(policy, part),
        count: (request) => countRedactor.call(redactor.provider, request),
      });
    }
    return out;
  }

  /** The parts, each split until every call it may make stays within its step's input-token
   * budget. A request small enough in bytes needs no count; a larger one is counted. */
  private async fit(
    policy: Policy,
    budgets: readonly Budget[],
    parts: Entry[][],
  ): Promise<CallResult<Entry[][]>> {
    if (budgets.length === 0) return { ok: true, value: parts };
    const out: Entry[][] = [];
    const queue = [...parts];
    for (let part = queue.shift(); part; part = queue.shift()) {
      const over = await this.overBudget(policy, budgets, part);
      if (!over.ok) return over;
      if (over.value === undefined) {
        out.push(part);
        continue;
      }
      const halves = splitPart(part);
      if (!halves) {
        // No model call was made: the part could not be sent within the budget at all.
        return { ok: false, failure: { step: over.value, code: "too_long", attempts: 0 } };
      }
      queue.unshift(...halves);
    }
    return { ok: true, value: out };
  }

  private async overBudget(
    policy: Policy,
    budgets: readonly Budget[],
    part: Entry[],
  ): Promise<CallResult<Budget["role"] | undefined>> {
    for (const budget of budgets) {
      const request = budget.request(part);
      if (tokenBound(request) <= budget.maxInputTokens) continue;
      const counted = await this.call(policy, budget.role, () => budget.count(request));
      if (!counted.ok) return counted;
      if (counted.value > budget.maxInputTokens) return { ok: true, value: budget.role };
    }
    return { ok: true, value: undefined };
  }

  private async call<T>(
    policy: Policy,
    role: "decision" | "redactor",
    run: () => Promise<T>,
  ): Promise<CallResult<T>> {
    const attempts = policy.retries + 1;
    let last: ProviderError = new ProviderError("error", true);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return { ok: true, value: await run() };
      } catch (err) {
        last = err instanceof ProviderError ? err : new ProviderError("error", true);
        if (!last.retryable || attempt === attempts) {
          return { ok: false, failure: { step: role, code: last.code, attempts: attempt } };
        }
        await this.sleep(this.backoff(attempt));
      }
    }
    return { ok: false, failure: { step: role, code: last.code, attempts } };
  }

  private backoff(attempt: number): number {
    const full = Math.min(this.maxBackoffMs, this.backoffMs * 2 ** (attempt - 1));
    return Math.round(full * (0.5 + this.random() / 2));
  }
}
