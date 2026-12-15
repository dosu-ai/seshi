/** The gemini-decisions provider: Gemini Decision 2 (by default) through Google's Decisions API
 * (`POST /v1beta/decisions`), a decision model. It answers the decision step only, with one
 * `choice` question keyed `label` whose criteria are seshi's labels; its probabilities become the
 * two scores the reviewer turns into a label.
 *
 * It calls the API through `postDecision`, as the openai-decisions provider does, so nothing can
 * come from the environment (`GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_*`), nothing is
 * logged and there are no retries but the reviewer's (F3.4). Only record text is sent, as a plain
 * string: never a content block with a `uri` (Google fetches it). Google's docs say repeated input
 * is not cached across requests, so there is no caching to turn off. The key goes in
 * `x-goog-api-key`, never the URL, so it cannot reach a log of request lines. A safety block is a
 * 400, so it is not retried. */

import {
  DECISION_LABELS,
  DECISION_MODEL_TAIL,
  type DecisionLabel,
  LABEL_DESCRIPTIONS,
  recordsMessage,
} from "./prompts";
import {
  type DecisionAnswer,
  type DecisionProvider,
  type DecisionRequest,
  notOneLabel,
  originOf,
  postDecision,
  refusal,
  scoredAnswer,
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

/** The one question seshi asks. */
const QUESTION = "label";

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
    const body = recordOf(
      await postDecision(
        this.fetcher,
        this.url,
        { "x-goog-api-key": this.apiKey },
        {
          model: this.model,
          input: recordsMessage(request.records),
          questions: {
            [QUESTION]: {
              type: "choice",
              instructions: this.instructions,
              criteria: LABEL_DESCRIPTIONS,
            },
          },
        },
        request,
      ),
    );
    const answer = recordOf(recordOf(body?.answers)?.[QUESTION]);
    if (answer?.type === "refusal") throw refusal();
    const p = answer?.type === "choice" ? probabilitiesOf(answer.probabilities) : null;
    if (!p) throw notOneLabel();
    return scoredAnswer(p, body?.model);
  }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `{allow, redact, drop}` with each label and nothing else, each a probability in [0, 1];
 * anything else is null. */
function probabilitiesOf(raw: unknown): Record<DecisionLabel, number> | null {
  const entries = Object.entries(recordOf(raw) ?? {});
  if (entries.length !== DECISION_LABELS.length) return null;
  for (const [key, probability] of entries) {
    if (!(DECISION_LABELS as readonly string[]).includes(key)) return null;
    if (typeof probability !== "number" || !(probability >= 0 && probability <= 1)) return null;
  }
  return Object.fromEntries(entries) as Record<DecisionLabel, number>;
}
