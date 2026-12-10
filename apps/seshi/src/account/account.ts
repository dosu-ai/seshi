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
import { LOGINS_FILE, Logins, normalizeServer, SECRETS_FILE } from "./logins";
import {
  FallbackSecrets,
  FileSecrets,
  fileStamp,
  keychainSecrets,
  rememberedSecrets,
  type SecretBackend,
} from "./secrets";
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

/** The OS keychain, falling back to `credentials.json` (0600) in `dir` (F8.2). Keychain reads
 * are remembered for the process until the logins file changes (a sign-in or a renewal by
 * another process), so a long-running uploader does not ask the keychain, and on macOS the
 * person, for every upload. */
export function defaultSecrets(dir: string): FallbackSecrets {
  const logins = join(dir, LOGINS_FILE);
  return new FallbackSecrets(
    rememberedSecrets(keychainSecrets(), { stamp: () => fileStamp(logins) }),
    new FileSecrets(join(dir, SECRETS_FILE)),
  );
}

export function hasLoopbackEnvTarget(env: Record<string, string | undefined>): boolean {
  const server = env.SESHI_SERVER?.trim();
  const token = env.SESHI_TOKEN?.trim();
  return Boolean(server && token && isLoopbackServer(server));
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

/** Load the CLI config and open the logins. Throws the loader's `ConfigError` for a CLI config
 * it cannot use. */
export function openAccount(ctx: CommandContext): Account {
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
  const secrets =
    ctx.secrets ??
    (loaded.config.keychain ? defaultSecrets(dir) : new FileSecrets(join(dir, SECRETS_FILE)));
  const logins = new Logins(dir, secrets);
  if (!loaded.config.keychain && !ctx.secrets) warnKeychainLogins(ctx, logins);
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

function warnKeychainLogins(ctx: CommandContext, logins: Logins): void {
  let profiles: ReturnType<Logins["list"]>;
  try {
    profiles = logins.list();
  } catch {
    return;
  }
  for (const profile of profiles) {
    // A proxy login keeps no secret anywhere.
    if (profile.stored_in !== "keychain" || profile.mode === "proxy") continue;
    ctx.stderr(
      `seshi: warning: keychain = false, but the login for ${profile.server} keeps its secrets in the OS keychain; run \`seshi logout\` with keychain = true to remove them, then sign in again`,
    );
  }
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

export function fallbackWarning(account: Account): string | undefined {
  const secrets = account.secrets;
  if (secrets instanceof FallbackSecrets && secrets.fellBack !== undefined) {
    return `no OS keychain here (${secrets.fellBack}); credentials are in ${join(account.dir, SECRETS_FILE)}, readable only by you`;
  }
  return undefined;
}
