import type { HeldUploaderLock, PassOptions, PassSummary, Uploader } from "@seshi/capture";

/** How long `passUntilSettled` keeps waiting on a busy server before it leaves the rest to
 * the background uploader: the uploader's own retry window. */
export const BUSY_WINDOW_MS = 30 * 60_000;

/** The longest `passUntilSettled` sleeps between beats of the uploader lock, well inside the
 * time after which another uploader may take a silent lock over (`STALE_MS`). */
export const BEAT_EVERY_MS = 30_000;

export interface SettleOptions {
  maxPasses?: number;
  /** Give up waiting on a busy server after this long (`BUSY_WINDOW_MS`). */
  busyWindowMs?: number;
  /** Give up waiting on a busy server at this time instead (one window over many calls); a
   * function is asked again at every check, so the deadline can move while it waits. */
  giveUpAt?: number | (() => number);
  /** Aborted: send no more and stop waiting. */
  signal?: AbortSignal;
  /** Send only the sessions this takes, judged again each pass (`seshi upload --in`). */
  admits?: PassOptions["admits"];
  /** After each pass, with what it did; for a progress line. */
  onPass?: (summary: PassSummary) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
}

/** Run uploader passes over `only` while they get somewhere: until a pass sends and retracts
 * nothing, sign-in is needed, another uploader takes the lock over, or `maxPasses`. A pass the
 * server cut short as busy (`429` with `Retry-After`, a backfill from many machines at once)
 * is not the end: it waits as long as the server asked and goes on, for up to `busyWindowMs`,
 * without counting toward `maxPasses`. Returns why uploads wait to sign in, if they do. For a
 * command that uploads in the foreground (`seshi upload`, a cloud hook). */
export async function passUntilSettled(
  uploader: Uploader,
  lock: HeldUploaderLock,
  only: ReadonlySet<string>,
  options: SettleOptions = {},
): Promise<string | undefined> {
  const maxPasses = options.maxPasses ?? 50;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const given = options.giveUpAt ?? now() + (options.busyWindowMs ?? BUSY_WINDOW_MS);
  const giveUpAt = () => (typeof given === "function" ? given() : given);
  const stopped = () => options.signal?.aborted === true;
  for (let passes = 0; passes < maxPasses; ) {
    if (stopped() || !lock.beat()) return undefined;
    const summary = await uploader.pass({
      only,
      ...(options.admits ? { admits: options.admits } : {}),
    });
    options.onPass?.(summary);
    if (summary.signIn) return summary.signIn;
    if (summary.busyMs !== undefined) {
      // As long as the server asked, plus up to a quarter more so the machines it refused
      // together do not all come back at once; never past the window.
      const wait = Math.max(summary.busyMs, 250) * (1 + random() / 4);
      const until = Math.min(now() + wait, giveUpAt());
      if (until <= now()) return undefined;
      while (now() < until) {
        // Short sleeps when it can be cancelled, so Ctrl-C does not wait out the server.
        await sleep(Math.min(until - now(), options.signal ? 1000 : BEAT_EVERY_MS));
        if (stopped() || !lock.beat()) return undefined;
      }
      continue;
    }
    passes++;
    if (summary.uploaded === 0 && summary.retracted === 0) return undefined;
  }
  return undefined;
}

export interface BatchOptions extends Omit<SettleOptions, "giveUpAt" | "onPass"> {
  /** Sessions per batch: the most `only` holds in one `passUntilSettled`. */
  batch: number;
  /** After each pass, with what it did and how many it sent so far. */
  onPass?: (summary: PassSummary, sent: number) => void;
  /** After each batch, with how many of `keys` it has been through. */
  onBatch?: (done: number) => void;
}

/** Send `keys` in batches of `batch`, in order (a backfill, newest first), each with
 * `passUntilSettled`. The busy-server window runs from the last pass the server did not refuse
 * as busy (or that sent something), not from the start: a long backfill (`seshi upload --all`,
 * years of sessions) that the server keeps taking in is never cut short. Once the server has
 * been busy for a whole window, it sends nothing more (`gaveUp`) and leaves the rest to the
 * background uploader, which backs off on its own, instead of trying every batch left once,
 * back to back. Stops too on sign-in, a cancel, or the lock taken over (`lockLost`). */
export async function sendInBatches(
  uploader: Uploader,
  lock: HeldUploaderLock,
  keys: readonly string[],
  options: BatchOptions,
): Promise<{ sent: number; gaveUp: boolean; lockLost?: true; signIn?: string }> {
  const now = options.now ?? Date.now;
  const windowMs = options.busyWindowMs ?? BUSY_WINDOW_MS;
  const { batch, onPass, onBatch, ...settle } = options;
  let sent = 0;
  let progressAt = now();
  let busy = false;
  for (let i = 0; i < keys.length; i += batch) {
    if (options.signal?.aborted) break;
    busy = false;
    const signIn = await passUntilSettled(uploader, lock, new Set(keys.slice(i, i + batch)), {
      ...settle,
      giveUpAt: () => progressAt + windowMs,
      onPass: (pass) => {
        busy = pass.busyMs !== undefined;
        if (!busy || pass.uploaded > 0) progressAt = now();
        sent += pass.uploaded;
        onPass?.(pass, sent);
      },
    });
    if (signIn) return { sent, gaveUp: false, signIn };
    if (options.signal?.aborted) break;
    // Another uploader took the lock over: it sends the rest.
    if (!lock.beat()) return { sent, gaveUp: false, lockLost: true };
    // Still busy when the batch returned: the window ran out.
    if (busy) return { sent, gaveUp: true };
    onBatch?.(Math.min(i + batch, keys.length));
  }
  return { sent, gaveUp: false };
}
