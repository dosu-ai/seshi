import type { HeldUploaderLock, PassSummary, Uploader } from "@seshi/capture";

/** How long `passUntilSettled` keeps waiting on a busy server before it leaves the rest to
 * the background uploader: the uploader's own retry window. */
export const BUSY_WINDOW_MS = 30 * 60_000;

export interface SettleOptions {
  maxPasses?: number;
  /** Give up waiting on a busy server after this long (`BUSY_WINDOW_MS`). */
  busyWindowMs?: number;
  /** After each pass, with what it did; for a progress line. */
  onPass?: (summary: PassSummary) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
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
  const giveUpAt = now() + (options.busyWindowMs ?? BUSY_WINDOW_MS);
  for (let passes = 0; passes < maxPasses; ) {
    if (!lock.beat()) return undefined;
    const summary = await uploader.pass({ only });
    options.onPass?.(summary);
    if (summary.signIn) return summary.signIn;
    if (summary.busyMs !== undefined) {
      if (now() >= giveUpAt) return undefined;
      await sleep(Math.max(summary.busyMs, 250));
      continue;
    }
    passes++;
    if (summary.uploaded === 0 && summary.retracted === 0) return undefined;
  }
  return undefined;
}
