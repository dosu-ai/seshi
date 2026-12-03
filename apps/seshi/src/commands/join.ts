import { hostname } from "node:os";
import { parseArgs } from "node:util";
import {
  type AuthConfig,
  authConfig,
  type RedeemResult,
  redeemInvite,
  ServerError,
} from "@seshi/client";
import { openAccount } from "../account/account";
import { writeCliKeyIfValid } from "../account/cli-file";
import { parseInviteLink, plainHttpRemote } from "../account/invite-link";
import type { LoginProfile } from "../account/logins";
import { EXIT } from "../cli/exit";
import { failWith, Refused } from "../cli/failures";
import { helpOrUsageError, takeJson } from "../cli/output";
import { printable, styleFor } from "../cli/style";
import { isServerless } from "../serverless/settings";
import { type BackfillResult, backfillSinceProblem, offerBackfill } from "./backfill";
import type { CommandContext } from "./index";
import { idpCredential, idpLogin, summary } from "./login";

const USAGE = `usage: seshi join <invite link> [--browser|--device] [--no-capture]
                  [--backfill <30d>|--no-backfill] [--json]

Join your team's seshi server with the invite link an admin sent (seshi invite): sign in,
then hook up the coding agents on this machine (seshi capture install). Past sessions are not
uploaded unless you say so: with --backfill, or yes when asked.`;

const OPTIONS = {
  browser: { type: "boolean" },
  device: { type: "boolean" },
  "no-capture": { type: "boolean" },
  backfill: { type: "string" },
  "no-backfill": { type: "boolean" },
} as const;

interface Values {
  browser?: boolean;
  device?: boolean;
  "no-capture"?: boolean;
  backfill?: string;
  "no-backfill"?: boolean;
}

function refusedInvite(server: string, err: unknown): never {
  if (err instanceof ServerError && (err.status === 401 || err.status === 403)) {
    throw new Refused(EXIT.auth, "unauthorized", `${server} refused the invite: ${err.message}`);
  }
  if (err instanceof ServerError && err.status === 404) {
    throw new Refused(
      EXIT.config,
      "not_seshi",
      `${server} takes no invites: is it a seshi server, and new enough to?`,
    );
  }
  throw err;
}

/** Hook up the agents on this machine, as `seshi capture install` does. Its lines go to
 * standard error with --json, so standard output stays one document. */
async function captureInstall(ctx: CommandContext, json: boolean): Promise<number> {
  const capture = await import("./capture");
  const code = await capture.run({
    ...ctx,
    argv: ["install"],
    ...(json ? { stdout: (line: string) => ctx.stderr(line) } : {}),
  });
  return code ?? EXIT.ok;
}

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  let values: Values;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: rest,
      options: OPTIONS,
      strict: true,
      allowPositionals: true,
    }));
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  if (positionals.length !== 1) {
    return helpOrUsageError(ctx, json, "join takes one invite link", USAGE);
  }
  const parsed = parseInviteLink(positionals[0] as string);
  if (!parsed) {
    return helpOrUsageError(
      ctx,
      json,
      "that is not an invite link: it looks like https://<server>/join#seshi_…",
      USAGE,
    );
  }
  if (values.browser && values.device) {
    return helpOrUsageError(ctx, json, "give --browser or --device, not both", USAGE);
  }
  if (values.backfill !== undefined && values["no-backfill"]) {
    return helpOrUsageError(ctx, json, "give --backfill or --no-backfill, not both", USAGE);
  }
  const sinceProblem =
    values.backfill === undefined ? undefined : backfillSinceProblem(values.backfill);
  if (sinceProblem) return helpOrUsageError(ctx, json, sinceProblem, USAGE);
  const { server, invite } = parsed;
  try {
    if (plainHttpRemote(server)) {
      throw new Refused(
        EXIT.config,
        "insecure_server",
        `${server} is plain http: an invite and the token it gives must not cross the network in clear. Ask for an https:// link`,
      );
    }
    const account = openAccount(ctx);
    const style = await styleFor(ctx, { json, theme: account.cli.theme });
    if (isServerless(account.cli)) {
      throw new Refused(
        EXIT.config,
        "serverless_mode",
        `the CLI config (${account.cliFile}) uses serverless mode: remove it to join a server`,
      );
    }
    let config: AuthConfig;
    try {
      config = await authConfig({ server });
    } catch (err) {
      refusedInvite(server, err);
    }
    const machineName = hostname().slice(0, 128);
    const machine = {
      id: account.logins.machineId(),
      ...(machineName ? { name: machineName } : {}),
    };
    let login: { profile: Omit<LoginProfile, "stored_in">; secrets: Record<string, string> };
    if (config.oidc) {
      const credential = await idpCredential(ctx, config, values, style);
      const redeemed = await redeemInvite(
        { server },
        {
          invite,
          machine,
          id_token: credential.tokens.id_token,
          ...(credential.nonce ? { nonce: credential.nonce } : {}),
        },
      ).catch((err: unknown) => refusedInvite(server, err));
      login = idpLogin(server, config, credential, sessionOf(redeemed));
    } else {
      const redeemed = await redeemInvite({ server }, { invite, machine }).catch((err: unknown) =>
        refusedInvite(server, err),
      );
      const now = new Date().toISOString();
      login = {
        profile: {
          server,
          mode: "token",
          owner: redeemed.owner,
          role: redeemed.role,
          scopes: redeemed.scopes,
          credential_id: redeemed.device_token.id,
          ...(redeemed.device_token.expires_at
            ? { token_expires_at: redeemed.device_token.expires_at }
            : {}),
          signed_in_at: now,
        },
        secrets: { token: redeemed.device_token.token },
      };
    }
    const before = account.logins.get(server);
    if (before && !json && before.owner !== undefined && before.owner !== login.profile.owner) {
      ctx.stderr(
        `seshi: warning: this replaces the login to ${server} as ${printable(before.owner)} (${before.role ?? before.mode}) on this machine`,
      );
    }
    const saved = await account.logins.save(login.profile, login.secrets);
    writeCliKeyIfValid(account.cliFile, "server", server, ctx.env);
    if (!json) for (const line of summary(saved, style)) ctx.stdout(line);

    const capture = values["no-capture"] ? undefined : await captureInstall(ctx, json);
    const captured = capture === undefined || capture === EXIT.ok;
    if (!json) {
      ctx.stdout("");
      ctx.stdout(
        capture === undefined
          ? "Agents not hooked up (--no-capture): seshi capture install"
          : captured
            ? `${style.status("Ready", "success")}: new sessions from your coding agents are captured from now on.`
            : `${style.status("Capture not installed", "error")}: fix what it said, then run seshi capture install`,
      );
    }
    // Past sessions only with a yes (or --backfill), and only once capture works.
    const backfill: BackfillResult | undefined = captured
      ? await offerBackfill(ctx, {
          json,
          ...(values.backfill !== undefined ? { since: values.backfill } : {}),
          ...(values["no-backfill"] ? { skip: true } : {}),
        })
      : undefined;
    if (json) {
      ctx.stdout(
        JSON.stringify(
          {
            server: saved.server,
            owner: saved.owner,
            role: saved.role,
            mode: saved.mode,
            stored_in: saved.stored_in,
            capture: capture === undefined ? "skipped" : captured ? "installed" : "failed",
            backfill: backfill ?? null,
          },
          null,
          2,
        ),
      );
    }
    if (!captured) return capture;
    return backfill?.code ?? EXIT.ok;
  } catch (err) {
    return failWith(ctx, json, err);
  }
}

function sessionOf(redeemed: RedeemResult) {
  if (redeemed.session_token === undefined || redeemed.expires_at === undefined) {
    throw new Refused(
      EXIT.auth,
      "unauthorized",
      "the server signs in through an IdP but answered no session token",
    );
  }
  return { ...redeemed, session_token: redeemed.session_token, expires_at: redeemed.expires_at };
}
