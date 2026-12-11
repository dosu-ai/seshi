import { parseDuration } from "@seshi/config";
import { allCaptureAgents } from "../capture-agents";
import { EXIT } from "../cli/exit";
import { printable, styleFor } from "../cli/style";
import { Cancelled } from "../cli/terminal";
import type { CommandContext } from "./index";
import { collect, previewLines, type UploadPreview, withInterrupt } from "./upload";

/** How far back setup offers to look, and the most sessions it sends without being asked for
 * more: a first look, not an archive. `seshi upload --since` goes further. */
export const SETUP_BACKFILL_SINCE = "30d";
export const SETUP_BACKFILL_LIMIT = 200;

/** `--backfill all`: every past session, however old, with no cap (asked for by name). */
export const BACKFILL_ALL = "all";

export interface BackfillRequest {
  /** Backfill this far back without asking (`--backfill 30d`), or everything (`all`): the
   * scripted path. */
  since?: string;
  /** Do not offer (`--no-backfill`): print how to do it later. */
  skip?: boolean;
  json: boolean;
  /** Close with where to search and browse (the default). `false` when the caller prints its
   * own next steps after this. */
  nextSteps?: boolean;
}

export interface BackfillResult {
  /** `skipped`: not offered (asked not to, no terminal, or --json without --backfill).
   * `declined`: offered, and the answer was no. `none`: nothing past to send. */
  state: "skipped" | "declined" | "none" | "done" | "cancelled" | "failed";
  since: string;
  preview?: UploadPreview;
  /** Sessions stored by this backfill. */
  sent?: number;
  /** The exit code of the upload, when it ran and did not end well. */
  code?: number;
  /** `sessions recent` and a search over what was sent, to show they are searchable. */
  recent?: unknown;
  search?: { query: string; hits: number };
  /** Why it failed, when it threw. */
  reason?: string;
}

/** Whether `since` is a duration `seshi upload --since` takes, or `all`. */
export function backfillSinceProblem(since: string): string | undefined {
  return since === BACKFILL_ALL || parseDuration(since) !== undefined
    ? undefined
    : `--backfill takes a duration (7d, 30d) or all, not '${since}'`;
}

/** The `seshi upload` command that backfills `since` (a duration, or `all`), owner-only. */
export function backfillCommand(since: string): string {
  return `seshi upload ${since === BACKFILL_ALL ? "--all" : `--since ${since}`} --private`;
}

/** "the last 30d", or "all time" for `all`. */
const windowOf = (since: string) => (since === BACKFILL_ALL ? "all time" : `the last ${since}`);

const laterHint = (since: string) =>
  `  Make past sessions searchable later:  ${backfillCommand(since)} --dry-run   (then without --dry-run${since === BACKFILL_ALL ? "" : "; --all for every session"})`;

/** The opt-in step at the end of setup that makes past sessions searchable at once: preview what
 * a backfill would send (counted on this machine; nothing leaves it), ask, send it in the
 * foreground with progress (Ctrl-C cancels), then show the newest sessions and a search over
 * them. Sessions it adds are stored owner-only. Run it once capture points at its destination;
 * it prints as it goes, unless `json`. */
export async function offerBackfill(
  ctx: CommandContext,
  request: BackfillRequest,
): Promise<BackfillResult> {
  const { json } = request;
  const since = request.since ?? SETUP_BACKFILL_SINCE;
  const all = since === BACKFILL_ALL;
  const sinceMs = all ? undefined : parseDuration(since);
  const say = (...lines: string[]) => {
    if (!json) for (const line of lines) ctx.stdout(line);
  };
  const interactive =
    request.since === undefined && !json && ctx.tty?.stdin === true && ctx.terminal !== undefined;
  if (
    request.skip ||
    (!all && sinceMs === undefined) ||
    (request.since === undefined && !interactive)
  ) {
    say("", laterHint(since));
    return { state: "skipped", since };
  }

  const agents = await allCaptureAgents();
  // `all` was asked for by name: every session, so no cap. The offer and a duration keep it.
  const base = {
    agents,
    positionals: [],
    sinceMs,
    private: true,
    ...(all ? { all: true } : { limit: SETUP_BACKFILL_LIMIT }),
  };
  // Quiet: a preview that cannot run is reported as a failed backfill, not as setup failing.
  const quiet: CommandContext = { ...ctx, stdout: () => {}, stderr: () => {} };
  const previewed = await collect(quiet, true, { ...base, dryRun: true });
  if (typeof previewed === "number" || !previewed.preview) {
    say("", "  Could not look for past sessions.", laterHint(since));
    return {
      state: "failed",
      since,
      ...(typeof previewed === "number" ? { code: previewed } : {}),
    };
  }
  const preview = previewed.preview;
  if (preview.sessions === 0) {
    say(
      "",
      `  No past sessions from ${windowOf(since)} to add: new ones are searchable as you work.`,
    );
    return { state: "none", since, preview };
  }

  const style = await styleFor(ctx, { json });
  if (interactive) {
    say(
      "",
      `Make your past sessions searchable now? (${windowOf(since)}, counted on this machine; nothing has been sent)`,
      ...previewLines(preview, previewed.outcomes, style).map((l) => `  ${l}`),
      "  They are redacted here first and stored private to you (seshi share <session> to show one to your team).",
    );
    let answer = "";
    try {
      answer = await (await (ctx.terminal as NonNullable<CommandContext["terminal"]>)()).ask(
        `Send ${preview.sessions} session${preview.sessions === 1 ? "" : "s"}? [y/N] `,
      );
    } catch (err) {
      if (!(err instanceof Cancelled)) throw err;
    }
    if (!/^y(es)?$/i.test(answer.trim())) {
      say("  Nothing sent.", laterHint(since));
      return { state: "declined", since, preview };
    }
  } else {
    say(
      "",
      `Backfilling ${preview.sessions} past session${preview.sessions === 1 ? "" : "s"} (${windowOf(since)}), stored private to you:`,
    );
  }

  const report = await withInterrupt(ctx, json, (signal) =>
    collect(json ? quiet : { ...ctx, stdout: () => {} }, json, {
      ...base,
      progress: !json,
      signal,
    }),
  );
  if (typeof report === "number") {
    say("  The backfill could not run.", laterHint(since));
    return { state: "failed", since, preview, code: report };
  }
  const sent = report.outcomes.filter((o) => o.result === "uploaded").length;
  if (report.cancelled) {
    say(
      `  ${style.status("Cancelled", "warn")}: ${sent} sent and kept; ${report.cancelled.forgotten} not sent and forgotten${report.cancelled.skipped ? `; ${report.cancelled.skipped} previously skipped ${report.cancelled.skipped === 1 ? "session was" : "sessions were"} left for a later run` : ""}.`,
    );
  } else {
    const held = report.outcomes.filter(
      (o) => o.result !== "uploaded" && o.result !== "up to date" && o.result !== "skipped",
    );
    say(
      `  ${style.status("Collected", "success")} ${sent} session${sent === 1 ? "" : "s"}${held.length > 0 ? `; ${held.length} not sent yet (seshi doctor says why)` : ""}`,
    );
    if (report.signIn) say(`  ${printable(report.signIn.split("\n")[0] ?? "")}`);
  }
  const result: BackfillResult = {
    state: report.cancelled ? "cancelled" : report.code === EXIT.ok ? "done" : "failed",
    since,
    preview,
    sent,
    ...(report.code !== EXIT.ok ? { code: report.code } : {}),
  };
  if (sent > 0)
    Object.assign(
      result,
      await showSearchable(ctx, json, since, preview, request.nextSteps !== false),
    );
  return result;
}

/** Show what was just sent the way the user will find it again: the newest sessions, and a
 * search that finds them (over the repo most of them ran in). A local index (a serverless
 * store) catches up as it is read, so this is what `seshi search` answers; a server indexes on
 * its own schedule, and may not have them yet. */
async function showSearchable(
  ctx: CommandContext,
  json: boolean,
  since: string,
  preview: UploadPreview,
  footer: boolean,
): Promise<Pick<BackfillResult, "recent" | "search">> {
  const out: string[] = [];
  const captureCtx: CommandContext = {
    ...ctx,
    stdout: (line) => out.push(line),
    stderr: () => {},
  };
  const { run: sessions } = await import("./sessions");
  const { run: search } = await import("./search");
  const shown: Pick<BackfillResult, "recent" | "search"> = {};

  // `all`: back to the oldest session sent, in days, so the newest five are among them.
  const days = preview.from
    ? Math.ceil((Date.now() - Date.parse(preview.from)) / 86_400_000) + 1
    : undefined;
  const window = since !== BACKFILL_ALL ? since : days !== undefined ? `${days}d` : undefined;
  const recentArgs = ["recent", ...(window ? ["--since", window] : []), "--limit", "5"];
  if (json) {
    if ((await sessions({ ...captureCtx, argv: [...recentArgs, "--json"] })) === EXIT.ok) {
      try {
        shown.recent = JSON.parse(out.join("\n"));
      } catch {}
    }
  } else {
    ctx.stdout("");
    ctx.stdout("Your newest sessions (seshi sessions recent):");
    await sessions({ ...ctx, argv: recentArgs });
  }

  const query = preview.repos.find((r) => r.name !== "(no folder)")?.name;
  if (query !== undefined) {
    out.length = 0;
    const searchArgs = [query, "--limit", "3"];
    if ((await search({ ...captureCtx, argv: [...searchArgs, "--json"] })) === EXIT.ok) {
      let hits = 0;
      try {
        hits = (JSON.parse(out.join("\n")) as { results?: unknown[] }).results?.length ?? 0;
      } catch {}
      shown.search = { query, hits };
      if (!json && hits > 0) {
        ctx.stdout("");
        ctx.stdout(`A search over them (seshi search ${printable(query)}):`);
        await search({ ...ctx, argv: searchArgs });
      } else if (!json) {
        ctx.stdout("");
        ctx.stdout(
          `  The search index has not caught up with them yet: try seshi search ${printable(query)} in a minute.`,
        );
      }
    }
  }
  if (!json && footer) {
    ctx.stdout("");
    ctx.stdout("  Search your sessions:  seshi search <words>     Browse them:  seshi explore");
  }
  return shown;
}
