import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readState } from "@seshi/capture";
import { openAccount } from "../account/account";
import { isLoopbackServer } from "../account/credential";
import { EXIT, type ExitCode } from "../cli/exit";
import { failWith } from "../cli/failures";
import { emit, fail, helpOrUsageError } from "../cli/output";
import { printable, styleFor } from "../cli/style";
import { Cancelled } from "../cli/terminal";
import {
  defaultRealStoreDir,
  localStoreDir,
  type ProtectedPath,
  resolveLocalOwner,
  resolveSandboxRoot,
  sandboxLayout,
} from "../local/sandbox";
import { openServerless, serverlessBucketUrl } from "../serverless/open";
import { expandHome, serverlessOf, serverlessOwner, serverlessPaths } from "../serverless/settings";
import {
  type BackfillResult,
  backfillCommand,
  backfillSinceProblem,
  offerBackfill,
  SETUP_BACKFILL_SINCE,
} from "./backfill";
import {
  type CaptureAgentPlan,
  type CaptureInstallPlan,
  planCaptureInstall,
  publicPlan,
  run as runCaptureCmd,
} from "./capture";
import { pathsOf } from "./capture-host";
import { run as runExploreCmd } from "./explore";
import type { CommandContext } from "./index";
import { run as runInitCmd } from "./init";
import { whatsNextLines } from "./next-steps";
import { lastUploadOf } from "./search";

const USAGE = [
  "usage: seshi setup --local [--yes] [--backfill <30d | all> | --no-backfill] [--json]",
  "",
  "Preview (default) or enable real coding-agent capture into a dedicated local store",
  "(~/.local/share/seshi/store) or your already-configured serverless bucket.",
  "Nothing is modified until you pass --yes.",
].join("\n");

export interface LocalCaptureSetupArgs {
  dir?: string;
  yes: boolean;
  json: boolean;
  backfill?: string;
  noBackfill?: boolean;
}

export type RealDestinationResult =
  | {
      ok: true;
      account: ReturnType<typeof openAccount>;
      server?: string;
      serverlessUrl?: string;
      protectedPaths: ProtectedPath[];
    }
  | { ok: false; error: unknown; message: string };

function withoutLoopbackEnvTarget(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  if (!env.SESHI_TOKEN?.trim() || !env.SESHI_SERVER?.trim()) return env;
  if (!isLoopbackServer(env.SESHI_SERVER.trim())) return env;
  const cleanEnv = { ...env };
  delete cleanEnv.SESHI_SERVER;
  delete cleanEnv.SESHI_TOKEN;
  return cleanEnv;
}

export function resolveRealDestination(ctx: CommandContext): RealDestinationResult {
  try {
    const cleanEnv = withoutLoopbackEnvTarget(ctx.env);
    const cleanCtx: CommandContext = { ...ctx, env: cleanEnv };
    const account = openAccount(cleanCtx);
    const server = account.cli.server;
    const protectedPaths: ProtectedPath[] = [
      { label: "CLI config", path: account.cliFile },
      { label: "CLI config folder", path: account.dir },
      { label: "capture state", path: pathsOf(cleanCtx).paths.dir },
    ];
    let serverlessUrl: string | undefined;
    const settings = serverlessOf(account.cli);
    if (settings) {
      if (settings.config !== undefined) {
        protectedPaths.push({
          label: "store config",
          path: expandHome(settings.config, account.home),
        });
      }
      serverlessUrl = serverlessBucketUrl(account.cli, cleanEnv, account.home);
      const storeDir = localStoreDir(serverlessUrl);
      if (storeDir !== undefined) protectedPaths.push({ label: "store", path: storeDir });
    }
    return {
      ok: true,
      account,
      ...(server !== undefined ? { server } : {}),
      ...(serverlessUrl !== undefined ? { serverlessUrl } : {}),
      protectedPaths,
    };
  } catch (err) {
    return {
      ok: false,
      error: err,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function shortenPath(path: string, home: string): string {
  if (path === home) return "~";
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

function firstErrorLine(lines: readonly string[]): string {
  const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
  return nonEmpty[0] ?? "command failed";
}

function planErrorSummary(plan: CaptureInstallPlan): string[] {
  const errors = plan.agents
    .filter((a) => a.error !== undefined)
    .map((a) => `${a.agent}: ${a.error}`);
  if (plan.stateError) errors.push(`state: ${plan.stateError}`);
  return errors;
}

function isActionableAgent(agent: CaptureAgentPlan): boolean {
  return agent.error === undefined && agent.blocked !== true && agent.files.length > 0;
}

const STATE_ACTION_TEXT: Record<CaptureInstallPlan["stateAction"], string> = {
  create: "create capture state",
  modify: "update capture state",
  unchanged: "unchanged",
};

function sandboxExists(ctx: CommandContext, dir: string | undefined): boolean {
  try {
    return existsSync(
      sandboxLayout(resolveSandboxRoot(ctx.env, { ...(dir !== undefined ? { dir } : {}) }))
        .metaFile,
    );
  } catch {
    return false;
  }
}

export const SANDBOX_SEPARATE_NOTE =
  "The sample session stays in the sandbox (seshi local search …); seshi search covers your real sessions from now on.";

export async function runLocalCaptureSetup(
  rawCtx: CommandContext,
  args: LocalCaptureSetupArgs,
  commandLabel = "seshi setup --local",
): Promise<number | undefined> {
  const ctx: CommandContext = { ...rawCtx, env: withoutLoopbackEnvTarget(rawCtx.env) };
  const home = ctx.env.HOME || ctx.env.USERPROFILE || "";
  const showPath = (p: string) => (home ? shortenPath(p, home) : p);
  const style = await styleFor(ctx, { json: args.json });

  const realDest = resolveRealDestination(ctx);
  if (!realDest.ok) {
    return failWith(ctx, args.json, realDest.error);
  }
  const { account, server: existingServer, serverlessUrl: existingBucket } = realDest;

  const realStoreDir = defaultRealStoreDir(ctx.env);
  const realStoreUrl = pathToFileURL(realStoreDir).href.replace(/\/+$/, "");
  const owner = existingBucket ? serverlessOwner(account.cli, ctx.env) : resolveLocalOwner(ctx.env);
  const initPaths = serverlessPaths(ctx.env, account.home, realStoreUrl);
  const bucketMarkerPath = join(realStoreDir, "seshi.json");

  if (existingServer !== undefined) {
    if (args.yes) {
      return fail(
        ctx,
        args.json,
        EXIT.conflict,
        "existing_server",
        `this machine already sends sessions to ${existingServer} (${account.cliFile}); refusing to overwrite it. Run \`seshi capture install\` to keep your server, or \`seshi logout\` first to switch to a local store.`,
      );
    }
    const plan = await planCaptureInstall(ctx);
    emit(
      ctx,
      args.json,
      {
        dry_run: true,
        existing_destination: { mode: "server", url: existingServer, config: account.cliFile },
        plan: publicPlan(plan),
      },
      () => [
        `This machine already sends sessions to ${printable(existingServer)} (${showPath(account.cliFile)}).`,
        "  seshi local stays a private sandbox and will not overwrite your server config.",
        "  To install agent hooks for your team server:  seshi capture install --dry-run",
        `  To switch to a local folder instead:          seshi logout, then ${commandLabel}`,
      ],
    );
    return EXIT.ok;
  }

  const plan = await planCaptureInstall(ctx);
  const planErrors = planErrorSummary(plan);
  const actionableAgents = plan.agents.filter(isActionableAgent);
  const blockedAgents = plan.agents.filter((a) => a.error === undefined && a.blocked === true);

  const destinationMode = existingBucket ? "existing_serverless" : "new_local_store";
  const targetUrl = existingBucket ?? realStoreUrl;

  if (!args.yes) {
    const detectedLines = plan.agents.flatMap((a) => {
      if (a.error) {
        return [
          `    ${a.agent.padEnd(12)} ${style.status("error", "error")}: ${printable(a.error)}`,
        ];
      }
      const fileLines = a.files.map(
        (f, idx) =>
          `    ${(idx === 0 ? a.agent : "").padEnd(12)} ${showPath(f.path)}  (${f.action}: ${f.summary})`,
      );
      const noteLines = a.notes.map(
        (n, idx) =>
          `    ${(fileLines.length === 0 && idx === 0 ? a.agent : "").padEnd(12)} ${style.warn("note")}: ${n}`,
      );
      return [...fileLines, ...noteLines];
    });

    emit(
      ctx,
      args.json,
      {
        dry_run: true,
        destination: {
          mode: destinationMode,
          url: targetUrl,
          owner,
          config: account.cliFile,
          config_exists: existsSync(account.cliFile),
          ...(existingBucket
            ? {}
            : {
                bucket_marker: bucketMarkerPath,
                storage_test: initPaths.storageTest,
              }),
        },
        state_file: plan.stateFile,
        state_exists: plan.stateExists,
        state_action: plan.stateAction,
        ...(plan.stateError ? { state_error: plan.stateError } : {}),
        agents: publicPlan(plan).agents,
        skipped: plan.skipped,
        backfill: args.noBackfill
          ? { mode: "off" }
          : {
              mode: args.backfill !== undefined ? "run" : "ask",
              since: args.backfill ?? SETUP_BACKFILL_SINCE,
              visibility: "owner",
            },
      },
      () => [
        "",
        "Preview: enable live capture for your coding agents (dry run — nothing changed)",
        "",
        "  Where real sessions will go:",
        existingBucket
          ? `    Store       ${existingBucket}  (existing bucket preserved, owner ${owner})`
          : `    Store       ${realStoreUrl}  (new, separate from local sandbox)`,
        ...(existingBucket
          ? []
          : [
              `    Marker      ${showPath(bucketMarkerPath)}  (create layout marker)`,
              `    Receipt     ${showPath(initPaths.storageTest)}  (create storage-test receipt)`,
            ]),
        existingBucket
          ? `    Config      ${showPath(account.cliFile)}  (unchanged)`
          : `    Config      ${showPath(account.cliFile)}  (${existsSync(account.cliFile) ? "modify" : "create"} [serverless] + [search], owner ${owner})`,
        plan.stateError
          ? `    State       ${showPath(plan.stateFile)}  (${style.status("error", "error")}: ${printable(plan.stateError)})`
          : `    State       ${showPath(plan.stateFile)}  (${STATE_ACTION_TEXT[plan.stateAction]})`,
        "",
        "  Agent files that will change (existing hooks & settings preserved):",
        ...(detectedLines.length > 0
          ? detectedLines
          : ["    (no supported coding agents detected on this machine)"]),
        ...(plan.skipped.length > 0
          ? [`    not found    ${plan.skipped.join(", ")}  (skipped)`]
          : []),
        "",
        "  History & privacy:",
        "    - Installing reads and uploads no past transcripts: new sessions from install onward",
        "      are captured, redacted locally before write.",
        "    - To make past sessions searchable at once, the apply step offers an opt-in backfill:",
        "      it counts them here first (sessions, repos, dates), sends nothing unless you say yes,",
        "      and stores them private to you. Scripts: --backfill 30d (or all), or --no-backfill.",
        "",
        "  How to pause, retract, or undo anytime:",
        "    Pause capture:           seshi capture pause 2h   (resume: seshi capture resume)",
        "    Exclude a repo/folder:   seshi capture off --path ~/work/private",
        "    Turn off & retract one:  /session-capture off     (inside the agent; removes stored copy)",
        "    Remove all hooks:        seshi capture uninstall  (stops new capture; already-stored sessions stay)",
        "",
        planErrors.length > 0
          ? `Fix the error(s) above before running \`${commandLabel} --yes\`.`
          : actionableAgents.length === 0
            ? blockedAgents.length > 0
              ? "No detected agent can be installed automatically (see notes above)."
              : "Install a supported agent (or name one with `seshi capture install <agent>`) when ready."
            : `To apply:  ${commandLabel} --yes`,
      ],
    );
    return planErrors.length > 0 ? EXIT.config : EXIT.ok;
  }

  if (planErrors.length > 0) {
    return fail(
      ctx,
      args.json,
      EXIT.config,
      "invalid_capture_state",
      `cannot install capture hooks: ${planErrors.join("; ")}`,
    );
  }
  if (plan.agents.length === 0) {
    return fail(
      ctx,
      args.json,
      EXIT.notFound,
      "no_agent",
      `no supported coding agents detected (${plan.skipped.join(", ")}); nothing changed`,
    );
  }
  if (actionableAgents.length === 0) {
    const reasons = blockedAgents.flatMap((a) => a.notes.map((n) => `${a.agent}: ${n}`)).join("; ");
    return fail(
      ctx,
      args.json,
      EXIT.conflict,
      "agents_blocked",
      `no detected agent can be installed (${reasons || "existing non-seshi files block install"}); nothing changed`,
    );
  }

  if (existingBucket) {
    try {
      const bucket = await openServerless({
        cli: account.cli,
        env: ctx.env,
        home: account.home,
        integrations: await ctx.integrations(),
        secrets: account.secrets,
        write: true,
        search: false,
      });
      await bucket.close();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return fail(
        ctx,
        args.json,
        EXIT.config,
        "destination_unusable",
        `cannot capture into ${existingBucket} (${account.cliFile}): ${why}; no agent hooks were installed`,
      );
    }
  }

  let configuredNewStore = false;
  if (!existingBucket) {
    const captured = { out: [] as string[], err: [] as string[] };
    const initCode = await runInitCmd({
      ...ctx,
      argv: ["--serverless", "--url", realStoreUrl, "--owner", owner, "--json"],
      stdout: (line) => captured.out.push(line),
      stderr: (line) => captured.err.push(line),
    });
    if (initCode !== EXIT.ok) {
      return fail(
        ctx,
        args.json,
        initCode as ExitCode,
        "init_failed",
        firstErrorLine([...captured.err, ...captured.out]),
      );
    }
    configuredNewStore = true;
  }

  const installOut: string[] = [];
  const installErr: string[] = [];
  const installCode = await runCaptureCmd({
    ...ctx,
    argv: ["install", "--json"],
    stdout: (line) => installOut.push(line),
    stderr: (line) => installErr.push(line),
  });
  let installDoc: {
    installed?: { agent: string; changed: string[]; notes: string[] }[];
    failed?: { agent: string; error: string }[];
  } = {};
  try {
    installDoc = JSON.parse(installOut.join("\n")) as typeof installDoc;
  } catch {
    installDoc = {};
  }

  const installed = installDoc.installed ?? [];
  const failedAgents = installDoc.failed ?? [];
  const activeInstalled = installed.filter((r) => r.changed.length > 0);
  const anyActive =
    activeInstalled.length > 0 || (installCode === EXIT.ok && actionableAgents.length > 0);

  const capturing = installCode === EXIT.ok && anyActive;
  const appliedDoc = {
    applied: true,
    destination: {
      mode: destinationMode,
      url: targetUrl,
      configured: configuredNewStore,
      config: account.cliFile,
    },
    installed,
    ...(failedAgents.length > 0 ? { failed: failedAgents } : {}),
  };
  const appliedLines = (): string[] => [
    "",
    ...(configuredNewStore
      ? [`  ${style.status("configured", "success")}  ${targetUrl} (${showPath(account.cliFile)})`]
      : [
          `  ${style.status("kept", "success")}        ${targetUrl} (${showPath(account.cliFile)})`,
        ]),
    ...installed.flatMap((r) => [
      `  ${style.status(r.changed.length > 0 ? "installed" : "skipped", r.changed.length > 0 ? "success" : "warn")}   ${r.agent}${r.changed.length > 0 ? `: ${r.changed.map(showPath).join(", ")}` : ""}`,
      ...r.notes.map((n) => `               ${style.warn("note")}: ${n}`),
    ]),
    ...failedAgents.map(
      (f) => `  ${style.status("failed", "error")}      ${f.agent}: ${printable(f.error)}`,
    ),
    "",
    ...(capturing
      ? ["Live capture is active for new sessions."]
      : [
          "Capture was not fully enabled (see errors or notes above).",
          ...installErr.map((line) => `  ${line}`),
        ]),
    ...(capturing && sandboxExists(ctx, args.dir) ? ["", SANDBOX_SEPARATE_NOTE] : []),
  ];
  if (!args.json) emit(ctx, false, appliedDoc, appliedLines);

  let backfill: BackfillResult | undefined;
  if (capturing) {
    try {
      backfill = await offerBackfill(ctx, {
        ...(args.backfill !== undefined ? { since: args.backfill } : {}),
        ...(args.noBackfill ? { skip: true } : {}),
        json: args.json,
        nextSteps: false,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      backfill = { state: "failed", since: args.backfill ?? SETUP_BACKFILL_SINCE, reason };
      if (!args.json) {
        ctx.stdout(`  The backfill stopped: ${printable(reason)}`);
        ctx.stdout(`  Make past sessions searchable later:  ${backfillCommand(backfill.since)}`);
      }
    }
  }
  if (args.json) {
    emit(ctx, true, { ...appliedDoc, ...(backfill ? { backfill } : {}) }, appliedLines);
    return installCode;
  }
  if (!capturing) return installCode;
  // One block, printed last, so the next step is what is on screen when setup finishes.
  // Sessions this machine stored before count only when setup kept the store they went to.
  const hasSessions = (backfill?.sent ?? 0) > 0 || (!configuredNewStore && storedSessionsSeen(ctx));
  // Agents whose hooks are in place: a note (an optional skill file left alone) does not stop capture.
  const failedNames = new Set(failedAgents.map((f) => f.agent));
  const agents = installed.map((r) => r.agent).filter((a) => !failedNames.has(a));
  for (const line of whatsNextLines({ agents, hasSessions }, style)) ctx.stdout(line);
  if (hasSessions && (await askYes(ctx, "\nOpen seshi explore now? [Y/n] "))) {
    ctx.stdout("");
    // Explore keeps running until Ctrl-C (undefined keeps the process up). Capture is on
    // whatever happens: if explore cannot start, it says why and setup still succeeds.
    try {
      const explored = await runExploreCmd({ ...ctx, argv: [] });
      return explored === undefined ? undefined : installCode;
    } catch (err) {
      ctx.stderr(
        `seshi: explore could not start (${printable(err instanceof Error ? err.message : String(err))}); run seshi explore later`,
      );
      return installCode;
    }
  }
  return installCode;
}

/** Whether this machine has stored any session yet, by its capture state (as `lastUploadOf`
 * reads it, older state included). */
function storedSessionsSeen(ctx: CommandContext): boolean {
  try {
    return lastUploadOf(readState(pathsOf(ctx).paths)) !== undefined;
  } catch {
    return false;
  }
}

/** A yes/no question on the terminal, yes by default; false without a terminal to ask on. */
async function askYes(ctx: CommandContext, question: string): Promise<boolean> {
  if (ctx.tty?.stdin !== true || ctx.terminal === undefined) return false;
  // A CI runner can have a pseudo-terminal with nobody at it.
  if (ctx.env.CI !== undefined && ctx.env.CI !== "" && ctx.env.CI !== "false") return false;
  try {
    const answer = await (await ctx.terminal()).ask(question);
    return /^(y(es)?)?$/i.test(answer.trim());
  } catch (err) {
    if (err instanceof Cancelled) return false;
    throw err;
  }
}

export async function run(ctx: CommandContext): Promise<number | undefined> {
  let local = false;
  let yes = false;
  let json = false;
  let backfill: string | undefined;
  let noBackfill = false;

  for (let i = 0; i < ctx.argv.length; i++) {
    const w = ctx.argv[i] as string;
    if (w === "--help" || w === "-h") {
      ctx.stdout(USAGE);
      return EXIT.ok;
    }
    if (w === "--local") local = true;
    else if (w === "--yes" || w === "-y") yes = true;
    else if (w === "--json") json = true;
    else if (w === "--no-backfill") noBackfill = true;
    else if (w === "--backfill" || w.startsWith("--backfill=")) {
      const value = w.includes("=") ? w.slice(w.indexOf("=") + 1) : ctx.argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        return helpOrUsageError(ctx, json, "--backfill needs a duration (30d) or all", USAGE);
      }
      const problem = backfillSinceProblem(value);
      if (problem) return helpOrUsageError(ctx, json, problem, USAGE);
      backfill = value;
      if (!w.includes("=")) i++;
    } else if (w.startsWith("-")) {
      return helpOrUsageError(ctx, json, `unknown option ${w}`, USAGE);
    } else {
      return helpOrUsageError(ctx, json, `unexpected argument '${w}'`, USAGE);
    }
  }
  if (!local) {
    return helpOrUsageError(
      ctx,
      json,
      "pass --local to preview or set up real local capture (`seshi setup --local`)",
      USAGE,
    );
  }
  if (backfill !== undefined && noBackfill) {
    return helpOrUsageError(ctx, json, "--backfill and --no-backfill conflict", USAGE);
  }
  return runLocalCaptureSetup(ctx, {
    yes,
    json,
    ...(backfill !== undefined ? { backfill } : {}),
    ...(noBackfill ? { noBackfill } : {}),
  });
}
