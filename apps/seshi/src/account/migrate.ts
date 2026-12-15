import { createHash } from "node:crypto";
import { join } from "node:path";
import { readText, withLock } from "@seshi/capture";
import { LOGINS_FILE, type LoginProfile, Logins, SECRETS_FILE, type SecretName } from "./logins";
import {
  FallbackSecrets,
  FileSecrets,
  fileStamp,
  keychainSecrets,
  parseJsonFile,
  rememberedSecrets,
  writePrivateFile,
} from "./secrets";

const ATTEMPTS = "keychain-migration.json";
const BUDGET_MS = 3000;
const TIMEOUT = new Error("keychain migration timed out");

/** Bun.secrets has no cancellation. Race only the OS operation, never a continuation
 * that could write a file or start a delete after the caller has given up. */
async function bounded<T>(deadline: number, op: () => Promise<T>): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) throw TIMEOUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(TIMEOUT), left);
    });
    return await Promise.race([op(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function serverlessKey(name: string): "bucket" | "review" | undefined {
  if (/^bucket (s3|r2|az|gs):\/\//.test(name)) return "bucket";
  if (name.startsWith("review ")) return "review";
  return undefined;
}

/** The logins lock serializes changes to the attempt list. The marker contains neither
 * secrets nor server/bucket URLs. A new serverless key has no sign-in timestamp, so
 * writing it to the keychain explicitly clears its previous attempt. */
function markAttempt(path: string, id: string, attempted: boolean): boolean {
  const text = readText(path);
  const attempts = text === undefined ? {} : parseJsonFile(path, text);
  const hash = createHash("sha256").update(id).digest("hex");
  if (Boolean(attempts[hash]) === attempted) return false;
  if (attempted) attempts[hash] = true;
  else delete attempts[hash];
  writePrivateFile(path, `${JSON.stringify(attempts)}\n`);
  return true;
}

/** Explicit opt-in. Remember reads until another process rewrites the logins file, so
 * the uploader doesn't ask for permission on every upload. Logins already serializes
 * sign-in with migration; serverless writes need the same protection, or a concurrent
 * migration could remove a replacement key between its OS write and file cleanup. */
export class KeychainWithFallback extends FallbackSecrets {
  private readonly lock: string;

  constructor(
    private readonly dir: string,
    private readonly warn: (message: string) => void,
  ) {
    const logins = join(dir, LOGINS_FILE);
    super(
      rememberedSecrets(keychainSecrets(), { stamp: () => fileStamp(logins) }),
      new FileSecrets(join(dir, SECRETS_FILE)),
    );
    this.lock = logins;
  }

  override async set(name: string, value: string): Promise<void> {
    if (!serverlessKey(name)) return super.set(name, value);
    await withLock(this.lock, async () => {
      await super.set(name, value);
      if (this.placed.get(name) !== "keychain") return;
      const path = join(this.dir, ATTEMPTS);
      try {
        markAttempt(path, name, false);
      } catch {
        this.warn(
          `seshi: warning: key saved to the OS keychain. Check ${path} before switching to file storage.`,
        );
      }
    });
  }

  override async delete(name: string): Promise<boolean> {
    if (!serverlessKey(name)) return super.delete(name);
    return withLock(this.lock, () => super.delete(name));
  }
}

interface Move {
  id: string;
  names: string[];
  required: string[];
  commit?: () => void;
  recovery: string;
}

/** The old format has no index for bucket or review keys. Try those only on a miss for
 * an actual bucket or policy, never by enumerating providers or probing a new login. */
export class MigratingFileSecrets extends FileSecrets {
  private readonly attempts: string;
  private readonly lock: string;
  private readonly keychain = keychainSecrets();
  private remaining = BUDGET_MS;

  constructor(
    dir: string,
    private readonly warn: (message: string) => void,
  ) {
    super(join(dir, SECRETS_FILE));
    this.attempts = join(dir, ATTEMPTS);
    this.lock = join(dir, LOGINS_FILE);
  }

  private candidate(profile: LoginProfile): boolean {
    // Never guess a key for a proxy or an unfamiliar login mode.
    if (profile.mode !== "oidc" && profile.mode !== "token" && profile.mode !== "org_key")
      return false;
    if (profile.stored_in === "keychain") return true;
    // The old fallback marked the entire login as 'file' even if only one secret was
    // too large. Only look for a split login if we have part of it but lack a recorded
    // session or device. A missing optional refresh alone is not evidence of a split.
    if (profile.stored_in !== "file" || profile.mode !== "oidc") return false;
    const file = this.read();
    const has = (part: SecretName) => file[Logins.secretName(profile.server, part)] !== undefined;
    return (
      (has("session") || has("device") || has("refresh")) &&
      ((!has("session") && !!profile.session) || (!has("device") && !!profile.device))
    );
  }

  private unavailable(): void {
    if (this.remaining <= 0) return;
    this.remaining = 0;
    this.warn(
      "seshi: warning: could not read or lock the account files for keychain migration. Check the CLI config folder's permissions and retry when other seshi commands have finished.",
    );
  }

  async migrateLogins(logins: Logins): Promise<void> {
    await logins
      .migrateKeychain(
        (profile) => this.candidate(profile),
        async (profile, commit) => {
          const name = (part: SecretName) => Logins.secretName(profile.server, part);
          // Both IdP and GitHub sign-ins use the oidc profile. The refresh token is optional,
          // as is the device token unless the profile records a device.
          const primary = name(
            profile.mode === "oidc" ? "session" : profile.mode === "org_key" ? "org_key" : "token",
          );
          await this.move({
            id: `${profile.server} ${profile.signed_in_at}`,
            names: profile.mode === "oidc" ? [primary, name("refresh"), name("device")] : [primary],
            required:
              profile.mode === "oidc" && profile.device ? [primary, name("device")] : [primary],
            commit,
            recovery: "run `seshi login --server <url>` again",
          });
        },
      )
      .catch(() => this.unavailable());
  }

  override async get(name: string): Promise<string | null> {
    const existing = await super.get(name);
    if (existing !== null) return existing;
    const key = serverlessKey(name);
    if (!key || this.remaining <= 0) return null;
    await withLock(this.lock, () =>
      this.move({
        id: name,
        names: [name],
        required: [],
        recovery:
          key === "bucket"
            ? "rerun `seshi init --serverless`"
            : "run `seshi review key set <provider>`",
      }),
    ).catch(() => this.unavailable());
    return super.get(name);
  }

  private async move({ id, names, required, commit, recovery }: Move): Promise<void> {
    if (this.remaining <= 0) return;
    await withLock(this.path, async () => {
      // Share the budget across profiles and lazy reads. A hung key must not consume
      // another key's one chance to migrate on the next invocation.
      if (this.remaining <= 0) return;
      try {
        // Record before asking, even if permission is denied or the process is killed.
        if (!markAttempt(this.attempts, id, true)) return;
      } catch {
        this.remaining = 0;
        this.warn(
          `seshi: warning: skipped keychain migration because the attempt could not be recorded. Check ${this.attempts} and its permissions, then retry.`,
        );
        return;
      }
      const deadline = Date.now() + this.remaining;
      let saved = false;
      try {
        const file = this.read();
        const copied: string[] = [];
        for (const name of names) {
          if (file[name] !== undefined) continue;
          const value = await bounded(deadline, () => this.keychain.get(name));
          if (value === null) continue;
          file[name] = value;
          copied.push(name);
        }
        if (required.some((name) => !file[name])) throw new Error("missing login credential");
        if (copied.length) this.write(file);
        commit?.();
        saved = true;
        for (const name of copied) {
          await bounded(deadline, () => this.keychain.delete(name));
        }
      } catch (err) {
        if (err === TIMEOUT) this.remaining = 0;
        this.warn(
          saved
            ? "seshi: warning: credentials saved in credentials.json, but old entries may remain in the OS keychain. Check the 'seshi' service and remove only the obsolete copies."
            : `seshi: warning: could not move credentials from the OS keychain to credentials.json. Originals left in place; ${recovery} or unlock the keychain and remove ${this.attempts} to retry.`,
        );
      } finally {
        this.remaining = Math.min(this.remaining, deadline - Date.now());
      }
    });
  }
}
