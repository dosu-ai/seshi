import type { Fetch } from "@seshi/model";

/** How a bucket client retries a read the service answered as busy or failing. */
export interface RetryOptions {
  /** Requests in all, the first included. Default 4. */
  attempts?: number;
  /** The most time to wait between attempts, in all, in ms. A wait that would pass it is not
   * made: the last answer stands. Default 10 s. */
  maxWaitMs?: number;
  /** The wait before the second attempt, in ms; each later wait doubles it. Each is jittered to
   * between half and one and a half times this. Default 200 ms. */
  baseMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** In [0, 1), for the jitter. */
  random?: () => number;
  /** Epoch ms, for a `Retry-After` given as a date. */
  now?: () => number;
}

export const RETRY_ATTEMPTS = 4;
export const RETRY_MAX_WAIT_MS = 10_000;
export const RETRY_BASE_MS = 200;

/** Reads only: a write the service answered with a 5xx may have landed, and a conditional one
 * sent again would fail its own condition. */
const READS = new Set(["GET", "HEAD"]);

/** An answer worth asking again: a timeout (408), throttling (429; S3's `SlowDown` and Azure's
 * `ServerBusy` are 503) and the service's own failures. Not 501 or 505, which say the request
 * itself will never work. */
export function transientStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status !== 501 && status !== 505);
}

/** `Retry-After` in ms: delay-seconds or an HTTP date. Undefined when absent or unreadable. */
export function retryAfterMs(value: string | null, now: number): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/** A thrown fetch the caller stopped (an abort or a timeout signal), which is not retried. */
function stopped(err: unknown, init: RequestInit | undefined): boolean {
  if (init?.signal?.aborted) return true;
  const name = err instanceof Error ? err.name : "";
  return name === "AbortError" || name === "TimeoutError";
}

/** `fetchImpl`, sending a GET or HEAD again after a transient answer or a network error, with
 * jittered exponential backoff, or the wait its `Retry-After` asks for when that is longer.
 * It stops after `attempts` requests, or before a wait that would take it past `maxWaitMs`,
 * and then hands back the last answer, or throws the last error, as one request would. Every
 * other method is sent once. A request is sent again as it was signed: the waits are seconds,
 * well inside the 15 minutes SigV4 and Azure's Shared Key allow. */
export function retryingFetch(fetchImpl: Fetch, options: RetryOptions = {}): Fetch {
  const attempts = Math.max(1, options.attempts ?? RETRY_ATTEMPTS);
  const maxWaitMs = options.maxWaitMs ?? RETRY_MAX_WAIT_MS;
  const baseMs = options.baseMs ?? RETRY_BASE_MS;
  const sleep = options.sleep ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  return async (input, init) => {
    if (!READS.has((init?.method ?? "GET").toUpperCase())) return fetchImpl(input, init);
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      let answer: Response | undefined;
      let failure: unknown;
      try {
        answer = await fetchImpl(input, init);
        if (!transientStatus(answer.status)) return answer;
      } catch (err) {
        if (stopped(err, init)) throw err;
        failure = err;
      }
      const backoff = baseMs * 2 ** (attempt - 1) * (0.5 + random());
      const asked = answer ? retryAfterMs(answer.headers.get("retry-after"), now()) : undefined;
      const wait = Math.max(backoff, asked ?? 0);
      if (attempt >= attempts || waited + wait > maxWaitMs) {
        if (answer) return answer;
        throw failure;
      }
      await answer?.body?.cancel().catch(() => {});
      await sleep(wait);
      waited += wait;
    }
  };
}
