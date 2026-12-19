import { isDeepStrictEqual, parseArgs } from "node:util";
import { parseTime } from "@seshi/config";
import { SourceError } from "@seshi/sources";
import { isPreconditionFailed } from "@seshi/store";
import { EXIT, type ExitCode } from "../cli/exit";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import type { CommandContext } from "./index";
import { openServer, SERVER_OPTIONS, serverFailure } from "./server-instance";

const USAGE = [
  "usage: seshi reprocess --source <id> [--since <time>] [--dry-run] [--run] [--json] [--config <file>] [--set path=value]…",
  "Rewinds a polled source. Uploaded sessions (source upload) are rebuilt from the machines that",
  "uploaded them instead: their uploaders resend stale sessions by themselves, and",
  "seshi capture resend [--all | --session <id>] does it by hand.",
].join("\n");

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  let values: {
    config?: string;
    set?: string[];
    source?: string;
    since?: string;
    "dry-run"?: boolean;
    run?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: rest,
      options: {
        ...SERVER_OPTIONS,
        source: { type: "string" },
        since: { type: "string" },
        "dry-run": { type: "boolean" },
        run: { type: "boolean" },
      },
      strict: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  const id = values.source;
  if (!id) return helpOrUsageError(ctx, json, "reprocess needs --source <id>", USAGE);
  let since: Date | undefined;
  if (values.since !== undefined) {
    const at = parseTime(values.since);
    if (at === undefined) {
      return helpOrUsageError(
        ctx,
        json,
        "--since must be a date (2026-11-01) or a time with its offset (2026-11-01T10:00:00Z)",
        USAGE,
      );
    }
    since = new Date(at);
    if (at > Date.now()) {
      return helpOrUsageError(ctx, json, `--since ${since.toISOString()} is in the future`, USAGE);
    }
  }
  const dryRun = values["dry-run"] === true;
  if (dryRun && values.run)
    return helpOrUsageError(ctx, json, "--dry-run and --run conflict", USAGE);
  try {
    const { instance } = await openServer(ctx, values, {
      roles: [],
      probe: [],
      claimUnmarkedBucket: !dryRun,
    });
    try {
      const rewind = await instance.sources.rewind(id, { ...(since ? { since } : {}), dryRun });
      const report = values.run ? await instance.sources.run(id) : undefined;
      emit(ctx, json, { rewind, ...(report ? { run: report } : {}) }, () => {
        const target = since ? `to ${since.toISOString()}` : "to the start";
        const lines = [
          `${dryRun ? "would rewind" : "rewound"} source ${id} ${target}: checkpoint ${JSON.stringify(rewind.before)} → ${JSON.stringify(rewind.after)}`,
        ];
        if (since && rewind.before !== null && isDeepStrictEqual(rewind.before, rewind.after)) {
          lines.push(
            `checkpoint unchanged: the source has read nothing since ${since.toISOString()} yet`,
          );
        }
        if (report) {
          lines.push(
            `ran once: ${report.outcome}, ${report.submitted} envelope(s) submitted${report.error ? ` (${report.error})` : ""}`,
          );
        } else if (!dryRun) {
          lines.push(`the worker reads it again on its next run (or: seshi sync run ${id})`);
        }
        return lines;
      });
      if (report?.outcome === "discarded") return EXIT.conflict;
      if (report?.outcome === "error") return EXIT.failure;
      return EXIT.ok;
    } finally {
      await instance.close();
    }
  } catch (err) {
    if (err instanceof SourceError) {
      const code: ExitCode =
        err.code === "unknown_source"
          ? EXIT.notFound
          : err.code === "busy"
            ? EXIT.conflict
            : EXIT.failure;
      return fail(ctx, json, code, err.code, err.message);
    }
    if (isPreconditionFailed(err)) {
      return fail(
        ctx,
        json,
        EXIT.conflict,
        "conflict",
        `a run moved the checkpoint of source ${id} while it was rewound; run reprocess again`,
      );
    }
    const code = serverFailure(ctx, json, err);
    if (code === undefined) throw err;
    return code;
  }
}
