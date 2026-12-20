import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { readText, withLock } from "@seshi/capture";
import { LOGINS_FILE, Logins, SECRETS_FILE, type SecretName } from "./logins";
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

function hash(id: string): string {
  return createHash("sha256").update(id).digest("hex");
}

function sync(path: string, directory = false): void {
  // File handles need write access to flush on Windows. If we cannot also sync
  // the directory containing the renames, keep the originals and warn.
  const fd = fs.openSync(path, directory ? "r" : "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** A timed-out OS delete can still run after the locks have been released, even from
 * another process. Retire its physical name *before* starting it. Future writes and reads
 * use a fresh slot; deleting the retry marker must never resurrect a retired name. */
class KeychainSlots {
  readonly path: string;

  constructor(dir: string) {
    this.path = join(dir, "keychain-slots.json");
  }

  private read() {
    const text = readText(this.path);
    return text === undefined ? {} : parseJsonFile(this.path, text);
  }

  resolve(name: string, slots = this.read()): string {
    const slot = slots[hash(name)];
    if (slot === undefined) return name;
    if (typeof slot !== "string" || !/^[a-f0-9]{32}$/.test(slot))
      throw new Error("invalid keychain slot");
    return `${slot} ${name}`;
  }

  /** Called only under the logins lock. Return the exact OS names safe to delete. */
  retire(names: string[]): string[] {
    const slots = this.read();
    const old = names.map((name) => this.resolve(name, slots));
    for (const name of names) slots[hash(name)] = randomBytes(16).toString("hex");
    writePrivateFile(this.path, JSON.stringify(slots));
    sync(this.path);
    sync(dirname(this.path), true);
    return old;
  }
}

/** The logins lock serializes changes to the attempt list. The marker contains neither
 * secrets nor server/bucket URLs. A new serverless key has no sign-in timestamp, so
 * writing it to the keychain explicitly clears its previous attempt. */
function markAttempt(path: string, id: string, attempted: boolean): boolean {
  const text = readText(path);
  const attempts = text === undefined ? {} : parseJsonFile(path, text);
  const key = hash(id);
  if (Boolean(attempts[key]) === attempted) return false;
  if (attempted) attempts[key] = true;
  else delete attempts[key];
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
    const slots = new KeychainSlots(dir);
    super(
      rememberedSecrets(
        keychainSecrets(undefined, (name) => slots.resolve(name)),
        {
          stamp: () => `${fileStamp(logins)}:${fileStamp(slots.path)}`,
        },
      ),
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
  commit?: (cleanupPending: boolean) => void;
  recovery: string;
}

/** The old format has no index for bucket or review keys. Try those only on a miss for
 * an actual bucket or policy, never by enumerating providers or probing a new login. */
export class MigratingFileSecrets extends FileSecrets {
  private readonly attempts: string;
  private readonly lock: string;
  private readonly keychain = keychainSecrets();
  private readonly slots: KeychainSlots;
  private remaining = BUDGET_MS;

  constructor(
    dir: string,
    private readonly warn: (message: string) => void,
  ) {
    super(join(dir, SECRETS_FILE));
    this.attempts = join(dir, ATTEMPTS);
    this.slots = new KeychainSlots(dir);
    this.lock = join(dir, LOGINS_FILE);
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
      .migrateKeychain(async (profile, parts, commit) => {
        const name = (part: SecretName) => Logins.secretName(profile.server, part);
        // Older IdP/GitHub profiles don't tell us whether a refresh token was issued.
        // When we know a rotated token is in the keychain, insist on copying it too.
        const primary = name(
          profile.mode === "oidc" ? "session" : profile.mode === "org_key" ? "org_key" : "token",
        );
        const required = [primary];
        if (profile.mode === "oidc" && profile.device) required.push(name("device"));
        if (profile.keychain_parts?.includes("refresh")) required.push(name("refresh"));
        await this.move({
          id: `${profile.server} ${profile.generation ?? profile.signed_in_at}`,
          names: parts.map(name),
          required,
          commit,
          recovery: "run `seshi login --server <url>` again",
        });
      })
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
        const preserved = names.some((name) => file[name] !== undefined);
        for (const name of names) {
          if (file[name] !== undefined) continue;
          const value = await bounded(deadline, () => this.keychain.get(this.slots.resolve(name)));
          if (value === null) continue;
          file[name] = value;
          copied.push(name);
        }
        if (required.some((name) => !file[name])) throw new Error("missing login credential");
        if (!copied.length) {
          commit?.(true);
          return;
        }
        this.write(file);
        sync(this.path);
        commit?.(true);
        saved = true;
        if (commit) sync(this.lock);
        // Persist the renames in the shared parent before retiring any OS entry.
        sync(dirname(this.path), true);
        for (const entry of this.slots.retire(copied)) {
          await bounded(deadline, () => this.keychain.delete(entry));
        }
        // We deliberately didn't touch any OS duplicates of existing file values.
        // Losing this last update can only cause an extra warning at logout.
        if (!preserved) commit?.(false);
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
