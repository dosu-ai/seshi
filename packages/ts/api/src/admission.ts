/** How long a client refused for a full ingest gate is told to wait (`Retry-After`, seconds). */
export const INGEST_RETRY_AFTER_S = 2;

/**
 * Admission for the write routes that take a whole session or span batch into memory
 * (`POST /v1/sessions`, `POST /otlp/v1/traces`): at most `maxRequests` at once, and at most
 * `maxBytes` of their bodies as declared. A request past either is refused at once, before its
 * body is read, so a backfill from many machines queues on the clients (which retry after
 * `Retry-After`) rather than in this process's memory. One request is always let in when none
 * is in flight, whatever its size, so a body under the size caps is never refused for good.
 * 0 turns a bound off.
 */
export class IngestGate {
  private requests = 0;
  private bytes = 0;

  constructor(
    private readonly maxRequests: number,
    private readonly maxBytes: number,
  ) {}

  /** A slot for a request of `bytes`, with the function that gives it back (call it once, when
   * the request is answered), or undefined when the gate is full. */
  enter(bytes: number): (() => void) | undefined {
    if (this.requests > 0) {
      if (this.maxRequests > 0 && this.requests >= this.maxRequests) return undefined;
      if (this.maxBytes > 0 && this.bytes + bytes > this.maxBytes) return undefined;
    }
    this.requests++;
    this.bytes += bytes;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.requests--;
      this.bytes -= bytes;
    };
  }

  /** What is in flight now. */
  get inFlight(): { requests: number; bytes: number } {
    return { requests: this.requests, bytes: this.bytes };
  }
}
