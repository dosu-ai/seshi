/**
 * A full garbage collection, where the runtime offers one (Bun), and nothing elsewhere.
 *
 * Bun collects lazily: the copies a long upload leaves behind (its decoded parts, the hash's
 * UTF-8 bytes, one piece's records and trace) stay in the heap until it grows, so a 223 MB log
 * peaked at about 1.05 GB though at most about 0.6 GB of it was in use. Collecting between the
 * pieces of a long log keeps the peak near what is in use, for about 25 ms a piece.
 */
export function collectGarbage(): void {
  (globalThis as { Bun?: { gc(sync: boolean): void } }).Bun?.gc(true);
}
