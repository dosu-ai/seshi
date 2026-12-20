/** Renew a credential this long before it expires, or halfway through a shorter life. */
const RENEW_BEFORE_MS = 5 * 60 * 1000;
/** How long to wait before retrying a failed renewal while the cached credential is still valid. */
const DEFAULT_RETRY_COOLDOWN_MS = 30 * 1000;

export interface Renewable<T> {
  value: T;
  /** When to ask for a new one (ms since the epoch). */
  renewAt: number;
  /** When the credential actually stops working (ms since the epoch). While still before this,
   * a failed renewal keeps serving the cached credential and retries after a cooldown. */
  expiresAt?: number;
}

/** When to renew a credential that lasts `lifetimeMs` from `nowMs`: five minutes before it
 * expires, or halfway through when it has less than ten minutes to live (a metadata server
 * may hand out its cached credential close to its end). */
export function renewAt(nowMs: number, lifetimeMs: number): number {
  return nowMs + lifetimeMs - Math.min(RENEW_BEFORE_MS, Math.max(0, lifetimeMs) / 2);
}

/** A source that calls `exchange` when it has nothing or what it has is due for renewal;
 * concurrent callers share one exchange, and a failed one is tried again on the next call.
 * When `expiresAt` is set and still in the future, a transient renewal failure (or an already-
 * expired refresh answer) falls back to the still-valid cached credential and backs off for
 * `retryCooldownMs` (capped at `expiresAt`) instead of hammering the metadata/STS endpoint on
 * every request. */
export function renewing<T>(
  exchange: () => Promise<Renewable<T>>,
  now: () => Date,
  retryCooldownMs = DEFAULT_RETRY_COOLDOWN_MS,
): () => Promise<T> {
  let current: Renewable<T> | undefined;
  let pending: Promise<T> | undefined;
  return () => {
    const at = now().getTime();
    if (current && current.renewAt > at) return Promise.resolve(current.value);
    pending ??= exchange()
      .then((fresh) => {
        const doneAt = now().getTime();
        // Never overwrite unexpired cached credentials with an already-expired refresh response.
        if (
          current?.expiresAt !== undefined &&
          current.expiresAt > doneAt &&
          fresh.expiresAt !== undefined &&
          fresh.expiresAt <= doneAt
        ) {
          current = {
            ...current,
            renewAt: Math.min(current.expiresAt, doneAt + retryCooldownMs),
          };
          return current.value;
        }
        current = fresh;
        return fresh.value;
      })
      .catch((err) => {
        const failedAt = now().getTime();
        if (current?.expiresAt !== undefined && current.expiresAt > failedAt) {
          current = {
            ...current,
            renewAt: Math.min(current.expiresAt, failedAt + retryCooldownMs),
          };
          return current.value;
        }
        throw err;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}
