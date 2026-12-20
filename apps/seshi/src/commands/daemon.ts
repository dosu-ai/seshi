import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  acquireUploaderLock,
  appendLog,
  capturePaths,
  type HeldUploaderLock,
} from "@seshi/capture";
import { parseDuration } from "@seshi/config";
import { LOGINS_FILE, SECRETS_FILE } from "../account/logins";
import { captureRuntime } from "../capture-runtime";
import { EXIT } from "../cli/exit";
import { failWith } from "../cli/failures";
import { emit, helpOrUsageError, takeJson } from "../cli/output";
import { hostOf } from "./capture-host";
import type { CommandContext } from "./index";

const USAGE = "usage: seshi daemon [--keep-alive] [--once] [--idle <duration>] [--json]";

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  let values: { "keep-alive"?: boolean; once?: boolean; idle?: string };
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        "keep-alive": { type: "boolean" },
        once: { type: "boolean" },
        idle: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  const idleMs = values.idle === undefined ? undefined : parseDuration(values.idle);
  if (values.idle !== undefined && idleMs === undefined) {
    return helpOrUsageError(
      ctx,
      json,
      `--idle takes a duration (5m, 1h), not '${values.idle}'`,
      USAGE,
    );
  }

  const paths = capturePaths(hostOf(ctx));
  const log = (line: string) => appendLog(paths.log, `uploader: ${line}`);
  const keepAlive = values["keep-alive"] === true && values.once !== true;
  let lock = acquireUploaderLock(paths);
  // A service entry (`--keep-alive`) waits its turn instead of exiting: launchd would restart
  // it every few seconds, and systemd (`Restart=on-failure`) never would, while an uploader a
  // hook started is still running.
  if (!lock && !keepAlive) {
    emit(ctx, json, { running: true, started: false }, () => [
      "seshi: an uploader is already running",
    ]);
    return EXIT.ok;
  }
  let runtime: Awaited<ReturnType<typeof captureRuntime>> | undefined;
  const stop = new AbortController();
  const onSignal = () => stop.abort();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const open = () =>
    captureRuntime(ctx, {
      log,
      ...(idleMs !== undefined ? { idleMs } : {}),
    });
  try {
    runtime = await open();
    // What the account's files said when this runtime read them: a sign-in while this process
    // waits for the lock, or between two runs of a service, is a change too.
    let seen = accountFingerprint(accountFiles(runtime.account));
    if (values.once && lock) {
      const summary = await runtime.uploader.pass({ sweep: true });
      await runtime.upkeep();
      emit(ctx, json, summary, () => [
        `taken ${summary.taken} · found ${summary.found} · uploaded ${summary.uploaded} · retracted ${summary.retracted} · failed ${summary.failed} · queued ${summary.queued}`,
        ...(summary.signIn ? [`held: ${summary.signIn.split("\n")[0]}`] : []),
      ]);
      return summary.signIn ? EXIT.auth : EXIT.ok;
    }
    for (;;) {
      lock ??= await waitForLock(paths, stop.signal, LOCK_WAIT_MS);
      if (!lock) break;
      log(`started (pid ${process.pid})`);
      // A sign-in, `init` or `capture install` after this uploader started changes where
      // sessions go: watch the account's files, and reopen with what they say now rather than
      // holding sessions for a target this process read before they changed.
      const reopen = new AbortController();
      const watch = watchAccount(runtime.account, ACCOUNT_CHECK_MS, seen, (now) => {
        seen = now;
        reopen.abort();
      });
      const upkeep = upkeepEvery(runtime, UPKEEP_TICK_MS);
      try {
        await runtime.uploader.run({
          signal: AbortSignal.any([stop.signal, reopen.signal]),
          keepAlive,
          lock,
        });
      } finally {
        watch.stop();
        await upkeep.stop();
      }
      if (reopen.signal.aborted && !stop.signal.aborted) {
        runtime = await reopened(runtime, open, log);
        continue;
      }
      lock.release();
      lock = null;
      log("stopped");
      if (!keepAlive || stop.signal.aborted) break;
    }
    return EXIT.ok;
  } catch (err) {
    log(err instanceof Error ? err.message : String(err));
    return failWith(ctx, json, err);
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await runtime?.close();
    lock?.release();
  }
}

const LOCK_WAIT_MS = 30_000;

/** How often a running uploader looks at the account's files for a new sign-in or config. */
export const ACCOUNT_CHECK_MS = 2_000;

/** The files a sign-in, `seshi init` or `seshi capture install` writes: the CLI config, the
 * logins and the credentials file beside them. */
export function accountFiles(account: { cliFile: string; dir: string }): string[] {
  return [account.cliFile, join(account.dir, LOGINS_FILE), join(account.dir, SECRETS_FILE)];
}

/** What the account's files say about where sessions go, leaving out what the uploader itself
 * rewrites when it renews a session: the session's times in the logins and the secrets' values
 * (only their names count). A file that is missing is "-"; one that does not parse (a write in
 * progress, a typo) counts by its whole text, so the next good write is a change too. */
export function accountFingerprint(files: string[]): string {
  const [cli, logins, secrets] = files;
  return createHash("sha256")
    .update(
      JSON.stringify([
        readOr(cli, (text) => text),
        readOr(logins, (text) => {
          const parsed = JSON.parse(text) as { logins?: Record<string, Record<string, unknown>> };
          const kept: Record<string, unknown> = {};
          for (const [key, login] of Object.entries(parsed.logins ?? {})) {
            const { session: _session, generation: _generation, ...rest } = login;
            kept[key] = rest;
          }
          return JSON.stringify({ ...parsed, logins: kept });
        }),
        readOr(secrets, (text) => {
          const parsed = JSON.parse(text) as { secrets?: Record<string, unknown> };
          return JSON.stringify(Object.keys(parsed.secrets ?? {}).sort());
        }),
      ]),
    )
    .digest("hex");
}

function readOr(file: string | undefined, summary: (text: string) => string): string {
  if (file === undefined) return "-";
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return "-";
  }
  try {
    return summary(text);
  } catch {
    return `unparsed:${text}`;
  }
}

/** Call `changed` once, with the new fingerprint, when the account's files no longer match
 * `seen`. */
export function watchAccount(
  account: { cliFile: string; dir: string },
  everyMs: number,
  seen: string,
  changed: (now: string) => void,
): { stop(): void } {
  const files = accountFiles(account);
  const timer = setInterval(() => {
    const now = accountFingerprint(files);
    if (now === seen) return;
    clearInterval(timer);
    changed(now);
  }, everyMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

/** Open a runtime with the account's files as they are now and close `current`. When the new
 * settings cannot be opened (a config with a typo, a file caught mid-write), keep `current` and
 * say why: the next change to the files tries again. */
export async function reopened<R extends { close(): Promise<void> }>(
  current: R,
  open: () => Promise<R>,
  log: (line: string) => void,
): Promise<R> {
  let next: R;
  try {
    next = await open();
  } catch (err) {
    log(
      `the sign-in or CLI config changed, but seshi could not use it (${err instanceof Error ? err.message : String(err)}): keeping the settings it has`,
    );
    return current;
  }
  log("the sign-in or CLI config changed: reopening with the new settings");
  try {
    await current.close();
  } catch (err) {
    log(`closing the old settings: ${err instanceof Error ? err.message : String(err)}`);
  }
  return next;
}

/** How often the daemon looks for due upkeep jobs (serverless mode); each job has its own
 * period. */
export const UPKEEP_TICK_MS = 60_000;

function upkeepEvery(
  runtime: { upkeep(): Promise<void> },
  everyMs: number,
): { stop(): Promise<void> } {
  let running: Promise<void> | undefined;
  const tick = () => {
    if (running) return;
    running = runtime.upkeep().finally(() => {
      running = undefined;
    });
  };
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  tick();
  // Stopping waits for a job already running, so the runtime is not closed under it.
  return {
    stop: async () => {
      clearInterval(timer);
      await running?.catch(() => {});
    },
  };
}

export async function waitForLock(
  paths: ReturnType<typeof capturePaths>,
  signal: AbortSignal,
  everyMs: number,
): Promise<HeldUploaderLock | null> {
  while (!signal.aborted) {
    const lock = acquireUploaderLock(paths);
    if (lock) return lock;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, everyMs);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  return null;
}
