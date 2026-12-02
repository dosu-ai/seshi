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
  /** Waits `ms`, or rejects with `signal`'s reason as soon as it aborts. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** In [0, 1), for the jitter. */
  random?: () => number;
  /** Epoch ms, for a `Retry-After` given as a date. */
  now?: () => number;
}

/** How one read is made. */
export interface ReadOptions {
  /** Ask again after a busy or failing answer, under the store's retry policy. Off unless asked
   * for: a request someone is waiting on fails at once, as it always has, and only work that
   * can wait (the search indexer) asks for retries. */
  retry?: boolean;
  /** Stops the read, and any wait between its attempts. */
  signal?: AbortSignal;
  /** Give up a request when nothing of its answer arrives for this long, in ms: neither its
   * headers nor the next byte of its body. Each byte that arrives starts the time again, so a
   * slow answer that keeps coming is read to its end, and one that stops is given up
   * (`ReadStalled`), a few seconds late for a body (`readOnce`), and not sent again. Unset, a
   * read waits as long as Bun's fetch does (5 minutes without a byte). */
  idleMs?: number;
}

/** A read's answer, its body read whole: the bytes as the fetch handed them over, with no copy
 * made after (Bun's `new Response(buffer)` copies the buffer). */
export class Answer {
  constructor(
    readonly status: number,
    readonly statusText: string,
    readonly headers: Headers,
    /** Empty for an answer with no body. */
    readonly bytes: Uint8Array,
  ) {}

  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }

  async text(): Promise<string> {
    return new TextDecoder().decode(this.bytes);
  }

  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }
}

/** A request given up because nothing of its answer arrived for `ReadOptions.idleMs`. */
export class ReadStalled extends Error {
  constructor(readonly idleMs: number) {
    super(`no answer for ${idleMs} ms`);
    this.name = "ReadStalled";
  }
}

/** Sends one read and answers with its body read whole. */
export type Read = (input: string, init?: RequestInit, idleMs?: number) => Promise<Answer>;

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

/** A thrown fetch the caller stopped (an abort or a timeout signal), or one that stalled, which
 * is not retried. */
function stopped(err: unknown, init: RequestInit | undefined): boolean {
  if (init?.signal?.aborted || err instanceof ReadStalled) return true;
  const name = err instanceof Error ? err.name : "";
  return name === "AbortError" || name === "TimeoutError";
}

/** `setTimeout` as a promise that rejects with `signal`'s reason the moment it aborts, and
 * clears its timer then. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((done, fail) => {
    if (signal?.aborted) {
      fail(signal.reason);
      return;
    }
    const stop = () => {
      clearTimeout(timer);
      fail(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      done();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** `response` with its body read whole. `arrayBuffer()` is Bun's own read, into one buffer
 * and with no copy after: reading the stream part by part in JavaScript, or wrapping the buffer
 * in a new `Response`, costs about half as much memory again. */
async function answerOf(response: Response, method: string): Promise<Answer> {
  let bytes = new Uint8Array(0);
  // A HEAD has no body to read, whatever its `Content-Length` says.
  if (method === "HEAD") await response.body?.cancel();
  else if (response.body !== null) bytes = new Uint8Array(await response.arrayBuffer());
  return new Answer(response.status, response.statusText, response.headers, bytes);
}

/** One request, its body read before it counts as answered: a body that stops halfway (the
 * connection drops after the headers) throws here, where a retry can send it again.
 *
 * With `idleMs`, a request that hears nothing for that long is given up with `ReadStalled`. Its
 * headers are watched here, and its body by the socket: Bun's fetch takes the same idle time as
 * its `timeout` and starts it again at every byte, so the body is still read in one piece.
 * Bun checks that timer every few seconds, so a stalled body is given up a few seconds after
 * `idleMs`; it does not apply until the headers arrive. A fetch that is not Bun's ignores it. */
export function readOnce(fetchImpl: Fetch): Read {
  return async (input, init, idleMs) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (idleMs === undefined) return answerOf(await fetchImpl(input, init), method);
    const outer = init?.signal ?? undefined;
    const quiet = new AbortController();
    const timer = setTimeout(() => quiet.abort(new ReadStalled(idleMs)), idleMs);
    const signal = outer ? AbortSignal.any([outer, quiet.signal]) : quiet.signal;
    // A failure the caller did not ask for is the stall: the headers' timer, or Bun's idle
    // timeout on the socket (a `TimeoutError`, as `AbortSignal.timeout` would be).
    const stalled = (err: unknown): unknown => {
      if (outer?.aborted) return err;
      if (quiet.signal.aborted) return quiet.signal.reason;
      if (err instanceof Error && err.name === "TimeoutError") {
        return Object.assign(new ReadStalled(idleMs), { cause: err });
      }
      return err;
    };
    let response: Response;
    try {
      response = await fetchImpl(input, { ...init, signal, timeout: idleMs } as RequestInit);
    } catch (err) {
      throw stalled(err);
    } finally {
      clearTimeout(timer);
    }
    try {
      return await answerOf(response, method);
    } catch (err) {
      throw stalled(err);
    }
  };
}

/** `readOnce`, sending a GET or HEAD again after a transient answer or a network error, with
 * jittered exponential backoff, or the wait its `Retry-After` asks for when that is longer.
 * A connection that drops partway through the body is sent again too. A stalled request
 * (`ReadStalled`) is not: it has already waited `idleMs`. It stops after `attempts` requests, or
 * before a wait that would take it past `maxWaitMs`, and then hands back the last answer, or
 * throws the last error, as one request would. An aborted signal ends it at once, mid-wait
 * included, and no request is sent after it. Every other method is sent once. A request is sent
 * again as it was signed: the waits are seconds, well inside the 15 minutes SigV4 and Azure's
 * Shared Key allow. */
export function retryingRead(fetchImpl: Fetch, options: RetryOptions = {}): Read {
  const once = readOnce(fetchImpl);
  const attempts = Math.max(1, options.attempts ?? RETRY_ATTEMPTS);
  const maxWaitMs = options.maxWaitMs ?? RETRY_MAX_WAIT_MS;
  const baseMs = options.baseMs ?? RETRY_BASE_MS;
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  return async (input, init, idleMs) => {
    if (!READS.has((init?.method ?? "GET").toUpperCase())) return once(input, init, idleMs);
    const signal = init?.signal ?? undefined;
    let waited = 0;
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      let answer: Answer | undefined;
      let failure: unknown;
      try {
        answer = await once(input, init, idleMs);
        if (!transientStatus(answer.status)) return answer;
      } catch (err) {
        if (stopped(err, init)) throw err;
        answer = undefined;
        failure = err;
      }
      const backoff = baseMs * 2 ** (attempt - 1) * (0.5 + random());
      const asked = answer ? retryAfterMs(answer.headers.get("retry-after"), now()) : undefined;
      const wait = Math.max(backoff, asked ?? 0);
      if (attempt >= attempts || waited + wait > maxWaitMs) {
        if (answer) return answer;
        throw failure;
      }
      await sleep(wait, signal);
      waited += wait;
    }
  };
}
