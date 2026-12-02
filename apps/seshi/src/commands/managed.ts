import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { readState, StateUnreadable, writePrivateFile } from "@seshi/capture";
import { ConfigError, loadCliConfig, type ManagedInfo, managedConfigPath } from "@seshi/config";
import { writeFileAtomic } from "@seshi/kit";
import { type Account, managedOrgKey, openAccount } from "../account/account";
import { normalizeServer } from "../account/logins";
import { allCaptureAgents } from "../capture-agents";
import { installService, exec as realExec, serviceInstalled } from "../capture-service";
import { EXIT } from "../cli/exit";
import { failWith } from "../cli/failures";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { hookCommand, isCompiled } from "../cli/spawn";
import {
  installSystemEntry,
  type SystemContext,
  systemEntries,
  systemEntryInstalled,
  uninstallSystemEntry,
  unsafeBinary,
  unsafeFolder,
  windowsLockdown,
} from "../managed/system";
import { isServerless } from "../serverless/settings";
import { applyInstallPlan, planCaptureInstall, serviceCommand, serviceContext } from "./capture";
import { hostOf, pathsOf } from "./capture-host";
import type { CommandContext } from "./index";

const USAGE = [
  "usage: seshi managed status [--json]",
  "       seshi managed reconcile [--dry-run] [--quiet] [--json]",
  "       seshi managed install --config <managed.toml> [--org-key <file>] [--bin <path>] [--dry-run] [--json]",
  "       seshi managed uninstall [--json]",
].join("\n");

/** Where `reconcile` leaves its last outcome, in the user's capture folder, for `status`. */
const LAST_RECONCILE = "managed.json";

const isRoot = () => process.platform !== "win32" && process.getuid?.() === 0;
/** Whether this process may write system folders: root, or Windows (where the OS refuses). */
const mayWriteSystem = () => process.platform === "win32" || isRoot();

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  const [sub, ...argv] = rest;
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: "string" },
        "org-key": { type: "string" },
        bin: { type: "string" },
        "dry-run": { type: "boolean" },
        quiet: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  if (values.help) return helpOrUsageError(ctx, json, "", USAGE);
  try {
    switch (sub) {
      case "status":
        return await status(ctx, json);
      case "reconcile":
        return await reconcile(ctx, json, {
          dryRun: values["dry-run"] === true,
          quiet: values.quiet === true,
        });
      case "install":
        if (typeof values.config !== "string") {
          return helpOrUsageError(ctx, json, "install needs --config <managed.toml>", USAGE);
        }
        return await install(ctx, json, {
          config: values.config,
          ...(typeof values["org-key"] === "string" ? { orgKey: values["org-key"] } : {}),
          ...(typeof values.bin === "string" ? { bin: values.bin } : {}),
          dryRun: values["dry-run"] === true,
        });
      case "uninstall":
        return await uninstall(ctx, json);
      default:
        return helpOrUsageError(
          ctx,
          json,
          sub === undefined ? "managed needs a subcommand" : `unknown subcommand '${sub}'`,
          USAGE,
        );
    }
  } catch (err) {
    if (err instanceof StateUnreadable) return fail(ctx, json, EXIT.config, "state", err.message);
    return failWith(ctx, json, err);
  }
}

function systemContext(ctx: CommandContext, bin: string): SystemContext {
  return { platform: process.platform, bin, exec: ctx.exec ?? realExec };
}

// --- the user's side: reconcile and status ---------------------------------------------------

interface AgentState {
  agent: string;
  /** Found on this machine. */
  detected: boolean;
  /** Wired up, with nothing left to change. */
  current: boolean;
  error?: string;
}

type SignIn = "signed_in" | "org_key" | "serverless" | "needs_sign_in" | "no_server";

interface UserView {
  agents: AgentState[];
  /** Named in `[managed] agents` but not something seshi captures. */
  unknown: string[];
  service: { wanted: boolean; installed: boolean };
  sign_in: SignIn;
  server?: string;
}

/** The agents the managed config wants for this user: those it names (or every one seshi
 * captures) that are found here, each with whether it is already wired up. */
async function userView(ctx: CommandContext, account: Account, managed: ManagedInfo) {
  const host = hostOf(ctx);
  const { paths } = pathsOf(ctx);
  const all = await allCaptureAgents();
  const wanted = managed.settings.agents ?? all.map((a) => a.name);
  const unknown = wanted.filter((name) => !all.some((a) => a.name === name));
  const detected = all.filter((a) => wanted.includes(a.name) && a.installer?.detect(host) === true);
  const command = hookCommand();
  const plan =
    detected.length > 0
      ? await planCaptureInstall(ctx, { agents: detected.map((a) => a.name), command })
      : undefined;
  if (plan?.stateError !== undefined) throw new ConfigError([plan.stateError]);
  const recorded = existsSync(paths.state) ? readState(paths).agents : {};
  const agents: AgentState[] = wanted
    .filter((name) => !unknown.includes(name))
    .map((name) => {
      const planned = plan?.agents.find((a) => a.agent === name);
      if (!planned) return { agent: name, detected: false, current: false };
      const current =
        planned.error === undefined &&
        !planned.blocked &&
        recorded[name] !== undefined &&
        planned.files.every((f) => f.action === "unchanged");
      return {
        agent: name,
        detected: true,
        current,
        ...(planned.error !== undefined
          ? { error: planned.error }
          : planned.blocked
            ? { error: planned.notes.join("; ") || "someone else's files block install" }
            : {}),
      };
    });
  const service = {
    wanted: managed.settings.service,
    installed: managed.settings.service
      ? await serviceInstalled(serviceContext(ctx, serviceCommand(command)))
      : false,
  };
  const view: UserView = {
    agents,
    unknown,
    service,
    sign_in: signInOf(account),
    ...(account.cli.server ? { server: account.cli.server } : {}),
  };
  return { view, plan, all };
}

function signInOf(account: Account): SignIn {
  if (isServerless(account.cli)) return "serverless";
  const server = account.cli.server;
  if (server === undefined) return "no_server";
  if (account.logins.get(normalizeServer(server))) return "signed_in";
  const key = managedOrgKey(account);
  if (key && key.server === normalizeServer(server)) {
    try {
      if (key.read().trim() !== "") return "org_key";
    } catch {
      // Falls through: a key file that cannot be used is no sign-in.
    }
  }
  return "needs_sign_in";
}

function needsUser(account: Account): ManagedInfo {
  if (!account.managed) {
    throw new ConfigError([
      `no managed config at ${managedConfigPath({ env: account.env, platform: process.platform })}: an administrator installs one (seshi managed install)`,
    ]);
  }
  return account.managed;
}

async function reconcile(
  ctx: CommandContext,
  json: boolean,
  options: { dryRun: boolean; quiet: boolean },
): Promise<number> {
  if (isRoot()) {
    return fail(
      ctx,
      json,
      EXIT.usage,
      "root",
      "seshi managed reconcile wires up one user's agents: run it as that user, not as root (the system entry seshi managed install adds does)",
    );
  }
  const account = openAccount(ctx);
  const managed = needsUser(account);
  const { view, plan, all } = await userView(ctx, account, managed);
  const pending = plan?.agents.filter((p) =>
    view.agents.some(
      (a) => a.agent === p.agent && a.detected && !a.current && a.error === undefined,
    ),
  );
  const wantsService = view.service.wanted && !view.service.installed;
  if (options.dryRun) {
    emit(
      ctx,
      json,
      {
        dry_run: true,
        install: pending?.map((p) => ({ agent: p.agent, files: p.files })) ?? [],
        add_service: wantsService,
        ...view,
      },
      () => [
        ...(pending?.length
          ? pending.map(
              (p) =>
                `would install ${p.agent}: ${p.files
                  .filter((f) => f.action !== "unchanged")
                  .map((f) => f.path)
                  .join(", ")}`,
            )
          : ["no agent to install or update"]),
        ...(wantsService ? ["would add the uploader service"] : []),
        signInLine(view),
      ],
    );
    return EXIT.ok;
  }
  const outcome =
    plan && pending && pending.length > 0
      ? await applyInstallPlan(ctx, { ...plan, agents: pending }, all)
      : { results: [], failed: [] };
  const failed = [
    ...outcome.failed,
    ...view.agents
      .filter((a) => a.error !== undefined)
      .map((a) => ({ agent: a.agent, error: a.error as string })),
    ...view.unknown.map((agent) => ({ agent, error: "not an agent seshi captures" })),
  ];
  const service = wantsService
    ? await installService(serviceContext(ctx, serviceCommand(hookCommand())))
    : undefined;
  const ok = failed.length === 0 && (service?.problems.length ?? 0) === 0;
  const record = {
    at: new Date().toISOString(),
    ok,
    installed: outcome.results.map((r) => r.agent),
    failed,
    ...(service ? { service: { entry: service.entry, problems: service.problems } } : {}),
    sign_in: view.sign_in,
  };
  const { paths } = pathsOf(ctx);
  writePrivateFile(join(paths.dir, LAST_RECONCILE), JSON.stringify(record));
  if (options.quiet && ok && !json) return EXIT.ok;
  emit(ctx, json, record, () => [
    ...(outcome.results.length > 0
      ? outcome.results.map(
          (r) => `installed ${r.agent}${r.changed.length > 0 ? `: ${r.changed.join(", ")}` : ""}`,
        )
      : ["every agent the managed config names is already wired up"]),
    ...failed.map((f) => `not installed ${f.agent}: ${f.error}`),
    ...(service
      ? [
          service.problems.length > 0
            ? `service failed: ${service.problems.join("; ")}`
            : `service installed: ${service.entry}`,
        ]
      : []),
    signInLine(view),
  ]);
  return ok ? EXIT.ok : EXIT.failure;
}

function signInLine(view: UserView): string {
  switch (view.sign_in) {
    case "signed_in":
      return `signed in to ${view.server}`;
    case "org_key":
      return `uploading to ${view.server} with the org key the managed config names`;
    case "serverless":
      return "writing the bucket in [serverless] directly";
    case "no_server":
      return "the managed config names no server: sessions stay on this machine";
    default:
      return `not signed in yet: run seshi login (sessions wait until then, and upload after)`;
  }
}

async function status(ctx: CommandContext, json: boolean): Promise<number> {
  const file = managedConfigPath({ env: ctx.env, platform: process.platform });
  const bin = hookCommand()[0] as string;
  const system = {
    config: file,
    present: existsSync(file),
    entry: systemEntries({ platform: process.platform }),
    entry_installed: await systemEntryInstalled(systemContext(ctx, bin)),
  };
  let account: Account | undefined;
  let error: string | undefined;
  try {
    account = openAccount(ctx);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    error = err.message;
  }
  const user =
    account?.managed && !isRoot()
      ? (await userView(ctx, account, account.managed)).view
      : undefined;
  const { paths } = pathsOf(ctx);
  let last: { at: string; ok: boolean } | undefined;
  try {
    last = JSON.parse(readFileSync(join(paths.dir, LAST_RECONCILE), "utf8"));
  } catch {
    last = undefined;
  }
  const problems: string[] = [];
  if (!system.present) problems.push(`no managed config at ${file}`);
  if (error !== undefined) problems.push(error);
  if (system.present && !system.entry_installed) {
    problems.push("the system entry that runs seshi managed reconcile at login is not installed");
  }
  if (user) {
    for (const a of user.agents) {
      if (a.error !== undefined) problems.push(`${a.agent}: ${a.error}`);
      else if (a.detected && !a.current) problems.push(`${a.agent} is not wired up yet`);
    }
    for (const name of user.unknown) {
      problems.push(`[managed] agents names ${name}, which is not an agent seshi captures`);
    }
    if (user.service.wanted && !user.service.installed)
      problems.push("the uploader service is not installed");
    if (user.sign_in === "needs_sign_in")
      problems.push(`not signed in to ${user.server}: run seshi login`);
  }
  const compliant = problems.length === 0;
  emit(
    ctx,
    json,
    {
      compliant,
      problems,
      system,
      ...(account?.managed ? { managed: account.managed } : {}),
      ...(user ? { user } : {}),
      ...(last !== undefined ? { last_reconcile: last } : {}),
    },
    () => [
      `managed config: ${system.present ? file : `none (${file})`}`,
      `system entry: ${system.entry_installed ? "installed" : "not installed"} (${system.entry.join(", ")})`,
      ...(user
        ? [
            ...user.agents.map(
              (a) =>
                `${a.agent}: ${a.error !== undefined ? `error: ${a.error}` : !a.detected ? "not found here" : a.current ? "wired up" : "not wired up yet"}`,
            ),
            ...user.unknown.map((name) => `${name}: not an agent seshi captures`),
            ...(user.service.wanted
              ? [`uploader service: ${user.service.installed ? "installed" : "not installed"}`]
              : []),
            signInLine(user),
          ]
        : []),
      ...(last?.at ? [`last reconcile: ${last.at}${last.ok ? "" : " (failed)"}`] : []),
      compliant ? "compliant" : `needs attention:\n${problems.map((p) => `  ${p}`).join("\n")}`,
    ],
  );
  if (error !== undefined) return EXIT.config;
  return compliant ? EXIT.ok : EXIT.attention;
}

// --- the administrator's side: install and uninstall ----------------------------------------

/** Check a managed config as every user's seshi would read it, before it is put in place. */
function checkManaged(source: string): ManagedInfo {
  const loaded = loadCliConfig({
    managed: source,
    managedFs: {
      readFile: (path) => readFileSync(path, "utf8"),
      // Not in place yet: who may write it is checked where it goes.
      stat: (path) => (existsSync(path) ? { mode: 0o100644, uid: 0 } : undefined),
    },
    env: {},
    resolveSecrets: false,
  });
  if (!loaded.managed) throw new ConfigError([`cannot read ${source}`]);
  return loaded.managed;
}

async function install(
  ctx: CommandContext,
  json: boolean,
  options: { config: string; orgKey?: string; bin?: string; dryRun: boolean },
): Promise<number> {
  const target = managedConfigPath({ env: ctx.env, platform: process.platform });
  const managed = checkManaged(options.config);
  const keyTarget = managed.settings.org_key_file;
  if (options.orgKey !== undefined && keyTarget === undefined) {
    return fail(
      ctx,
      json,
      EXIT.usage,
      "org_key_file",
      "--org-key needs [managed] org_key_file in the managed config: where every user's seshi reads it",
    );
  }
  const named = options.bin ?? (isCompiled() ? (hookCommand()[0] as string) : undefined);
  // The file itself, links resolved: the entry runs it, so no link along the way can be swapped.
  const bin =
    named !== undefined && isAbsolute(named) && existsSync(named) ? realpathSync(named) : named;
  if (bin === undefined || !isAbsolute(bin)) {
    return fail(
      ctx,
      json,
      EXIT.usage,
      "bin",
      "name the installed seshi binary by its absolute path with --bin <path>: the system entry runs it with no PATH to search",
    );
  }
  const unsafe = unsafeBinary(bin, process.platform, { env: ctx.env });
  const binProblem =
    unsafe === undefined
      ? undefined
      : `${bin} would run as every user, so only root may be able to change it, but ${unsafe}: install seshi in a folder only root writes (the scripts in deploy/mdm use /opt/seshi/bin)`;
  const notes: string[] = binProblem && options.dryRun ? [binProblem] : [];
  if (keyTarget !== undefined && options.orgKey === undefined && !existsSync(keyTarget)) {
    notes.push(
      `[managed] org_key_file names ${keyTarget}, which is not there yet: put the org key there, or pass --org-key`,
    );
  }
  if (managed.server === undefined && managed.settings.org_key_file === undefined) {
    notes.push(
      "the managed config names no server: sessions stay on each machine until one is set",
    );
  }
  const plan = {
    config: { from: options.config, to: target },
    ...(options.orgKey !== undefined && keyTarget !== undefined
      ? { org_key: { from: options.orgKey, to: keyTarget } }
      : {}),
    entry: systemEntries({ platform: process.platform }),
    bin,
  };
  if (options.dryRun) {
    emit(ctx, json, { dry_run: true, ...plan, notes }, () => [
      `would write ${target} (from ${options.config})`,
      ...(plan.org_key
        ? [`would write ${plan.org_key.to} (the org key, readable by every user)`]
        : []),
      `would add ${plan.entry.join(", ")}, running ${bin} managed reconcile at each login and hourly`,
      ...notes.map((n) => `note: ${n}`),
    ]);
    return EXIT.ok;
  }
  if (binProblem !== undefined) return fail(ctx, json, EXIT.config, "bin", binProblem);
  if (!mayWriteSystem()) {
    return fail(
      ctx,
      json,
      EXIT.auth,
      "not_root",
      "seshi managed install writes system folders: run it as root (sudo), as an MDM's scripts run",
    );
  }
  // Both read before either is written, so a key that cannot be read changes nothing.
  const config = readFileSync(options.config, "utf8");
  const key = plan.org_key ? readFileSync(plan.org_key.from, "utf8") : undefined;
  const folders = [dirname(target), ...(plan.org_key ? [dirname(plan.org_key.to)] : [])];
  if (process.platform !== "win32") {
    for (const dir of folders) {
      const problem = unsafeFolder(dir);
      if (problem !== undefined) {
        return fail(
          ctx,
          json,
          EXIT.config,
          "folder",
          `${problem}: every user's seshi reads ${dir}, so it must be root's and readable by all`,
        );
      }
    }
  }
  readableFolder(dirname(target));
  writeFileAtomic(target, config, 0o644);
  if (plan.org_key && key !== undefined) {
    readableFolder(dirname(plan.org_key.to));
    writeFileAtomic(plan.org_key.to, key, 0o644);
  }
  const lockdown = process.platform === "win32" ? await lockDownWindows(ctx, target, plan) : [];
  const report = await installSystemEntry(systemContext(ctx, bin));
  report.problems.push(...lockdown);
  emit(ctx, json, { ...plan, entry: report, notes }, () => [
    `wrote ${target}`,
    ...(plan.org_key ? [`wrote ${plan.org_key.to}`] : []),
    `${report.problems.length > 0 ? "system entry failed" : "added"}: ${report.entries.join(", ")}`,
    ...report.problems.map((p) => `  ${p}`),
    ...[...report.notes, ...notes].map((n) => `note: ${n}`),
  ]);
  return report.problems.length > 0 ? EXIT.failure : EXIT.ok;
}

/** Make a folder every user's seshi can read through: the folders it creates are `0755`
 * whatever the umask (an MDM script may run with `077`). Folders that already exist are left as
 * they are; `unsafeFolder` has checked them. */
function readableFolder(dir: string): void {
  if (process.platform === "win32") {
    mkdirSync(dir, { recursive: true });
    return;
  }
  const missing: string[] = [];
  for (let at = dir; !existsSync(at); at = dirname(at)) missing.unshift(at);
  mkdirSync(dir, { recursive: true });
  for (const made of missing) chmodSync(made, 0o755);
}

/** Make the folders the managed config and the org key are in administrators' only (Windows). */
async function lockDownWindows(
  ctx: CommandContext,
  target: string,
  plan: { org_key?: { to: string } },
): Promise<string[]> {
  const exec = ctx.exec ?? realExec;
  const dirs = [...new Set([dirname(target), ...(plan.org_key ? [dirname(plan.org_key.to)] : [])])];
  const problems: string[] = [];
  for (const dir of dirs) {
    for (const words of windowsLockdown(dir)) {
      const { code, output } = await exec(words);
      if (code !== 0) problems.push(`${words.join(" ")} exited ${code}: ${output.trim()}`);
    }
  }
  return problems;
}

async function uninstall(ctx: CommandContext, json: boolean): Promise<number> {
  if (!mayWriteSystem()) {
    return fail(
      ctx,
      json,
      EXIT.auth,
      "not_root",
      "seshi managed uninstall changes system folders: run it as root (sudo)",
    );
  }
  const target = managedConfigPath({ env: ctx.env, platform: process.platform });
  const removed: string[] = [];
  let keyFile: string | undefined;
  if (existsSync(target)) {
    try {
      keyFile = checkManaged(target).settings.org_key_file;
    } catch {
      keyFile = undefined;
    }
  }
  const report = await uninstallSystemEntry(systemContext(ctx, hookCommand()[0] as string));
  if (report.changed) removed.push(...report.entries);
  // The org key goes with the config only when it is in the config's own folder.
  if (keyFile !== undefined && dirname(keyFile) === dirname(target) && existsSync(keyFile)) {
    rmSync(keyFile, { force: true });
    removed.push(keyFile);
  }
  if (existsSync(target)) {
    rmSync(target, { force: true });
    removed.push(target);
  }
  emit(ctx, json, { removed, problems: report.problems }, () => [
    ...(removed.length > 0 ? removed.map((r) => `removed ${r}`) : ["nothing to remove"]),
    ...report.problems.map((p) => `problem: ${p}`),
    "each user's agent hooks stay until they run seshi capture uninstall --service",
  ]);
  return report.problems.length > 0 ? EXIT.failure : EXIT.ok;
}
