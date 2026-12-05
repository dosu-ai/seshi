/** The openai-decisions provider: OpenAI's Decisions API (`POST /v1/decisions`), a decision
 * model. It answers the decision step only, with one `choice` question named `label` whose
 * choices are seshi's labels; its probabilities become the two scores the reviewer turns into a
 * label.
 *
 * It calls the API with `fetch` directly, as the typesafe and OpenAI-compatible providers do, so
 * nothing can come from the environment (`OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_ORG_ID`,
 * `OPENAI_PROJECT_ID`, `OPENAI_LOG`), nothing is logged and there are no retries but the
 * reviewer's (F3.4). Only record text is sent: never `input_image` (OpenAI fetches its URL),
 * `safety_identifier` or `prompt_cache_key`. Prompt caching is turned off (explicit mode, no
 * breakpoints), so the records are not kept as cache state. Redirects are refused (content goes
 * to the configured endpoint only), and error text from the provider is never kept: errors map
 * to codes from their status. */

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

export interface OpenAiDecisionsOptions {
  model: string;
  apiKey: string;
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
  name?: unknown;
  probabilities?: unknown;
}

export class OpenAiDecisions implements DecisionProvider {
  readonly kind = "openai-decisions";
  readonly model: string;
  readonly endpoint: string;
  readonly instructions: string;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly fetcher: typeof fetch;

  constructor(options: OpenAiDecisionsOptions) {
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
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          input: [
            {
              role: "user",
              content: [{ type: "input_text", text: recordsMessage(request.records) }],
            },
          ],
          questions: [
            {
              type: "choice",
              name: QUESTION,
              instructions: this.instructions,
              choices: LABELS.map((value) => ({ value, description: LABEL_DESCRIPTIONS[value] })),
            },
          ],
          prompt_cache_options: { mode: "explicit" },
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
    const answers = Array.isArray(body?.answers) ? (body.answers as ChoiceAnswer[]) : [];
    const mine = answers.filter((a) => a !== null && typeof a === "object" && a.name === QUESTION);
    if (mine.length === 1 && mine[0]?.type === "refusal") {
      throw new ProviderError("refusal", false, "the decision model refused to answer");
    }
    const p = mine.length === 1 && mine[0]?.type === "choice" ? probabilitiesOf(mine[0]) : null;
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

/** `[{value, probability}]` with each label exactly once and a finite probability in [0, 1];
 * anything else is null. */
function probabilitiesOf(answer: ChoiceAnswer): Record<LabelName, number> | null {
  if (!Array.isArray(answer.probabilities)) return null;
  const out: Partial<Record<LabelName, number>> = {};
  for (const item of answer.probabilities as unknown[]) {
    if (item === null || typeof item !== "object") return null;
    const { value, probability } = item as { value?: unknown; probability?: unknown };
    if (typeof value !== "string" || !(LABELS as readonly string[]).includes(value)) return null;
    if (typeof probability !== "number" || !Number.isFinite(probability)) return null;
    if (probability < 0 || probability > 1) return null;
    const label = value as LabelName;
    if (out[label] !== undefined) return null;
    out[label] = probability;
  }
  return LABELS.every((l) => out[l] !== undefined) ? (out as Record<LabelName, number>) : null;
}
