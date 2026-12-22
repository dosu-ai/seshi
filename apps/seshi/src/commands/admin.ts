import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { AdminInitError } from "@seshi/auth";
import type { RebuildsStatus } from "@seshi/client";
import { findServerConfig, SERVER_CONFIG_NAME } from "@seshi/config";
import type { Instance } from "@seshi/instance";
import { openAccount } from "../account/account";
import { type Backend, openBackend, type ServerBackend } from "../backend";
import { EXIT } from "../cli/exit";
import { failWith, Refused } from "../cli/failures";
import { emit, fail, helpOrUsageError, takeJson } from "../cli/output";
import { printable, type Style, styleFor } from "../cli/style";
import { isServerless } from "../serverless/settings";
import { BUCKET_USAGE, bucketAdmin } from "./admin-bucket";
import {
  type InitSecrets,
  type SecretsTarget,
  SecretsTargetError,
  secretsTarget,
} from "./admin-secrets";
import type { CommandContext } from "./index";
import { openServer, SERVER_OPTIONS, serverFailure } from "./server-instance";

const USAGE = `usage: seshi admin init [--config <file>] [--set path=value]… [--owner <id>] [--force] [--rotate-org-key] [--secrets-to <url>] [--json]
       seshi admin init --store <url> [--region <r>] [--owner <id>] [--secrets-to <url>] [--json]
                                                    writes a starter ./seshi.toml (or --config) first
       --secrets-to file:///path or aws-sm://<secret>[?region=r]: write the tokens there instead of printing them
       seshi admin rebuilds [--server <url>] [--json]  whether each format's stale sessions are rebuilt
       seshi admin rebuilds start --all | <format>… [--server <url>] [--json]
                                                    rebuild them, at the formats' current versions
${BUCKET_USAGE}`;

/** A server config with only the bucket in it: what `seshi serve` needs to start. */
export function starterConfig(url: string, region?: string): string {
  return [
    "# seshi server configuration, started by `seshi admin init --store`.",
    "# Every setting is in docs/config.md; seshi.example.toml shows the common ones.",
    "# Check it with: seshi config check --config <this file>",
    "",
    "[store]",
    `url = ${JSON.stringify(url)}`,
    ...(region ? [`region = ${JSON.stringify(region)}`] : []),
    ...(url.startsWith("s3://") && !region ? ['# region = "us-east-1"'] : []),
    ...(url.startsWith("file://")
      ? []
      : [
          "# Bucket credentials come from the environment (AWS_* keys, or the ECS task role,",
          "# EKS Pod Identity, EC2 instance profile, or GCP/Azure workload identity) unless set here:",
          "# [store.credentials]",
          '# access_key_id = { env = "AWS_ACCESS_KEY_ID" }',
          '# secret_access_key = { env = "AWS_SECRET_ACCESS_KEY" }',
        ]),
    "",
  ].join("\n");
}

/** Whether a store URL comes from the environment or a --set flag, with no config file. */
function storeGiven(env: Record<string, string | undefined>, set: string[] | undefined): boolean {
  return Boolean(env.SESHI_STORE__URL) || (set ?? []).some((s) => s.startsWith("store.url="));
}

export function noConfigMessage(skipped: string | undefined): string {
  return [
    "no server config found, so seshi does not know which bucket to use.",
    skipped
      ? `  ./seshi.toml is here but admin init only reads it when named: seshi admin init --config ${skipped}`
      : "  Start one: seshi admin init --store s3://bucket/prefix --region us-east-1 (or file:///path for a folder)",
    "  writes a starter seshi.toml naming the bucket, then creates the first admin token and the org key.",
  ].join("\n");
}

/** What to do after the first admin token and the org key exist. */
export function nextLines(
  config: string | undefined,
  admin: boolean,
  orgKey: boolean,
  first = true,
): string[] {
  if (!admin && !orgKey) return [];
  const serve = config ? `seshi serve --config ${config}` : "seshi serve";
  let n = 0;
  const step = () => `  ${++n}.`;
  return [
    "",
    "Next:",
    // A --force or --rotate-org-key run is usually on a server that is already up.
    ...(first
      ? [`${step()} Start the server: ${serve}  (listens on :7200; put TLS in front for laptops)`]
      : []),
    ...(admin
      ? [
          `${step()} On your own machine: seshi login --server https://<your server> --token -  (paste the admin token)`,
        ]
      : []),
    ...(orgKey
      ? [
          `${step()} On each member's machine: seshi login --server https://<your server> --key -  (paste the org key)`,
          "     then: seshi capture install",
          "  New sessions are visible to the whole org by default (default_visibility in docs/config.md).",
        ]
      : []),
  ];
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function init(ctx: CommandContext, argv: string[], json: boolean): Promise<number> {
  let values: {
    config?: string;
    set?: string[];
    owner?: string;
    force?: boolean;
    "rotate-org-key"?: boolean;
    store?: string;
    region?: string;
    "secrets-to"?: string;
  };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        ...SERVER_OPTIONS,
        owner: { type: "string" },
        force: { type: "boolean" },
        "rotate-org-key": { type: "boolean" },
        store: { type: "string" },
        region: { type: "string" },
        "secrets-to": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, message(err), USAGE);
  }
  // Checked before any token is made: a token made and then not written anywhere is lost.
  let target: SecretsTarget | undefined;
  if (values["secrets-to"] !== undefined) {
    try {
      target = secretsTarget(values["secrets-to"], ctx.env);
      await target.check();
    } catch (err) {
      // Credentials that cannot be had (AWS_PROFILE, no role) are a --secrets-to problem here.
      const text = message(err);
      return fail(
        ctx,
        json,
        EXIT.config,
        "config",
        err instanceof SecretsTargetError ? text : `--secrets-to ${values["secrets-to"]}: ${text}`,
      );
    }
  }
  const cwd = process.cwd();
  const found = findServerConfig({ flag: values.config, env: ctx.env, cwd, exists: existsSync });
  let written: string | undefined;
  if (values.store !== undefined) {
    // The environment or --set would override the url written here, so the bucket set up
    // would not be the one the file names.
    if (storeGiven(ctx.env, values.set)) {
      return helpOrUsageError(
        ctx,
        json,
        "--store names the bucket; leave out SESHI_STORE__URL and --set store.url= with it",
        USAGE,
      );
    }
    // Only --config or this folder: never a system config found elsewhere.
    const target = values.config ? resolve(cwd, values.config) : join(cwd, SERVER_CONFIG_NAME);
    if (existsSync(target)) {
      return fail(
        ctx,
        json,
        EXIT.usage,
        "usage",
        `${target} already exists: set [store] url there, or run seshi admin init --config ${target}`,
      );
    }
    try {
      writeFileSync(target, starterConfig(values.store, values.region), { flag: "wx" });
    } catch (err) {
      return fail(ctx, json, EXIT.config, "config", `could not write ${target}: ${message(err)}`);
    }
    written = target;
    values.config = target;
  } else if (values.region !== undefined) {
    return helpOrUsageError(ctx, json, "--region goes with --store", USAGE);
  } else if (found.path === undefined && !storeGiven(ctx.env, values.set)) {
    return fail(ctx, json, EXIT.config, "config", noConfigMessage(found.skipped));
  }
  let result: Awaited<ReturnType<Instance["auth"]["initAdmin"]>>;
  let opened = false;
  try {
    const { instance } = await openServer(ctx, values, { roles: [], probe: [] });
    opened = true;
    try {
      result = await instance.auth.initAdmin({
        owner: values.owner ?? "admin",
        force: values.force === true,
        rotateOrgKey: values["rotate-org-key"] === true,
      });
    } finally {
      await instance.close();
    }
  } catch (err) {
    // A starter config whose bucket could not be opened is not left behind to refuse the next
    // try. Once the bucket opened, the file is right (an admin that already exists, say).
    if (written && !opened) rmSync(written, { force: true });
    throw err;
  }
  const { admin, org_key, revoked } = result;
  if (target) {
    const secrets: InitSecrets = {
      ...(admin
        ? { admin_token: admin.token, admin_id: admin.record.id, admin_owner: admin.record.owner }
        : {}),
      ...(org_key ? { org_key: org_key.token, org_key_id: org_key.record.id } : {}),
    };
    if (admin || org_key) {
      try {
        await target.write(secrets);
      } catch (err) {
        // The tokens exist but are written nowhere: say how to make new ones, never print them.
        const again = [
          ...(admin ? ["--force"] : []),
          ...(org_key ? ["--rotate-org-key"] : []),
        ].join(" ");
        return fail(
          ctx,
          json,
          EXIT.config,
          "config",
          `the tokens were made but could not be written to ${target.url}: ${message(err)}\n  Fix that, then make new ones: seshi admin init ${again} --secrets-to ${target.url}`,
        );
      }
    }
  }
  const shown = target === undefined;
  const document = {
    ...(admin
      ? {
          admin: {
            id: admin.record.id,
            owner: admin.record.owner,
            ...(shown ? { token: admin.token } : {}),
          },
        }
      : {}),
    ...(org_key
      ? { org_key: { id: org_key.record.id, ...(shown ? { token: org_key.token } : {}) } }
      : {}),
    revoked: revoked.map((old) => old.id),
    ...(written ? { config_written: written } : {}),
    ...(target && (admin || org_key) ? { secrets_written: target.url } : {}),
  };
  emit(ctx, json, document, () => [
    ...revoked.map((old) => `revoked the old org key ${old.id}`),
    ...(admin
      ? shown
        ? [
            `admin token for ${admin.record.owner} (id ${admin.record.id}); shown once, keep it safe:`,
            `  ${admin.token}`,
          ]
        : [
            `admin token for ${admin.record.owner} (id ${admin.record.id}): written to ${target?.url} (admin_token)`,
          ]
      : []),
    ...(org_key
      ? shown
        ? [
            `org key (id ${org_key.record.id}); give it to every member (seshi login --key); shown once:`,
            `  ${org_key.token}`,
          ]
        : [`org key (id ${org_key.record.id}): written to ${target?.url} (org_key)`]
      : []),
    ...(written
      ? [`wrote a starter server config: ${written} (every setting: docs/config.md)`]
      : []),
    ...nextLines(
      values.config ?? found.path,
      Boolean(admin),
      Boolean(org_key),
      values.force !== true && values["rotate-org-key"] !== true,
    ),
  ]);
  return EXIT.ok;
}

/** Each format's normalizer version and whether its stale sessions are rebuilt. */
function rebuildLines(status: RebuildsStatus, style: Style): string[] {
  const width = Math.max(6, ...status.formats.map((f) => f.format.length));
  const versions = Math.max(7, ...status.formats.map((f) => f.current.length));
  const lines = [style.muted(`${"FORMAT".padEnd(width)}  ${"VERSION".padEnd(versions)}  REBUILD`)];
  for (const f of status.formats) {
    const { started } = f;
    const since =
      started?.version === f.current
        ? `, started ${started.at.slice(0, 16).replace("T", " ")} by ${printable(started.by)}`
        : "";
    const word = f.open ? style.status("open", "success") : style.muted("closed");
    lines.push(
      `${printable(f.format).padEnd(width)}  ${printable(f.current).padEnd(versions)}  ${word}${since}`,
    );
  }
  return lines;
}

function modeLine(status: RebuildsStatus, server: string): string {
  return status.mode === "manual"
    ? `Rebuilds on ${server} are manual: uploaders resend the stale sessions of the open formats only.`
    : `Rebuilds on ${server} are automatic: uploaders resend every stale session. Set capture.rebuilds = "manual" to start them yourself.`;
}

/** `seshi admin rebuilds [start]`: the server's rebuilds of sessions an older normalizer stored
 * (X4.9), through its admin API. */
async function rebuilds(ctx: CommandContext, json: boolean, argv: string[]): Promise<number> {
  let values: { server?: string; all?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { server: { type: "string" }, all: { type: "boolean" } },
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, message(err), USAGE);
  }
  const [sub, ...names] = positionals;
  if (sub !== undefined && sub !== "start") {
    return helpOrUsageError(ctx, json, `unknown rebuilds command '${sub}'`, USAGE);
  }
  if (sub === undefined && values.all) {
    return helpOrUsageError(ctx, json, "--all goes with rebuilds start", USAGE);
  }
  if (sub === "start" && values.all === true && names.length > 0) {
    return helpOrUsageError(ctx, json, "rebuilds start takes --all or formats, not both", USAGE);
  }
  if (sub === "start" && values.all !== true && names.length === 0) {
    return helpOrUsageError(ctx, json, "rebuilds start needs --all or the formats", USAGE);
  }
  let backend: Backend | undefined;
  try {
    const account = await openAccount(ctx);
    if (values.server === undefined && isServerless(account.cli)) {
      throw new Refused(
        EXIT.config,
        "serverless_mode",
        "rebuilds are a server's to start: in serverless mode each laptop rebuilds its own sessions",
      );
    }
    const style = await styleFor(ctx, { json, theme: account.cli.theme });
    // An explicit --server, even an empty one, is checked as a URL: never the signed-in server.
    const server = values.server !== undefined ? { server: values.server } : {};
    backend = await openBackend(ctx, account, server);
    const { db } = backend as ServerBackend;
    if (sub === undefined) {
      const status = await db.rebuilds();
      emit(ctx, json, status, () => [modeLine(status, db.server), ...rebuildLines(status, style)]);
      return EXIT.ok;
    }
    const status = await db.startRebuilds(values.all ? undefined : names);
    const which = values.all
      ? `all ${status.formats.length} formats, at their current versions`
      : status.formats
          .filter((f) => names.includes(f.format))
          .map((f) => `${printable(f.format)} (${printable(f.current)})`)
          .join(", ");
    emit(ctx, json, status, () => [
      `${style.status("Started", "success")} rebuilds of ${which}.`,
      status.mode === "manual"
        ? "Uploaders resend their stale sessions after their next hourly check, spread over a day."
        : `Rebuilds on ${db.server} are automatic, so this changes nothing until capture.rebuilds = "manual".`,
    ]);
    return EXIT.ok;
  } catch (err) {
    return failWith(ctx, json, err);
  } finally {
    await backend?.close();
  }
}

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest: argv } = takeJson(ctx.argv);
  const [sub, ...rest] = argv;
  if (sub === "rebuilds") return rebuilds(ctx, json, rest);
  if (sub === "mode" || sub === "layout" || sub === "config") {
    try {
      return (await bucketAdmin(ctx, json, sub, rest, USAGE)) as number;
    } catch (err) {
      const code = serverFailure(ctx, json, err);
      if (code !== undefined) return code;
      return failWith(ctx, json, err);
    }
  }
  if (sub !== "init") {
    return helpOrUsageError(
      ctx,
      json,
      sub === undefined ? "admin needs a subcommand" : `unknown admin command '${sub}'`,
      USAGE,
    );
  }
  try {
    return await init(ctx, rest, json);
  } catch (err) {
    if (err instanceof AdminInitError)
      return fail(ctx, json, EXIT.conflict, "conflict", err.message);
    const code = serverFailure(ctx, json, err);
    if (code === undefined) throw err;
    return code;
  }
}
