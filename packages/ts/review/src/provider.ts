import { DECISION_LABELS, type DecisionLabel } from "./prompts";
export interface CompletionRequest {
  system: string;
  user: string;
  schema: Readonly<Record<string, unknown>>;
  schemaName: string;
  maxTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly kind: string;
  readonly model: string;
  readonly endpoint: string;
  complete(request: CompletionRequest): Promise<unknown>;
  /** The input tokens `complete` would send for this request, prompt and schema included.
   * Only providers that can count exactly have it. */
  countTokens?(request: CompletionRequest): Promise<number>;
}

const BOUND_SLACK = 3_000;

/** Bytes of what a request sends, plus room for the message framing and the structured-output
 * instructions the API adds. Each token covers at least one byte, so a request within this many
 * tokens needs no count. */
export function tokenBound(request: CompletionRequest): number {
  const bytes = (text: string) => Buffer.byteLength(text, "utf8");
  return (
    bytes(request.system) +
    bytes(request.user) +
    bytes(JSON.stringify(request.schema)) +
    BOUND_SLACK
  );
}

export class ProviderError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "ProviderError";
  }
}

export function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export function statusError(status: number): ProviderError {
  return new ProviderError(
    `http_${status}`,
    retryableStatus(status),
    `the provider answered ${status}`,
  );
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Parse a model's text answer as JSON. Tolerates a fenced block or prose around one object,
 * which models without constrained output sometimes add; anything else is `invalid_json`,
 * which is retried (F3.4: an answer that does not fit). */
export function parseAnswer(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed === "") throw new ProviderError("empty", true, "the model answered nothing");
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      const inner = tryParseJson(trimmed.slice(start, end + 1));
      if (inner !== undefined) return inner;
    }
    throw new ProviderError("invalid_json", true, "the model's answer is not JSON");
  }
}

export function isTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError" || /timed? ?out/i.test(err.name))
  );
}

export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "invalid-url";
  }
}

/** One part for the decision step (F3.1). The provider already holds the policy's text: an LLM
 * its prompt, a decision model its instructions and questions. */
export interface DecisionRequest {
  records: readonly unknown[];
  timeoutMs: number;
  signal?: AbortSignal;
}

/** What every question shape a decision model may ask reduces to. The shape itself never
 * leaves the provider, so thresholds, the review record and eval read only these. */
export interface DecisionScores {
  /** The chance that something in the part must be removed (redact or drop). */
  flag: number;
  /** The chance that the part must not be stored at all. */
  drop: number;
}

/** A decision step's answer: an LLM's own label, or a decision model's scores, which the
 * reviewer turns into a label with the policy's thresholds. */
export type DecisionAnswer =
  | { label: "allow" | "redact" | "drop"; scores?: undefined; model?: string }
  | { scores: DecisionScores; label?: undefined; model?: string };

export interface DecisionProvider {
  readonly kind: string;
  readonly model: string;
  readonly endpoint: string;
  decide(request: DecisionRequest): Promise<DecisionAnswer>;
}

/** One POST to a decision model's HTTP API, shared by the decision models that call `fetch`
 * directly: the reviewer's timeout and abort, redirects refused (content goes to the configured
 * endpoint only), and an error body never read, since it can echo the input. Errors map to codes
 * from their status. Returns the parsed JSON answer. */
export async function postDecision(
  fetcher: typeof fetch,
  url: string,
  headers: Readonly<Record<string, string>>,
  body: unknown,
  request: DecisionRequest,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([timeout, request.signal]) : timeout;
  const aborted = () => new ProviderError("aborted", false, "aborted");
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  } catch (err) {
    if (request.signal?.aborted) throw aborted();
    if (isTimeout(err)) throw new ProviderError("timeout", true, "the call timed out");
    throw new ProviderError("network", true, "the provider could not be reached");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (request.signal?.aborted) throw aborted();
    throw statusError(response.status);
  }
  try {
    return await response.json();
  } catch (err) {
    if (request.signal?.aborted) throw aborted();
    if (isTimeout(err)) throw new ProviderError("timeout", true, "the call timed out");
    throw new ProviderError("invalid_response", true, "the provider's answer is not JSON");
  }
}

/** A decision model's probability for each label, as the two scores, with the model version
 * that answered when the API names one. */
export function scoredAnswer(p: { redact: number; drop: number }, model: unknown): DecisionAnswer {
  return {
    scores: { flag: Math.min(1, p.redact + p.drop), drop: p.drop },
    ...(typeof model === "string" && model !== "" ? { model } : {}),
  };
}

/** A JSON object, or undefined for anything else (arrays and null included). */
export function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `{allow, redact, drop}` with each label and nothing else, each a probability in [0, 1];
 * anything else is null. */
export function probabilitiesOf(raw: unknown): Record<DecisionLabel, number> | null {
  const entries = Object.entries(recordOf(raw) ?? {});
  if (entries.length !== DECISION_LABELS.length) return null;
  for (const [key, probability] of entries) {
    if (!(DECISION_LABELS as readonly string[]).includes(key)) return null;
    if (typeof probability !== "number" || !(probability >= 0 && probability <= 1)) return null;
  }
  return Object.fromEntries(entries) as Record<DecisionLabel, number>;
}

export function notOneLabel(): ProviderError {
  return new ProviderError("invalid_answer", true, "the decision model's answer is not one label");
}

export function refusal(): ProviderError {
  return new ProviderError("refusal", false, "the decision model refused to answer");
}
