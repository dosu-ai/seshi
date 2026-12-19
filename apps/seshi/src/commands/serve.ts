import { parseArgs } from "node:util";
import { createApp, maxBodyBytes } from "@seshi/api";
import { checkServerConfig, reviewPromptFiles, serverDropInDir } from "@seshi/config";
import { lineLogger, type ReloadTrigger, SERVERLESS_BUCKET_WARNING } from "@seshi/instance";
import { VERSION } from "@seshi/model";
import { readLayout } from "@seshi/store";
import { EXIT } from "../cli/exit";
import { fail, helpOrUsageError } from "../cli/output";
import { watchConfig } from "./config-watch";
import type { CommandContext } from "./index";
import { openServer, serverFailure } from "./server-instance";

export { ServeConfigError } from "../cli/failures";
export { serveSettings } from "./serve-settings";

export function requestBodyCap(limits: {
  max_upload_bytes: number;
  max_otlp_bytes: number;
}): number {
  const uploadCapAsJson = maxBodyBytes(limits.max_upload_bytes);
  const otlpCap = limits.max_otlp_bytes;
  return Math.max(uploadCapAsJson, otlpCap);
}

const USAGE =
  "usage: seshi serve [--config <file>] [--listen <host:port>] [--roles api,worker] [--set path=value]…";

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** How long a stop gives the jobs, and each part of the instance, to close; twice this bounds
 * closing the instance as a whole. */
const CLOSE_MS = 5_000;

async function start(ctx: CommandContext, argv: string[]): Promise<number | undefined> {
  let values: { config?: string; listen?: string; roles?: string; set?: string[] };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        config: { type: "string" },
        listen: { type: "string" },
        roles: { type: "string" },
        set: { type: "string", multiple: true },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, false, message(err), USAGE);
  }
  const log = lineLogger(ctx.stdout, ctx.stderr);
  const { instance, loaded, settings } = await openServer(ctx, values, {
    log,
    trustCwdConfig: true,
  });
  for (const warning of checkServerConfig(loaded.config).warnings) log.warn(warning);
  const { owners, url } = settings;

  if (instance.api && owners.length === 0 && !settings.auth.oidc && !settings.auth.github) {
    const live = await instance.auth.tokens.list().catch(() => []);
    if (live.length === 0) {
      log.warn(
        "no token can call this server yet: run `seshi admin init` where this config is, or set auth.tokens",
      );
    }
  }

  const app = createApp(instance);
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: settings.hostname,
      port: settings.port,
      maxRequestBodySize: requestBodyCap(settings.limits),
      // A large upload or a long list against a bucket can take more than Bun's 10s default.
      idleTimeout: 120,
      fetch: app.fetch,
    });
  } catch (err) {
    await instance.close(1000);
    const code = (err as { code?: unknown }).code;
    const why =
      code === "EADDRINUSE"
        ? "the address is in use (another seshi serve, or another program)"
        : message(err);
    return fail(
      ctx,
      false,
      EXIT.config,
      "listen",
      `cannot listen on ${loaded.config.server.listen}: ${why}; set server.listen or --listen`,
    );
  }
  // Shutdown is in place before the instance starts anything: a SIGINT or SIGTERM from here on
  // closes the instance, and with it the sql workers it starts in the background.
  let watcher: ReturnType<typeof watchConfig> | undefined;
  /** Stop listening and let in-flight requests finish for `graceMs`, then close the
   * connections still open, so none is mid-request when the index and pools close. */
  async function drain(graceMs: number): Promise<void> {
    const drained = await Promise.race([
      server.stop().then(() => true),
      Bun.sleep(graceMs).then(() => false),
    ]);
    if (!drained) await server.stop(true);
  }
  let stopping = false;
  async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (stopping) {
      log.warn(`${signal} again: exiting without waiting`);
      process.exit(EXIT.failure);
    }
    stopping = true;
    watcher?.close();
    // The jobs stop at once; requests get server.shutdown_grace, and a worker-only instance,
    // which answers only probes, none.
    await Promise.all([
      drain(instance.api ? settings.shutdownGraceMs : 0),
      instance.jobs.stop(CLOSE_MS),
    ]);
    await Promise.race([instance.close(CLOSE_MS), Bun.sleep(2 * CLOSE_MS)]);
    process.exit(EXIT.ok);
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  instance.start();
  const marker = await readLayout(instance.store).catch(() => null);
  if (marker?.mode === "serverless") log.warn(SERVERLESS_BUCKET_WARNING);

  const host = ["0.0.0.0", "::"].includes(settings.hostname) ? "localhost" : settings.hostname;
  const who = [
    ...(settings.auth.orgKey ? ["the org key"] : []),
    ...(settings.auth.oidc ? [`sign-in through ${settings.auth.oidc.issuer}`] : []),
    ...(settings.auth.github
      ? [`sign-in with GitHub (${settings.auth.github.orgs.join(", ")})`]
      : []),
    ...(owners.length > 0 ? [`static tokens for ${owners.join(", ")}`] : []),
    "seshi tokens",
  ].join(", ");
  const serving = instance.api
    ? `accepting ${who}`
    : "worker only: /healthz, /readyz and nothing else";
  const jobs = instance.jobs
    .list()
    .filter((job) => instance.jobs.runsHere(job))
    .map((job) => job.name);
  ctx.stdout(
    `roles: ${instance.roles.join(", ")} (instance ${instance.id})${
      jobs.length > 0 ? `; jobs: ${jobs.join(", ")}` : ""
    }`,
  );
  if (instance.redaction.packs.length > 0) {
    const packs = instance.redaction.packs.map((p) => p.id).join(", ");
    ctx.stdout(
      `redaction: packs ${packs} (from ${settings.redactionPacks.join(", ")}) on top of the built-in rules ${instance.redaction.builtinVersion}; rule set ${instance.redaction.hash.slice(0, 12)}`,
    );
  }

  // Config reload (F1.5, revised): SIGHUP, POST /v1/admin/reload and, with
  // server.watch_config, a change to the files all run instance.reload, one at a time.
  const configFile = loaded.file;
  async function reload(trigger: ReloadTrigger): Promise<void> {
    const report = await instance.reload(trigger);
    if (report.outcome === "unchanged") {
      log.info(`config reload (${trigger}): nothing changed (generation ${report.generation})`);
    } else if (report.outcome === "applied") {
      for (const warning of checkServerConfig(instance.config).warnings) log.warn(warning);
    }
    watcher?.rearm();
  }
  if (configFile !== undefined) {
    process.on("SIGHUP", () => void reload("signal"));
    if (loaded.config.server.watch_config) {
      watcher = watchConfig({
        files: () => [
          configFile,
          ...instance.config.redaction.packs,
          ...reviewPromptFiles(instance.config.review),
        ],
        dirs: () => [serverDropInDir(configFile)],
        onChange: () => void reload("watch"),
        onError: (err) => log.warn(`config watch: ${message(err)}`),
      });
    }
  } else {
    process.on("SIGHUP", () =>
      log.warn("config reload: this server was started without a config file; nothing to read"),
    );
  }

  function announceListening(): void {
    ctx.stdout(
      `seshi ${VERSION} listening on http://${host}:${server.port}, storing sessions in ${url} (deployment ${instance.deployment}); ${serving}${
        loaded.file ? ` (config ${loaded.file})` : ""
      }`,
    );
  }
  announceListening();
  return undefined;
}

export async function run(ctx: CommandContext): Promise<number | undefined> {
  try {
    return await start(ctx, ctx.argv);
  } catch (err) {
    const code = serverFailure(ctx, false, err);
    if (code === undefined) throw err;
    return code;
  }
}
