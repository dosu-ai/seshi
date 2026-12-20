import { dirname, join, posix, resolve, win32 } from "node:path";

export const CONFIG_ENV = "SESHI_CONFIG";

export const NO_SYSTEM_CONFIG_ENV = "SESHI_NO_SYSTEM_CONFIG";

/** Names another managed config than the platform's: to try one before it is rolled out. */
export const MANAGED_CONFIG_ENV = "SESHI_MANAGED_CONFIG";

export const NOT_SETTINGS_ENV: readonly string[] = [
  CONFIG_ENV,
  NO_SYSTEM_CONFIG_ENV,
  MANAGED_CONFIG_ENV,
  "SESHI_LOCAL_DIR",
  "SESHI_LOCAL_INSTANCE",
  "SESHI_SESSION_ID",
  "SESHI_AGENT",
  "SESHI_NO_UPLOADER",
  // Marks the calls of a repository's committed Claude Code cloud hooks (`seshi capture install
  // claude-code --cloud`).
  "SESHI_CLOUD_HOOKS",
  "SESHI_TOKEN",
];
export const SERVER_CONFIG_NAME = "seshi.toml";
export const SYSTEM_CONFIG_PATH = "/etc/seshi/seshi.toml";
export const DROP_IN_DIR_NAME = "seshi.d";

/** The drop-in folder beside a server config file: `/etc/seshi/seshi.d` for
 * `/etc/seshi/seshi.toml`. */
export function serverDropInDir(configFile: string): string {
  return join(dirname(configFile), DROP_IN_DIR_NAME);
}

export interface ServerConfigLookup {
  flag?: string;
  env: Record<string, string | undefined>;
  cwd: string;
  exists(path: string): boolean;
  systemPath?: string;
  trustCwdConfig?: boolean;
}

export function findServerConfig(lookup: ServerConfigLookup): {
  path?: string;
  explicit: boolean;
  skipped?: string;
} {
  const named = lookup.flag ?? (lookup.env[CONFIG_ENV] || undefined);
  if (named !== undefined) return { path: resolve(lookup.cwd, named), explicit: true };
  const here = join(lookup.cwd, SERVER_CONFIG_NAME);
  if (lookup.trustCwdConfig === true && lookup.exists(here)) return { path: here, explicit: false };
  const skipped = lookup.trustCwdConfig !== true && lookup.exists(here) ? { skipped: here } : {};
  const noSystem = lookup.env[NO_SYSTEM_CONFIG_ENV];
  if (noSystem === "1" || noSystem === "true") return { explicit: false, ...skipped };
  const system = lookup.systemPath ?? SYSTEM_CONFIG_PATH;
  if (lookup.exists(system)) return { path: system, explicit: false, ...skipped };
  return { explicit: false, ...skipped };
}

export function cliConfigPath(options: {
  env: Record<string, string | undefined>;
  home: string;
  platform: NodeJS.Platform;
}): string {
  const { env, home, platform } = options;
  if (platform === "win32") {
    const appData = env.APPDATA || win32.join(home, "AppData", "Roaming");
    return win32.join(appData, "seshi", "config.toml");
  }
  const base = env.XDG_CONFIG_HOME || posix.join(home, ".config");
  return posix.join(base, "seshi", "config.toml");
}

/** The managed CLI config (fleet rollout): one file an IT admin's MDM puts on every machine,
 * read by every user's seshi under their own `config.toml`. */
export const MANAGED_CONFIG_NAME = "managed.toml";

/** Where the managed CLI config is on each platform: a folder only an administrator can write. */
export function managedConfigPath(options: {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
}): string {
  const named = options.env[MANAGED_CONFIG_ENV];
  if (named) return named;
  switch (options.platform) {
    case "darwin":
      return posix.join("/Library/Application Support/seshi", MANAGED_CONFIG_NAME);
    case "win32":
      return win32.join(
        options.env.ProgramData || options.env.PROGRAMDATA || "C:\\ProgramData",
        "seshi",
        MANAGED_CONFIG_NAME,
      );
    default:
      return posix.join("/etc/seshi", MANAGED_CONFIG_NAME);
  }
}
