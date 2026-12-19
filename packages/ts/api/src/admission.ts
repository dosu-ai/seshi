/** The least and most a client refused by a full ingest gate is told to wait (`Retry-After`,
 * seconds). Each refusal picks a value in between, so clients refused together do not all come
 * back at the same moment. */
export const INGEST_RETRY_AFTER_S = { min: 1, max: 4 } as const;

/** A `Retry-After` for a refusal: a whole number of seconds in `INGEST_RETRY_AFTER_S`. */
export function ingestRetryAfter(random: () => number = Math.random): number {
  const { min, max } = INGEST_RETRY_AFTER_S;
  return min + Math.floor(random() * (max - min + 1));
}

/** Thrown while a body is read when taking more of it would put the gate past its bytes:
 * answered `429 ingest_busy`, like a refusal at the door. */
export class IngestBusy extends Error {
  constructor() {
    super("the server is taking in as many upload bytes as [limits] max_ingest_bytes allows");
    this.name = "IngestBusy";
  }
}

/** One admitted request's hold on the gate. */
export interface IngestTicket {
  /** The body has reached `total` bytes in memory (inflated, for a gzipped one). Throws
   * `IngestBusy` when the growth would put the gate past its bytes and this is not the oldest
   * request in flight. */
  reach(total: number): void;
  /** Give the slot and its bytes back; once, when the request is answered. */
  leave(): void;
}

/**
 * Admission for the write routes that take a whole session or span batch into memory
 * (`POST /v1/sessions`, `POST /otlp/v1/traces` and `/otlp/v1/logs`): at most `maxRequests` at once, and at most
 * `maxBytes` of their bodies in memory, counted as they are read and inflated (a gzipped body
 * is counted at its inflated size, not its `Content-Length`). A request past the count, or
 * arriving while the bytes are spent, is refused at once, before its body is read; a request
 * whose body would grow past the bytes while it is read is refused then. So a backfill from many
 * machines waits on the clients, which retry after `Retry-After`, rather than in this process's
 * memory.
 *
 * Progress is guaranteed: a request is always let in when none is in flight, and the oldest
 * request in flight may always grow, whatever its size. A large upload refused under load
 * becomes the oldest once those before it finish, so it is not starved by a stream of small
 * ones. 0 turns a bound off.
 */
export class IngestGate {
  /** In flight, oldest first, with the bytes each holds. */
  private readonly held = new Map<symbol, number>();
  private bytes = 0;

  constructor(
    private readonly maxRequests: number,
    private readonly maxBytes: number,
  ) {}

  /** A ticket for a request whose body is known to need at least `bytes` (its `Content-Length`,
   * 0 when unknown), or undefined when the gate is full. */
  enter(bytes = 0): IngestTicket | undefined {
    if (this.held.size > 0) {
      if (this.maxRequests > 0 && this.held.size >= this.maxRequests) return undefined;
      if (this.maxBytes > 0 && this.bytes + bytes > this.maxBytes) return undefined;
    }
    const id = Symbol("ingest");
    this.held.set(id, bytes);
    this.bytes += bytes;
    let left = false;
    return {
      reach: (total) => {
        if (left) return;
        const had = this.held.get(id) ?? 0;
        if (total <= had) return;
        const oldest = this.held.keys().next().value === id;
        if (!oldest && this.maxBytes > 0 && this.bytes + (total - had) > this.maxBytes) {
          throw new IngestBusy();
        }
        this.held.set(id, total);
        this.bytes += total - had;
      },
      leave: () => {
        if (left) return;
        left = true;
        this.bytes -= this.held.get(id) ?? 0;
        this.held.delete(id);
      },
    };
  }

  /** What is in flight now. */
  get inFlight(): { requests: number; bytes: number } {
    return { requests: this.held.size, bytes: this.bytes };
  }
}
