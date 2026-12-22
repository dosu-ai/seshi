import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  type CliConfig,
  cliConfigPath,
  type Loaded,
  loadCliConfig,
  type ManagedInfo,
  managedOrgKeyPath,
  untrustedFile,
} from "@seshi/config";
import type { CommandContext } from "../commands/index";
import {
  type Credential,
  credentialFor,
  isLoopbackServer,
  type ManagedOrgKey,
  matchesLoopbackEnvTarget,
  type Purpose,
} from "./credential";
import { Logins, normalizeServer, SECRETS_FILE } from "./logins";
import { KeychainWithFallback, MigratingFileSecrets } from "./migrate";
import { FallbackSecrets, FileSecrets, type SecretBackend } from "./secrets";
import type { ConfiguredUser } from "./user";

export interface Account {
  cli: CliConfig;
  user?: ConfiguredUser;
  /** The CLI config file (it may not exist yet). */
  cliFile: string;
  /** The folder the CLI config, logins and the credentials file are in. */
  dir: string;
  home: string;
  env: Record<string, string | undefined>;
  logins: Logins;
  secrets: SecretBackend;
  /** The managed config (fleet rollout) the CLI config was loaded with. */
  managed?: ManagedInfo;
}

export function homeOf(env: Record<string, string | undefined>): string {
  return env.HOME || env.USERPROFILE || homedir();
}

export function defaultSecrets(dir: string): FileSecrets {
  return new FileSecrets(join(dir, SECRETS_FILE));
}

export function hasLoopbackEnvTarget(env: Record<string, string | undefined>): boolean {
  const server = env.SESHI_SERVER?.trim();
  const token = env.SESHI_TOKEN?.trim();
  return Boolean(server && token && isLoopbackServer(server));
}

/** `env` without the local sandbox `seshi local env` points a shell at. */
export function withoutLoopbackEnvTarget(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  if (!hasLoopbackEnvTarget(env)) return env;
  const cleanEnv = { ...env };
  delete cleanEnv.SESHI_SERVER;
  delete cleanEnv.SESHI_TOKEN;
  return cleanEnv;
}

function explicitServerFlag(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const w = argv[i] ?? "";
    if (w === "--") break;
    if (w === "--server") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) return next;
      continue;
    }
    if (w.startsWith("--server=")) return w.slice("--server=".length);
  }
  return undefined;
}

/** Open the account before a command or uploader uses its credentials. */
export async function openAccount(ctx: CommandContext): Promise<Account> {
  const account = inspectAccount(ctx);
  if (!ctx.secrets && account.secrets instanceof MigratingFileSecrets) {
    await account.secrets.migrateLogins(account.logins);
  }
  return account;
}

/** Read configuration for previews and target selection without touching the keychain. */
export function inspectAccount(ctx: CommandContext): Account {
  const env = ctx.env;
  const home = homeOf(env);
  const cliFile = cliConfigPath({ env, home, platform: process.platform });
  const dir = dirname(cliFile);
  const explicitServer = explicitServerFlag(ctx.argv);
  const loopbackActive = hasLoopbackEnvTarget(env);
  const targetsOtherServer =
    loopbackActive &&
    explicitServer !== undefined &&
    !matchesLoopbackEnvTarget(env, explicitServer);
  const loaded =
    loopbackActive && !targetsOtherServer
      ? loadCliConfig({ env, managed: false })
      : targetsOtherServer
        ? loadCliConfig({ env: { ...env, SESHI_SERVER: undefined }, home })
        : loadCliConfig({ env, home });
  for (const warning of loaded.warnings) ctx.stderr(`seshi: warning: ${warning}`);
  // An explicit false remains a promise not to touch the keychain, even for migration.
  // A loopback env token (seshi local env) must not migrate the user's real account.
  const migrate =
    loaded.origins.get(["keychain"]).source === "default" &&
    (!loopbackActive || targetsOtherServer);
  const warn = (line: string) => ctx.stderr(line);
  const secrets =
    ctx.secrets ??
    (loaded.config.keychain
      ? new KeychainWithFallback(dir, warn)
      : migrate
        ? new MigratingFileSecrets(dir, warn)
        : defaultSecrets(dir));
  const logins = new Logins(dir, secrets);
  const user = configuredUser(loaded);
  return {
    cli: loaded.config,
    ...(user ? { user } : {}),
    cliFile,
    dir,
    home,
    env,
    logins,
    secrets,
    ...(loaded.managed ? { managed: loaded.managed } : {}),
  };
}

/** The org key beside the managed config (`managedOrgKeyPath`), for the server the managed
 * config names, when the file is there; read only when used. */
export function managedOrgKey(account: Pick<Account, "managed">): ManagedOrgKey | undefined {
  const managed = account.managed;
  if (!managed?.server) return undefined;
  const file = managedOrgKeyPath(managed.file);
  if (!existsSync(file)) return undefined;
  return {
    server: normalizeServer(managed.server),
    file,
    read() {
      const stat = statSync(file);
      const why = untrustedFile(file, { mode: stat.mode, uid: stat.uid }, process.platform);
      if (why !== undefined) throw new Error(why);
      return readFileSync(file, "utf8");
    },
  };
}

function configuredUser(loaded: Loaded<CliConfig>): ConfiguredUser | undefined {
  const user = loaded.config.user;
  if (!user) return undefined;
  const from = loaded.origins.get(["user"]).source === "env" ? "SESHI_USER" : "config";
  return { user, from };
}

/** The server a command talks to: `--server`, else the CLI config's `server`; undefined when
 * neither names one. */
export function serverOf(account: Account, flag?: string): string | undefined {
  const named = flag ?? account.cli.server;
  return named === undefined ? undefined : normalizeServer(named);
}

/** The stored credential for `server` and `purpose`, renewed if it must be. */
export function accountCredential(
  account: Account,
  server: string,
  purpose: Purpose,
): Promise<Credential> {
  const orgKey = managedOrgKey(account);
  return credentialFor(
    {
      logins: account.logins,
      env: account.env,
      ...(account.user ? { configuredUser: account.user } : {}),
      ...(orgKey ? { managedOrgKey: orgKey } : {}),
    },
    server,
    purpose,
  );
}

/** Keep the stable backend name for JSON; name the actual file in human output. */
export function credentialLocation(kind: string): string {
  if (kind !== "file") return `the ${kind}`;
  return process.platform === "win32"
    ? `${SECRETS_FILE} (plaintext in your user profile)`
    : `${SECRETS_FILE} (plaintext, mode 0600)`;
}

export function fallbackWarning(account: Account): string | undefined {
  const secrets = account.secrets;
  if (secrets instanceof FallbackSecrets && secrets.fellBack !== undefined) {
    return `the OS keychain could not store a credential; saved it in ${credentialLocation("file")} instead`;
  }
  return undefined;
}
