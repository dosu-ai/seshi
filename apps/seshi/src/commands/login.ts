import { hostname } from "node:os";
import { parseArgs } from "node:util";
import {
  type AuthConfig,
  authConfig,
  type ExchangeResult,
  exchangeIdToken,
  HttpSeshi,
  ServerError,
} from "@seshi/client";
import type { Identity } from "@seshi/model";
import {
  type Account,
  credentialLocation,
  fallbackWarning,
  openAccount,
  serverOf,
  withoutLoopbackEnvTarget,
} from "../account/account";
import { writeCliKeyIfValid } from "../account/cli-file";
import { matchesLoopbackEnvTarget } from "../account/credential";
import { githubDeviceFlow } from "../account/github";
import type { LoginProfile } from "../account/logins";
import {
  browserFlow,
  type DeviceCode,
  deviceFlow,
  discover,
  type IdpTokens,
  signInScopes,
} from "../account/oidc";
import { resolveUser, sendableUser } from "../account/user";
import { EXIT } from "../cli/exit";
import { failWith, Refused } from "../cli/failures";
import { CREDENTIAL_USAGE, emit, helpOrUsageError, takeJson } from "../cli/output";
import { printable, type Style, styleFor } from "../cli/style";
import { isServerless } from "../serverless/settings";
import { USER_AGENT } from "../user-agent";
import { pathsOf, startUploader } from "./capture-host";
import type { CommandContext } from "./index";

const USAGE = `usage: seshi login [--server <url>] [--key <org key>|-] [--token <token>|-] [--user <name>]
                   [--browser|--device] [--visibility org|owner] [--json]
       seshi login --server <url> --proxy-auth [--json]

${CREDENTIAL_USAGE}`;

const OPTIONS = {
  server: { type: "string" },
  key: { type: "string" },
  token: { type: "string" },
  user: { type: "string" },
  browser: { type: "boolean" },
  device: { type: "boolean" },
  visibility: { type: "string" },
  "proxy-auth": { type: "boolean" },
} as const;

interface Values {
  server?: string;
  key?: string;
  token?: string;
  user?: string;
  browser?: boolean;
  device?: boolean;
  visibility?: string;
  "proxy-auth"?: boolean;
}

async function secretArg(ctx: CommandContext, value: string, what: string): Promise<string> {
  if (value !== "-") return value.trim();
  if (!ctx.stdin)
    throw new Refused(EXIT.usage, "usage", `no standard input to read the ${what} from`);
  const read = (await ctx.stdin()).trim();
  if (!read) throw new Refused(EXIT.usage, "usage", `standard input held no ${what}`);
  return read;
}

async function identify(server: string, token: string, user?: string): Promise<Identity> {
  try {
    // An empty token sends none: with --proxy-auth the network's proxy adds it.
    return await new HttpSeshi({
      server,
      token,
      userAgent: USER_AGENT,
      ...(user ? { user } : {}),
    }).me();
  } catch (err) {
    if (err instanceof ServerError && err.status === 401) {
      throw new Refused(
        EXIT.auth,
        "unauthorized",
        token === ""
          ? `${server} got no credential it accepts: does the network's proxy add a token for its host? (a Claude Code cloud environment's network secret)`
          : `${server} does not accept that credential`,
      );
    }
    throw err;
  }
}

/** What signing in through the server's IdP, or GitHub, proves: the fields to send to
 * `POST /v1/auth/exchange` (or anything that takes the same sign-in), the secret that renews the
 * sign-in, and where to renew it. Runs the device or browser flow with the person. */
export interface SignInProof {
  exchange: { id_token: string; nonce?: string } | { github_token: string };
  /** An IdP refresh token, or the GitHub token itself. */
  refresh?: string;
  renewal: Pick<LoginProfile, "oidc" | "github">;
}

export async function signInProof(
  ctx: CommandContext,
  config: AuthConfig,
  values: Pick<Values, "browser" | "device">,
  style: Style,
): Promise<SignInProof> {
  const fetchImpl = (input: string, init?: RequestInit) => globalThis.fetch(input, init);
  const promptCode = (code: DeviceCode) => {
    ctx.stderr(
      `To sign in, open ${style.link(printable(code.verification_uri))} and enter the code ${style.bold(printable(code.user_code))}`,
    );
    if (code.verification_uri_complete) {
      ctx.stderr(`  or open ${style.link(printable(code.verification_uri_complete))}`);
    }
    ctx.stderr(style.progress("Waiting for you to sign in…"));
  };
  if (config.github) {
    if (values.browser) {
      throw new Refused(
        EXIT.usage,
        "usage",
        "GitHub sign-in uses the device flow (a code to enter in any browser): leave out --browser",
      );
    }
    const github = config.github;
    const tokens = await githubDeviceFlow({
      url: github.url,
      clientId: github.client_id,
      scopes: github.scopes,
      fetch: fetchImpl,
      prompt: promptCode,
    });
    return {
      exchange: { github_token: tokens.access_token },
      refresh: tokens.access_token,
      renewal: { github: { url: github.url, client_id: github.client_id } },
    };
  }
  const oidc = config.oidc as NonNullable<AuthConfig["oidc"]>;
  const secret = oidc.client_secret ? { clientSecret: oidc.client_secret } : {};
  const discovery = await discover(oidc.issuer, fetchImpl);
  const scopes = signInScopes(oidc.scopes, discovery);
  const useBrowser =
    values.browser === true ||
    (values.device !== true && discovery.device_authorization_endpoint === undefined);
  let tokens: IdpTokens;
  let nonce: string | undefined;
  let flow: "device" | "browser";
  if (useBrowser) {
    flow = "browser";
    const terminal = ctx.terminal ? await ctx.terminal() : undefined;
    const signedIn = await browserFlow({
      discovery,
      clientId: oidc.client_id,
      ...secret,
      scopes,
      fetch: fetchImpl,
      open: async (url) => (terminal ? terminal.openUrl(url) : false),
      prompt: (url) => {
        ctx.stderr(`Opening your browser to sign in. If it does not open, visit:`);
        ctx.stderr(`  ${style.link(printable(url))}`);
      },
    });
    tokens = signedIn;
    nonce = signedIn.nonce;
  } else {
    flow = "device";
    tokens = await deviceFlow({
      discovery,
      clientId: oidc.client_id,
      ...secret,
      scopes,
      fetch: fetchImpl,
      prompt: promptCode,
    });
  }
  return {
    exchange: { id_token: tokens.id_token, ...(nonce ? { nonce } : {}) },
    ...(tokens.refresh_token ? { refresh: tokens.refresh_token } : {}),
    renewal: {
      oidc: {
        issuer: oidc.issuer,
        client_id: oidc.client_id,
        ...(oidc.client_secret ? { client_secret: oidc.client_secret } : {}),
        token_endpoint: discovery.token_endpoint,
        flow,
      },
    },
  };
}

async function idpSignIn(
  ctx: CommandContext,
  account: Account,
  server: string,
  config: AuthConfig,
  values: Values,
  style: Style,
): Promise<{ profile: Omit<LoginProfile, "stored_in">; secrets: Record<string, string> }> {
  const fetchImpl = (input: string, init?: RequestInit) => globalThis.fetch(input, init);
  const proof = await signInProof(ctx, config, values, style);
  const machineName = hostname().slice(0, 128);
  const exchanged = await exchangeIdToken(
    { server, fetch: fetchImpl },
    {
      ...proof.exchange,
      machine: {
        id: await account.logins.machineId(),
        ...(machineName ? { name: machineName } : {}),
      },
      ...(values.visibility ? { visibility: values.visibility as "org" | "owner" } : {}),
    },
  ).catch((err: unknown) => {
    if (err instanceof ServerError && err.status === 401) {
      throw new Refused(EXIT.auth, "unauthorized", `${server} refused the sign-in: ${err.message}`);
    }
    throw err;
  });
  return signInLogin(server, config, proof, exchanged);
}

/** The login a sign-in leaves (an exchange, or an invite's redemption): the profile to file
 * and the secrets to keep. */
export function signInLogin(
  server: string,
  config: AuthConfig,
  proof: SignInProof,
  exchanged: Pick<ExchangeResult, "owner" | "role" | "scopes" | "session_token" | "expires_at"> & {
    device_token?: { token: string; id: string; expires_at: string | null };
  },
): { profile: Omit<LoginProfile, "stored_in">; secrets: Record<string, string> } {
  const device = exchanged.device_token;
  const now = new Date().toISOString();
  return {
    profile: {
      server,
      mode: "oidc",
      owner: exchanged.owner,
      role: exchanged.role,
      scopes: exchanged.scopes,
      ...proof.renewal,
      session: { issued_at: now, expires_at: exchanged.expires_at },
      delete_fresh_seconds: config.delete_fresh_seconds,
      ...(device?.expires_at ? { device: { id: device.id, expires_at: device.expires_at } } : {}),
      signed_in_at: now,
    },
    secrets: {
      session: exchanged.session_token,
      ...(proof.refresh ? { refresh: proof.refresh } : {}),
      ...(device ? { device: device.token } : {}),
    },
  };
}

export function summary(profile: LoginProfile, style: Style): string[] {
  const how =
    profile.mode === "oidc"
      ? profile.github
        ? "with GitHub"
        : "through the IdP"
      : profile.mode === "org_key"
        ? `with the org key, as ${profile.user}`
        : profile.mode === "proxy"
          ? "with the token the network's proxy adds"
          : "with a token";
  const lines = [
    `${style.status("Signed in", "success")} to ${style.link(profile.server)} as ${style.bold(profile.owner ?? "?")} (${profile.role ?? "?"}, ${how}).`,
  ];
  if (profile.mode !== "proxy" && profile.stored_in === "file") {
    lines.push(`Credentials saved in ${credentialLocation(profile.stored_in)}.`);
  }
  if (profile.device) {
    lines.push(
      `Uploads use a device token that expires ${profile.device.expires_at.slice(0, 10)}.`,
    );
  }
  return lines;
}

/** Send what waited for this sign-in now, not at the next hook: the status line stops asking for
 * it, and the uploader starts if none runs. Not for a sign-in to the sandbox `seshi local env`
 * points this shell at: what waits is for the person's own server, and the uploader must not
 * take the sandbox from this environment either. */
async function releaseUploads(ctx: CommandContext, server: string): Promise<void> {
  if (matchesLoopbackEnvTarget(ctx.env, server)) return;
  const { appendSpool, readState, updateState } = await import("@seshi/capture");
  const { paths } = pathsOf(ctx);
  try {
    if (!readState(paths).problems?.sign_in) return;
    await updateState(paths, (state) => {
      delete state.problems?.sign_in;
    });
    appendSpool(paths, { v: 1, kind: "wake", at: new Date().toISOString() });
    await startUploader({ ...ctx, env: withoutLoopbackEnvTarget(ctx.env) }, paths);
  } catch {
    // The sign-in stands: the next hook sends what waits, and says what is wrong here.
  }
}

export async function run(ctx: CommandContext): Promise<number> {
  const { json, rest } = takeJson(ctx.argv);
  let values: Values;
  try {
    const parsed = parseArgs({
      args: rest,
      options: OPTIONS,
      strict: true,
      allowPositionals: false,
    });
    values = parsed.values;
  } catch (err) {
    return helpOrUsageError(ctx, json, (err as Error).message, USAGE);
  }
  const given = [values.key, values.token, values["proxy-auth"] ? true : undefined].filter(
    (v) => v !== undefined,
  ).length;
  if (given > 1) {
    return helpOrUsageError(ctx, json, "give one of --key, --token or --proxy-auth", USAGE);
  }
  if (
    values["proxy-auth"] &&
    (values.browser ||
      values.device ||
      values.user !== undefined ||
      values.visibility !== undefined)
  ) {
    return helpOrUsageError(
      ctx,
      json,
      "--proxy-auth signs in with the proxy's token: no --browser, --device, --user or --visibility",
      USAGE,
    );
  }
  if (values.browser && values.device) {
    return helpOrUsageError(ctx, json, "give --browser or --device, not both", USAGE);
  }
  if (
    values.visibility !== undefined &&
    values.visibility !== "org" &&
    values.visibility !== "owner"
  ) {
    return helpOrUsageError(ctx, json, "--visibility must be org or owner", USAGE);
  }
  if (values.user !== undefined && !sendableUser(values.user)) {
    return helpOrUsageError(ctx, json, "--user must be printable ASCII", USAGE);
  }
  try {
    const account = await openAccount(ctx);
    const style = await styleFor(ctx, { json, theme: account.cli.theme });
    if (isServerless(account.cli)) {
      throw new Refused(
        EXIT.config,
        "serverless_mode",
        `the CLI config (${account.cliFile}) uses serverless mode ([${account.cli.serverless ? "serverless" : "local"}]): sessions go straight to the bucket and need no sign-in. Remove it to use a server.`,
      );
    }
    const server = serverOf(account, values.server);
    if (server === undefined) {
      return helpOrUsageError(ctx, json, "which server? seshi login --server <url>", USAGE);
    }
    let config: AuthConfig;
    try {
      config = await authConfig({ server });
    } catch (err) {
      if (err instanceof ServerError && err.status === 404) {
        throw new Refused(
          EXIT.config,
          "not_seshi",
          `${server} has no /v1/auth/config: is it a seshi server?`,
        );
      }
      throw err;
    }

    const viaIdp =
      values.token === undefined &&
      values.key === undefined &&
      !values["proxy-auth"] &&
      !!(config.oidc || config.github);
    if (values.visibility !== undefined && !viaIdp) {
      throw new Refused(
        EXIT.usage,
        "usage",
        "--visibility sets the default of the device token an IdP sign-in gets; with the org key, set visibility per repository (.seshi/config.toml) or ask an admin for a token that has it",
      );
    }
    let profile: Omit<LoginProfile, "stored_in">;
    let secrets: Record<string, string>;
    const now = new Date().toISOString();
    if (values["proxy-auth"]) {
      // Nothing to keep: the egress proxy adds the token to every request to the server, and
      // the server says whose it is.
      const me = await identify(server, "");
      profile = {
        server,
        mode: "proxy",
        owner: me.owner,
        ...(me.role ? { role: me.role } : {}),
        ...(me.scopes ? { scopes: me.scopes } : {}),
        ...(me.credential_id ? { credential_id: me.credential_id } : {}),
        ...(me.expires_at ? { token_expires_at: me.expires_at } : {}),
        signed_in_at: now,
      };
      secrets = {};
    } else if (values.token !== undefined) {
      const token = await secretArg(ctx, values.token, "token");
      const me = await identify(server, token);
      profile = {
        server,
        mode: "token",
        owner: me.owner,
        ...(me.role ? { role: me.role } : {}),
        ...(me.scopes ? { scopes: me.scopes } : {}),
        ...(me.credential_id ? { credential_id: me.credential_id } : {}),
        ...(me.expires_at ? { token_expires_at: me.expires_at } : {}),
        signed_in_at: now,
      };
      secrets = { token };
    } else if (values.key !== undefined || (!config.oidc && !config.github && config.org_key)) {
      if (!config.org_key) {
        throw new Refused(
          EXIT.auth,
          "no_org_key",
          `${server} does not take the org key; sign in through its ${config.github ? "GitHub" : "IdP"}: seshi login`,
        );
      }
      let key: string;
      if (values.key !== undefined) key = await secretArg(ctx, values.key, "org key");
      else if (ctx.terminal && ctx.tty?.stdin) {
        key = (await (await ctx.terminal()).ask("Org key: ", { hidden: true })).trim();
        if (!key) throw new Refused(EXIT.usage, "usage", "no org key given");
      } else {
        return helpOrUsageError(
          ctx,
          json,
          `${server} signs in with the org key: seshi login --key - (reads it from standard input)`,
          USAGE,
        );
      }
      const { user, from } =
        values.user !== undefined
          ? { user: values.user, from: "flag" }
          : await resolveUser({
              env: ctx.env,
              ...(account.user ? { configured: account.user } : {}),
            });
      const me = await identify(server, key, user);
      profile = {
        server,
        mode: "org_key",
        owner: me.owner,
        ...(me.role ? { role: me.role } : {}),
        ...(me.scopes ? { scopes: me.scopes } : {}),
        user,
        ...(me.credential_id ? { credential_id: me.credential_id } : {}),
        signed_in_at: now,
      };
      secrets = { org_key: key };
      if (from === "os" && !json) {
        ctx.stderr(
          `seshi: warning: stating the OS user name '${user}'; set it with --user or SESHI_USER`,
        );
      }
    } else if (config.oidc || config.github) {
      ({ profile, secrets } = await idpSignIn(ctx, account, server, config, values, style));
    } else {
      throw new Refused(
        EXIT.config,
        "no_way_in",
        `${server} takes neither an IdP sign-in nor the org key; ask its admin for a token: seshi login --token -`,
      );
    }

    const saved = await account.logins.save(profile, secrets);
    if (serverOf(account) !== server)
      writeCliKeyIfValid(account.cliFile, "server", server, ctx.env);
    if (values.user !== undefined && values.user !== account.cli.user) {
      writeCliKeyIfValid(account.cliFile, "user", values.user, ctx.env);
    }
    await releaseUploads(ctx, server);
    const warning = fallbackWarning(account);
    if (warning) ctx.stderr(`seshi: warning: ${warning}`);
    emit(
      ctx,
      json,
      {
        server: saved.server,
        mode: saved.mode,
        owner: saved.owner,
        role: saved.role,
        scopes: saved.scopes,
        ...(saved.user ? { user: saved.user } : {}),
        ...(saved.session ? { session_expires_at: saved.session.expires_at } : {}),
        ...(saved.device ? { device_token: saved.device } : {}),
        refresh: secrets.refresh !== undefined,
        stored_in: saved.stored_in,
      },
      () => {
        const lines = summary(saved, style);
        if (saved.mode === "oidc" && !saved.github && secrets.refresh === undefined) {
          lines.push(
            "The IdP gave no refresh token: sign in again when the session ends (1 hour).",
          );
        }
        return lines;
      },
    );
    return EXIT.ok;
  } catch (err) {
    return failWith(ctx, json, err);
  }
}
