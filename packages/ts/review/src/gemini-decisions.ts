/** The gemini-decisions provider: Gemini Decision 1 through Google's Decisions API
 * (`POST /v1beta/decisions`), a decision model. It answers the decision step only, with one
 * `choice` question keyed `label` whose criteria are seshi's labels; its probabilities become the
 * two scores the reviewer turns into a label.
 *
 * It calls the API with `fetch` directly, as the other decision models do, so nothing can come
 * from the environment (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_*`), nothing is logged
 * and there are no retries but the reviewer's (F3.4). Only record text is sent, as a plain string:
 * never a content block with a `uri` (Google fetches it). The API keeps no cache of the input
 * between requests. The key goes in `x-goog-api-key`, never the URL, so it cannot reach a log of
 * request lines. Redirects are refused (content goes to the configured endpoint only), and error
 * text from the provider is never kept: errors map to codes from their status. A safety block
 * is a 400, so it is not retried. */

import { DECISION_MODEL_TAIL, LABEL_DESCRIPTIONS, recordsMessage } from "./prompts";
import {
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionRequest,
  isTimeout,
  originOf,
  ProviderError,
  statusError,
} from "./provider";

export interface GeminiDecisionsOptions {
  model: string;
  apiKey: string;
  /** Up to and including the API version, such as `https://generativelanguage.googleapis.com/v1beta`. */
  baseUrl: string;
  /** The policy's instructions (seshi's tail is appended here). */
  instructions: string;
  fetch?: typeof fetch;
}

const LABELS = ["allow", "redact", "drop"] as const;
type LabelName = (typeof LABELS)[number];

/** The one question seshi asks. */
const QUESTION = "label";

interface DecisionsResult {
  model?: unknown;
  answers?: unknown;
}

interface ChoiceAnswer {
  type?: unknown;
  probabilities?: unknown;
}

export class GeminiDecisions implements DecisionProvider {
  readonly kind = "gemini-decisions";
  readonly model: string;
  readonly endpoint: string;
  readonly instructions: string;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;

  constructor(options: GeminiDecisionsOptions) {
    this.model = options.model;
    this.url = `${options.baseUrl.replace(/\/+$/, "")}/decisions`;
    this.endpoint = originOf(options.baseUrl);
    this.instructions = `${options.instructions.trim()}\n\n${DECISION_MODEL_TAIL}`;
    this.apiKey = options.apiKey;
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
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify({
          model: this.model,
          input: recordsMessage(request.records),
          questions: {
            [QUESTION]: {
              type: "choice",
              instructions: this.instructions,
              criteria: Object.fromEntries(LABELS.map((l) => [l, LABEL_DESCRIPTIONS[l]])),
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
      // The body can echo the input, so it is never read.
      await response.body?.cancel().catch(() => {});
      if (request.signal?.aborted) throw new ProviderError("aborted", false, "aborted");
      throw statusError(response.status);
    }
    let body: DecisionsResult;
    try {
      body = (await response.json()) as DecisionsResult;
    } catch (err) {
      if (request.signal?.aborted) throw new ProviderError("aborted", false, "aborted");
      if (isTimeout(err)) throw new ProviderError("timeout", true, "the call timed out");
      throw new ProviderError("invalid_response", true, "the provider's answer is not JSON");
    }
    const answers = body?.answers;
    const mine =
      answers !== null && typeof answers === "object" && !Array.isArray(answers)
        ? (answers as Record<string, unknown>)[QUESTION]
        : undefined;
    const p =
      mine !== null && typeof mine === "object" && (mine as ChoiceAnswer).type === "choice"
        ? probabilitiesOf(mine as ChoiceAnswer)
        : null;
    if (!p) {
      throw new ProviderError(
        "invalid_answer",
        true,
        "the decision model's answer is not one label",
      );
    }
    return {
      scores: { flag: Math.min(1, p.redact + p.drop), drop: p.drop },
      ...(typeof body.model === "string" && body.model !== "" ? { model: body.model } : {}),
    };
  }
}

/** `{allow, redact, drop}` with each label and nothing else, each a finite probability in
 * [0, 1]; anything else is null. */
function probabilitiesOf(answer: ChoiceAnswer): Record<LabelName, number> | null {
  const raw = answer.probabilities;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length !== LABELS.length) return null;
  const out: Partial<Record<LabelName, number>> = {};
  for (const [key, probability] of entries) {
    if (!(LABELS as readonly string[]).includes(key)) return null;
    if (typeof probability !== "number" || !Number.isFinite(probability)) return null;
    if (probability < 0 || probability > 1) return null;
    out[key as LabelName] = probability;
  }
  return out as Record<LabelName, number>;
}
