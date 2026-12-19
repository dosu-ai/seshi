import { rmSync, statSync } from "node:fs";
import { readText, withLock, writePrivateFile } from "@seshi/capture";
import { ConfigError } from "@seshi/config";

export { writePrivateFile };

export const KEYCHAIN_SERVICE = "seshi";

export interface SecretBackend {
  /** What holds the secrets, for `whoami` and messages: `keychain`, `file`, or a test's own. */
  readonly kind: string;
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  /** Whether there was one to delete. */
  delete(name: string): Promise<boolean>;
}

export function keychainSecrets(
  service = KEYCHAIN_SERVICE,
  entry = (name: string) => name,
): SecretBackend {
  return {
    kind: "keychain",
    async get(name) {
      return (await Bun.secrets.get({ service, name: entry(name) })) ?? null;
    },
    async set(name, value) {
      await Bun.secrets.set({ service, name: entry(name), value });
    },
    async delete(name) {
      return Bun.secrets.delete({ service, name: entry(name) });
    },
  };
}

/** How long a remembered keychain answer is trusted when nothing says it changed. */
export const REMEMBER_MS = 15 * 60 * 1000;

export interface RememberOptions {
  /** Anything that changes when another process may have rewritten the secrets (the logins
   * file's mtime and size): a new value forgets everything remembered. */
  stamp?: () => string;
  ttlMs?: number;
  now?: () => number;
}

/** A backend that answers a repeated read from memory. On macOS every keychain read by a
 * binary the item's access list does not trust (each new seshi release is a new ad-hoc
 * signature, and "Allow" rather than "Always Allow" trusts one read) asks for the login
 * password; the uploader read the device token again for every upload, so the dialog came back
 * over and over. Values this process writes or deletes are remembered as written. A failed read
 * is not remembered, so a locked keychain is asked again. */
export function rememberedSecrets(
  backend: SecretBackend,
  options: RememberOptions = {},
): SecretBackend {
  const ttlMs = options.ttlMs ?? REMEMBER_MS;
  const now = options.now ?? Date.now;
  const known = new Map<string, { value: string | null; at: number }>();
  /** Reads under way, so concurrent misses for one name share a single keychain read. */
  const reading = new Map<string, Promise<string | null>>();
  let stamp = options.stamp?.();
  /** Counts this process's writes and deletes: a read that overlaps one is not remembered. */
  let writes = 0;
  const current = () => {
    const next = options.stamp?.();
    if (next !== stamp) {
      known.clear();
      reading.clear();
      stamp = next;
    }
  };
  const remember = (name: string, value: string | null) => {
    current();
    known.set(name, { value, at: now() });
  };
  return {
    kind: backend.kind,
    async get(name) {
      current();
      const hit = known.get(name);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const pending = reading.get(name);
      if (pending) return pending;
      const stampBefore = stamp;
      const writesBefore = writes;
      const read = backend
        .get(name)
        .then((value) => {
          // The logins file changed or this process wrote while the read waited (a keychain
          // dialog can hold it): the value may be the old one, so answer it but keep nothing.
          if (options.stamp?.() === stampBefore && writes === writesBefore) remember(name, value);
          return value;
        })
        .finally(() => {
          if (reading.get(name) === read) reading.delete(name);
        });
      reading.set(name, read);
      return read;
    },
    async set(name, value) {
      known.delete(name);
      reading.delete(name);
      writes++;
      await backend.set(name, value);
      writes++;
      remember(name, value);
    },
    async delete(name) {
      known.delete(name);
      reading.delete(name);
      writes++;
      const deleted = await backend.delete(name);
      writes++;
      remember(name, null);
      return deleted;
    },
  };
}

/** Include the inode: atomic replacements can have equal sizes and timestamps. */
export function fileStamp(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "-";
  }
}

export function parseJsonFile(path: string, text: string): Record<string, unknown> {
  const refuse = (why: string) =>
    new ConfigError([`${path} is not a JSON object (${why}); remove it and run seshi login again`]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Parser errors can quote the offending token, which may itself be a credential.
    throw refuse("invalid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw refuse(parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed);
  }
  return parsed as Record<string, unknown>;
}

/** A JSON file of name → secret, mode 0600. On Windows the mode is not enforced; the file is
 * under the user's own `%APPDATA%`. */
export class FileSecrets implements SecretBackend {
  readonly kind = "file";

  constructor(readonly path: string) {}

  protected read(): Record<string, string> {
    const text = readText(this.path);
    if (text === undefined) return {};
    const { secrets } = parseJsonFile(this.path, text);
    // An array would accept named properties but silently drop them on serialization.
    // Never replace a damaged file or discard the keychain originals on that basis.
    if (
      !secrets ||
      typeof secrets !== "object" ||
      Array.isArray(secrets) ||
      Object.values(secrets).some((value) => typeof value !== "string")
    ) {
      throw new ConfigError([`${this.path} must contain a secrets object with string values`]);
    }
    return secrets as Record<string, string>;
  }

  names(): Set<string> {
    return new Set(Object.keys(this.read()));
  }

  protected write(secrets: Record<string, string>): void {
    if (Object.keys(secrets).length === 0) {
      rmSync(this.path, { force: true });
      return;
    }
    writePrivateFile(
      this.path,
      `${JSON.stringify({ schema: "seshi/secrets/1", secrets }, null, 2)}\n`,
    );
  }

  async get(name: string): Promise<string | null> {
    return this.read()[name] ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    await withLock(this.path, () => {
      const secrets = this.read();
      secrets[name] = value;
      this.write(secrets);
    });
  }

  async delete(name: string): Promise<boolean> {
    return withLock(this.path, () => {
      const secrets = this.read();
      if (!(name in secrets)) return false;
      delete secrets[name];
      this.write(secrets);
      return true;
    });
  }
}

export class MemorySecrets implements SecretBackend {
  readonly kind = "memory";
  readonly values = new Map<string, string>();

  async get(name: string): Promise<string | null> {
    return this.values.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    this.values.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.values.delete(name);
  }
}

async function tryUnusableBackend<T>(op: () => Promise<T>): Promise<T | undefined> {
  try {
    return await op();
  } catch {
    return undefined;
  }
}

/** A successful keychain write removes the file value. If a file value exists it wins:
 * the keychain may still contain a previous user's credential after a denied write.
 * Each secret is its own keychain entry, so a long IdP refresh token never pushes a short key
 * over a keychain's size limit; one the keychain refuses goes to the file alone. */
export class FallbackSecrets implements SecretBackend {
  /** Why a secret went to the file, when one did. */
  fellBack: string | undefined;
  /** Which backend took each secret written in this process. */
  readonly placed = new Map<string, string>();

  constructor(
    readonly primary: SecretBackend,
    readonly fallback: SecretBackend,
  ) {}

  get kind(): string {
    return this.fellBack === undefined ? this.primary.kind : this.fallback.kind;
  }

  async get(name: string): Promise<string | null> {
    const value = await this.fallback.get(name);
    if (value !== null) return value;
    return (await tryUnusableBackend(() => this.primary.get(name))) ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    try {
      await this.primary.set(name, value);
      this.placed.set(name, this.primary.kind);
      await this.fallback.delete(name);
      return;
    } catch (err) {
      this.fellBack = err instanceof Error ? err.message : String(err);
    }
    await this.fallback.set(name, value);
    this.placed.set(name, this.fallback.kind);
  }

  readonly failedDeletes = new Set<string>();

  async delete(name: string): Promise<boolean> {
    const deleted = await tryUnusableBackend(() => this.primary.delete(name));
    if (deleted === undefined) this.failedDeletes.add(name);
    else this.failedDeletes.delete(name);
    return (await this.fallback.delete(name)) || !!deleted;
  }
}
