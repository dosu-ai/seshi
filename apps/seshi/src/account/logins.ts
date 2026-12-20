import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "@seshi/capture";
import {
  FallbackSecrets,
  FileSecrets,
  parseJsonFile,
  type SecretBackend,
  writePrivateFile,
} from "./secrets";

export const LOGINS_FILE = "logins.json";
export const SECRETS_FILE = "credentials.json";

/** How a login proves who it is. `proxy` keeps no secret: the network's egress proxy adds the
 * credential to every request to the server (a Claude Code cloud environment's network secret),
 * so seshi sends none. */
export type LoginMode = "oidc" | "org_key" | "token" | "proxy";
export type SecretName = "org_key" | "token" | "session" | "refresh" | "device";
const SECRET_NAMES: readonly SecretName[] = ["org_key", "token", "session", "refresh", "device"];

export interface LoginProfile {
  /** The server's base URL, as `normalizeServer` writes it. */
  server: string;
  mode: LoginMode;
  /** Who the server says the caller is. */
  owner?: string;
  role?: string;
  scopes?: string[];
  /** The org key's stated username at sign-in; it is resolved again on every use (X5.7). */
  user?: string;
  /** The credential's id, never its secret. */
  credential_id?: string;
  /** With an IdP: where to renew the session token. */
  oidc?: {
    issuer: string;
    client_id: string;
    /** An installed app's secret the IdP wants (Google); the server hands it to anyone. */
    client_secret?: string;
    token_endpoint: string;
    flow: "device" | "browser";
  };
  /** Signed in with GitHub: the GitHub token, kept as `refresh`, is exchanged again to renew. */
  github?: { url: string; client_id: string };
  /** The session token's times (X5.3: a delete needs one issued in the last 10 minutes). */
  session?: { issued_at: string; expires_at: string };
  delete_fresh_seconds?: number;
  /** The device token's id and expiry: it is renewed by signing in again (X5.9). */
  device?: { id: string; expires_at: string };
  /** With a pasted token: when the server said it stops working (a device token's 90 days). */
  token_expires_at?: string;
  /** Where the secrets went: `keychain` or `file`. */
  stored_in: string;
  /** Older profiles only recorded stored_in, even when the login was split. */
  keychain_parts?: SecretName[];
  /** Cleanup failed or a file login replaced a keychain login with access off. */
  keychain_cleanup?: boolean;
  /** Compare before applying the result of a network request. Timestamps can repeat. */
  generation?: string;
  signed_in_at: string;
}

interface LoginsFile {
  schema: "seshi/logins/1";
  machine_id?: string;
  logins: Record<string, LoginProfile>;
}

export class BadServerUrl extends Error {
  constructor(url: string, reason: string) {
    super(`'${url}' is not a server URL: ${reason}`);
    this.name = "BadServerUrl";
  }
}

/** The one spelling of a server URL that credentials are filed under: scheme, host, port and
 * path, no trailing slash, no query, no user info. */
export function normalizeServer(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    throw new BadServerUrl(url, "not a URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new BadServerUrl(url, "use http:// or https://");
  }
  if (parsed.username || parsed.password) throw new BadServerUrl(url, "no user or password");
  if (parsed.search || parsed.hash) throw new BadServerUrl(url, "no query or fragment");
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function replacement(secrets: Partial<Record<SecretName, string>> = {}) {
  return Object.fromEntries(SECRET_NAMES.map((name) => [name, secrets[name] ?? null]));
}

function sameGeneration(current: LoginProfile, expected: LoginProfile): boolean {
  return (
    current.generation === expected.generation && current.signed_in_at === expected.signed_in_at
  );
}

export class Logins {
  readonly file: string;

  constructor(
    readonly dir: string,
    readonly secrets: SecretBackend,
  ) {
    this.file = join(dir, LOGINS_FILE);
  }

  private read(): LoginsFile {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { schema: "seshi/logins/1", logins: {} };
      }
      throw err;
    }
    const parsed = parseJsonFile(this.file, text) as Partial<LoginsFile>;
    return {
      schema: "seshi/logins/1",
      ...(parsed.machine_id ? { machine_id: parsed.machine_id } : {}),
      logins: parsed.logins ?? {},
    };
  }

  private write(file: LoginsFile): void {
    writePrivateFile(this.file, `${JSON.stringify(file, null, 2)}\n`);
  }

  static secretName(server: string, name: SecretName): string {
    return `${server} ${name}`;
  }

  get(server: string): LoginProfile | undefined {
    return this.read().logins[normalizeServer(server)];
  }

  list(): LoginProfile[] {
    return Object.values(this.read().logins);
  }

  /** This machine's stable id for the IdP exchange (X5.2), made the first time. */
  async machineId(): Promise<string> {
    return withLock(this.file, () => {
      const file = this.read();
      if (file.machine_id) return file.machine_id;
      const id = `m-${randomBytes(12).toString("hex")}`;
      this.write({ ...file, machine_id: id });
      return id;
    });
  }

  /** One source of truth for reads, migration, renewal and logout. Old fallback profiles
   * could say 'file' even for a split login. Infer a split only when part is on disk and
   * a recorded session or device is missing, not just an optional refresh token. */
  private keychainParts(profile: LoginProfile): SecretName[] {
    if (profile.mode !== "oidc" && profile.mode !== "token" && profile.mode !== "org_key")
      return [];
    if (profile.keychain_parts) return profile.keychain_parts;
    const parts: SecretName[] =
      profile.mode === "oidc" ? ["session", "refresh", "device"] : [profile.mode];
    if (profile.stored_in === "keychain") return parts;
    if (profile.stored_in !== "file" || profile.mode !== "oidc") return [];
    const file = this.secrets instanceof FallbackSecrets ? this.secrets.fallback : this.secrets;
    if (!(file instanceof FileSecrets)) return [];
    const names = file.names();
    const missing = parts.filter((part) => !names.has(Logins.secretName(profile.server, part)));
    if (missing.length === parts.length) return [];
    return (profile.session && missing.includes("session")) ||
      (profile.device && missing.includes("device"))
      ? missing
      : [];
  }

  /** Serialize migration with sign-in, renewal and logout. Always take the logins lock
   * before the credentials lock. The caller commits the profile after the file copy. */
  async migrateKeychain(
    move: (
      profile: LoginProfile,
      parts: SecretName[],
      commit: (cleanupPending: boolean) => void,
    ) => Promise<void>,
  ): Promise<void> {
    if (!this.list().some((profile) => this.keychainParts(profile).length)) return;
    await withLock(this.file, async () => {
      const file = this.read();
      for (const [server, profile] of Object.entries(file.logins)) {
        const parts = this.keychainParts(profile);
        if (profile.server !== server || !parts.length) continue;
        await move(profile, parts, (cleanupPending) => {
          const next: LoginProfile = { ...profile, stored_in: "file", keychain_parts: [] };
          if (cleanupPending) next.keychain_cleanup = true;
          this.write({ ...file, logins: { ...file.logins, [profile.server]: next } });
          file.logins[profile.server] = next;
        });
      }
    });
  }

  /** Keep an exact list, including an empty list: a missing file token is not permission
   * to use a different sign-in left in the keychain. The caller holds the logins lock. */
  private async writeSecrets(
    server: string,
    changes: Partial<Record<SecretName, string | null>>,
    current?: LoginProfile,
  ) {
    const parts = new Set(current ? this.keychainParts(current) : []);
    let leftover = current?.keychain_cleanup;
    let deleted = false;
    for (const name of SECRET_NAMES) {
      const value = changes[name];
      if (value === undefined) continue;
      const key = Logins.secretName(server, name);
      const inKeychain = parts.delete(name);
      if (value === null) {
        if (await this.secrets.delete(key)) deleted = true;
        const unavailable =
          this.secrets instanceof FallbackSecrets
            ? this.secrets.failedDeletes.has(key)
            : this.secrets.kind === "file";
        if (inKeychain && unavailable) leftover = true;
      } else {
        await this.secrets.set(key, value);
        const kind =
          this.secrets instanceof FallbackSecrets
            ? this.secrets.placed.get(key)
            : this.secrets.kind;
        if (kind === "keychain") parts.add(name);
        else if (inKeychain) leftover = true;
      }
    }
    const placement = {
      keychain_parts: SECRET_NAMES.filter((name) => parts.has(name)),
      ...(leftover ? { keychain_cleanup: true } : {}),
    };
    return { placement, deleted };
  }

  /** Replace a server's login: its profile and exactly the secrets given (any other secret it
   * had is deleted). `stored_in` is filled from where the secrets went. */
  async save(
    profile: Omit<LoginProfile, "stored_in">,
    secrets: Partial<Record<SecretName, string>>,
  ): Promise<LoginProfile> {
    return withLock(this.file, async () => {
      const server = normalizeServer(profile.server);
      const file = this.read();
      const { placement } = await this.writeSecrets(
        server,
        replacement(secrets),
        file.logins[server],
      );
      const saved: LoginProfile = {
        ...profile,
        server,
        stored_in: this.secrets.kind,
        ...placement,
        generation: randomBytes(16).toString("hex"),
      };
      file.logins[server] = saved;
      this.write(file);
      return saved;
    });
  }

  /** Change a server's profile; the secrets given are written (deleted when null), the rest
   * kept. */
  async update(
    expected: LoginProfile | string,
    patch: Partial<Omit<LoginProfile, "server">>,
    secrets: Partial<Record<SecretName, string | null>> = {},
  ): Promise<LoginProfile | undefined> {
    const profile = typeof expected === "string" ? this.get(expected) : expected;
    if (!profile) return undefined;
    return withLock(this.file, async () => {
      const key = normalizeServer(profile.server);
      const file = this.read();
      const current = file.logins[key];
      if (!current || !sameGeneration(current, profile)) return undefined;
      const { placement } = await this.writeSecrets(key, secrets, current);
      const next = { ...current, ...patch, server: key, ...placement };
      if (Object.values(secrets).some((value) => typeof value === "string")) {
        next.generation = randomBytes(16).toString("hex");
        next.stored_in = this.secrets.kind;
      }
      file.logins[key] = next;
      this.write(file);
      return file.logins[key];
    });
  }

  async secret(expected: LoginProfile | string, name: SecretName): Promise<string | null> {
    const server = normalizeServer(typeof expected === "string" ? expected : expected.server);
    const key = Logins.secretName(server, name);
    let backend = this.secrets;
    if (backend instanceof FallbackSecrets) {
      const profile = typeof expected === "string" ? this.get(server) : expected;
      if (!profile || !this.keychainParts(profile).includes(name)) backend = backend.fallback;
    }
    const value = await backend.get(key);
    // A keychain prompt can outlive the profile, including on a device-token fallback.
    if (typeof expected !== "string") {
      const current = this.get(server);
      if (!current || !sameGeneration(current, expected)) return null;
    }
    return value;
  }

  /** Forget a server's login: its profile and every secret. Whether there was one. */
  async remove(server: string, warn?: (message: string) => void): Promise<boolean> {
    return withLock(this.file, async () => {
      const key = normalizeServer(server);
      const file = this.read();
      const current = file.logins[key];
      const { placement, deleted } = await this.writeSecrets(key, replacement(), current);
      if (current) {
        delete file.logins[key];
        this.write(file);
      }
      if (placement.keychain_cleanup)
        warn?.(
          `seshi: warning: credentials for ${key} may remain in the OS keychain. Remove only that server's obsolete entries under the 'seshi' service.`,
        );
      return !!current || deleted;
    });
  }
}
