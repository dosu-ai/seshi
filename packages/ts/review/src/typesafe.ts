/** The typesafe provider: Jev, a decision model, through TypeSafe's `POST /v1/systemone`. It
 * answers the decision step only, with one `choice` question whose options are seshi's labels;
 * its probabilities become the two scores the reviewer turns into a label.
 *
 * It calls the API with `fetch` directly, as the OpenAI-compatible provider does, not with
 * `@typesafe-ai/sdk`: the SDK drains a clone of each response and then reads the original,
 * which Bun (seshi's runtime) refuses as a body already used, so no call could succeed. Calling
 * the API directly also means nothing can come from the environment (`TYPESAFE_API_KEY`,
 * `TYPESAFE_BASE_URL`, `TYPESAFE_DEFAULT_MODEL`, `TYPESAFE_LOG_LEVEL`), nothing is logged, there
 * are no retries but the reviewer's (F3.4), and no image is ever attached. Redirects are refused
 * (content goes to the configured endpoint only), and error text from the provider is never
 * kept: errors map to codes from their status. */

import { DECISION_MODEL_TAIL, LABEL_DESCRIPTIONS } from "./prompts";
import {
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionRequest,
  isTimeout,
  originOf,
  ProviderError,
  statusError,
} from "./provider";

/** The header that raises Jev's limits from 32k to 262k tokens a question. */
export const LONG_CONTEXT_HEADER = "TypeSafe-Danger-Zone-Long-Context";

export interface TypeSafeDecisionOptions {
  model: string;
  apiKey: string;
  baseUrl: string;
  /** The policy's instructions (seshi's tail is appended here). */
  instructions: string;
  longContext: boolean;
  fetch?: typeof fetch;
}

const LABELS = ["allow", "redact", "drop"] as const;

interface SystemOneResult {
  model?: unknown;
  answers?: { label?: { probabilities?: Record<string, unknown> } };
}

export class TypeSafeDecision implements DecisionProvider {
  readonly kind = "typesafe";
  readonly model: string;
  readonly endpoint: string;
  readonly instructions: string;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly longContext: boolean;
  private readonly fetcher: typeof fetch;

  constructor(options: TypeSafeDecisionOptions) {
    this.model = options.model;
    this.url = `${options.baseUrl.replace(/\/+$/, "")}/v1/systemone`;
    this.endpoint = originOf(options.baseUrl);
    this.instructions = `${options.instructions.trim()}\n\n${DECISION_MODEL_TAIL}`;
    this.apiKey = options.apiKey;
    this.longContext = options.longContext;
    this.fetcher = options.fetch ?? fetch;
  }

  async decide(request: DecisionRequest): Promise<DecisionAnswer> {
    const timeout = AbortSignal.timeout(request.timeoutMs);
    const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
    let response: Response;
    try {
      response = await this.fetcher(this.url, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
          ...(this.longContext ? { [LONG_CONTEXT_HEADER]: "true" } : {}),
        },
        body: JSON.stringify({
          model: this.model,
          state: { records: request.records },
          questions: {
            label: {
              type: "choice",
              instructions: this.instructions,
              criteria: LABEL_DESCRIPTIONS,
            },
          },
        }),
      });
    } catch (err) {
      if (request.signal?.aborted) throw new ProviderError("aborted", false, "aborted");
      if (isTimeout(err)) throw new ProviderError("timeout", true, "the call timed out");
      throw new ProviderError("network", true, "the provider could not be reached");
    }
    if (!response.ok) {
      // Read only to choose the code: the body can echo the input, so it is never kept.
      const text = response.status === 400 ? await response.text().catch(() => "") : "";
      if (!text) await response.body?.cancel().catch(() => {});
      if (request.signal?.aborted) throw new ProviderError("aborted", false, "aborted");
      if (timeout.aborted) throw new ProviderError("timeout", true, "the call timed out");
      if (text.includes("max_tokens_exceeded")) {
        throw new ProviderError("too_long", false, "the part is longer than the model's context");
      }
      throw statusError(response.status);
    }
    let body: SystemOneResult;
    try {
      body = (await response.json()) as SystemOneResult;
    } catch (err) {
      if (isTimeout(err)) throw new ProviderError("timeout", true, "the call timed out");
      throw new ProviderError("invalid_response", true, "the provider's answer is not JSON");
    }
    const p = body?.answers?.label?.probabilities;
    if (!p || !LABELS.every((l) => typeof p[l] === "number" && Number.isFinite(p[l]))) {
      throw new ProviderError(
        "invalid_answer",
        true,
        "the decision model's answer is not one label",
      );
    }
    const { redact, drop } = p as Record<(typeof LABELS)[number], number>;
    return {
      scores: { flag: Math.min(1, redact + drop), drop },
      ...(typeof body.model === "string" && body.model !== "" ? { model: body.model } : {}),
    };
  }
}
