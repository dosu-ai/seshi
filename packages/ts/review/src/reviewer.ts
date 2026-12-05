import type { ReviewDecision, Reviewer, ReviewInput, ReviewNote } from "@seshi/pipeline";
import type { ReviewFailure } from "@seshi/store";
import { applyFindings, checkFindings, type Label, type RawFinding } from "./apply";
import { labelOf } from "./decision";
import { matches, type Policy } from "./policy";
import { FINDINGS_SCHEMA, recordsMessage, redactorSystem } from "./prompts";
import { type DecisionScores, ProviderError } from "./provider";
import { type Entry, partsOf } from "./render";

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
    const parts = partsOf(input.records, policy.maxInputChars);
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

    const answers: { findings: RawFinding[]; shown: Entry[] }[] = [];
    for (const { part } of flagged) {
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
      `review policy '${policy.id}': the ${failure.step} model failed after ${failure.attempts} call(s) (${failure.code}); on_failure = ${policy.onFailure}`,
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

  private async redact(policy: Policy, part: Entry[]): Promise<RawFinding[]> {
    const step = policy.redactor;
    const answer = await step.provider.complete({
      system: redactorSystem(step.prompt, step.categories),
      user: recordsMessage(part),
      schema: FINDINGS_SCHEMA,
      schemaName: "findings",
      maxTokens: step.maxTokens,
      timeoutMs: step.timeoutMs,
    });
    return checkFindings(answer);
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
