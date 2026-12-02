import { readFileSync, statSync } from "node:fs";
import * as z from "zod";
import { ConfigError, type ListAddition, type OverrideLayer, parseConfigToml } from "./load";
import { isPlainObject, type PlainObject } from "./shape";

export { MANAGED_CONFIG_NAME, managedConfigPath } from "./paths";

/** Whether a path names one file whoever reads it, from wherever: rooted at `/` on macOS and
 * Linux; on Windows, a drive and its root (`C:\\...`) or a share (`\\\\server\\share\\...`), not
 * `\\keys`, which takes the reader's current drive. */
export function fullyQualified(path: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return path.startsWith("/");
  return /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(path);
}

/** `[managed]`: what only a managed config says, about the rollout itself. */
export const managedSettingsSchema = z
  .strictObject({
    agents: z
      .array(z.string().min(1))
      .optional()
      .describe(
        "The agents seshi managed reconcile wires up for each user, when found on the machine (claude-code, codex, cursor, pi, opencode); every agent found when unset.",
      ),
    service: z
      .boolean()
      .default(false)
      .describe(
        "Also keep each user's uploader running between sessions (seshi capture install --service).",
      ),
    org_key_file: z
      .string()
      .min(1)
      .refine((p) => fullyQualified(p, process.platform), {
        message: "must be an absolute path: every user's seshi reads it, from wherever it runs",
      })
      .optional()
      .describe(
        "A file holding the org key, for a server without an IdP: used to upload when the user has not signed in. An absolute path; it must not be writable by anyone but its owner, an administrator.",
      ),
  })
  .prefault({})
  .describe("The rollout: which agents each user gets, the uploader service, the org key.");

export type ManagedSettings = z.output<typeof managedSettingsSchema>;

/** Settings the managed config decides: a user's own config cannot change them. */
const ENFORCED: readonly (readonly string[])[] = [
  ["server"],
  ["serverless"],
  ["local"],
  ["capture", "remotes"],
];

/** Lists the managed config adds to: a user's entries are added after its own. */
const ADDED: readonly (readonly string[])[] = [
  ["capture", "exclude"],
  ["capture", "redact_tool_calls"],
  ["capture", "paths"],
  ["labels", "paths"],
];

/** How a managed config file is checked before it is read: by whom it may be written. */
export interface ManagedFs {
  readFile(path: string): string;
  /** Its mode and owner; undefined when it does not exist. Throws for any other failure. */
  stat(path: string): { mode: number; uid: number } | undefined;
}

export const nodeManagedFs: ManagedFs = {
  readFile: (path) => readFileSync(path, "utf8"),
  stat(path) {
    try {
      const s = statSync(path);
      return { mode: s.mode, uid: s.uid };
    } catch (err) {
      // Only a file that is not there is no managed config: one this user cannot reach (a folder
      // they may not search) is a problem to say, not a reason to go on without its rules.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw new ConfigError([`cannot read the managed config ${path}: ${(err as Error).message}`]);
    }
  },
};

/** Why someone other than `owners` could change this file or folder, or undefined when no one
 * can: it must be owned by one of them and not writable by its group or others (a sticky folder,
 * such as /tmp, aside: in one only a file's owner may replace it). macOS and Linux. */
export function changeableByOthers(
  path: string,
  stat: { mode: number; uid: number },
  owners: readonly number[],
): string | undefined {
  if (!owners.includes(stat.uid)) return `${path} is owned by uid ${stat.uid}, not root`;
  const stickyFolder = (stat.mode & 0o170000) === 0o040000 && (stat.mode & 0o1000) !== 0;
  if ((stat.mode & 0o022) !== 0 && !stickyFolder) {
    return `${path} can be written by its group or others`;
  }
  return undefined;
}

/** Why a file an administrator should own cannot be trusted, or undefined when it can: on macOS
 * and Linux, `changeableByOthers` with root (or the user reading it, a machine of their own) as
 * owner. Windows: ProgramData's ACLs decide. */
export function untrustedFile(
  file: string,
  stat: { mode: number; uid: number },
  platform: NodeJS.Platform,
  uid: number | undefined = process.getuid?.(),
): string | undefined {
  if (platform === "win32") return undefined;
  return changeableByOthers(file, stat, uid === undefined ? [0] : [0, uid]);
}

export interface ManagedLayer {
  file: string;
  settings: ManagedSettings;
  /** Under the user's file: settings the user may change. */
  base: { path: string; tree: PlainObject };
  /** Over the user's file. */
  override: OverrideLayer;
  /** Lists added to the user's. */
  additions: ListAddition[];
}

function take(tree: PlainObject, path: readonly string[]): unknown {
  let at: unknown = tree;
  for (const key of path.slice(0, -1)) {
    if (!isPlainObject(at)) return undefined;
    at = at[key];
  }
  if (!isPlainObject(at)) return undefined;
  const last = path.at(-1) as string;
  if (!(last in at)) return undefined;
  const value = at[last];
  delete at[last];
  return value;
}

function put(tree: PlainObject, path: readonly string[], value: unknown): void {
  let at = tree;
  for (const key of path.slice(0, -1)) {
    if (!isPlainObject(at[key])) at[key] = {};
    at = at[key] as PlainObject;
  }
  at[path.at(-1) as string] = value;
}

/** Split a managed config's text into what goes under, over and beside the user's own config.
 * Its CLI settings are checked with the user's (so an error names this file); `[managed]` here. */
export function managedLayer(file: string, text: string): ManagedLayer {
  const tree = parseConfigToml(file, text);
  const rawSettings = take(tree, ["managed"]);
  const parsed = managedSettingsSchema.safeParse(rawSettings ?? {});
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map(
        (issue) =>
          `managed${issue.path.length > 0 ? `.${issue.path.join(".")}` : ""}: ${issue.message} (in ${file})`,
      ),
    );
  }
  const over: PlainObject = {};
  for (const path of ENFORCED) {
    const value = take(tree, path);
    if (value !== undefined) put(over, path, value);
  }
  const additions: ListAddition[] = [];
  for (const path of ADDED) {
    const value = take(tree, path);
    if (value === undefined) continue;
    if (!Array.isArray(value))
      throw new ConfigError([`${path.join(".")}: must be a list (in ${file})`]);
    additions.push({ origin: file, list: path, items: value });
  }
  // The managed config names where sessions go: the user's own choice is left out whole, not
  // merged, so no key of theirs (a bucket url beside a managed [serverless] config) can choose.
  const modes = ["server", "serverless", "local"];
  const drop = modes.some((m) => m in over) ? modes : [];
  return {
    file,
    settings: parsed.data,
    base: { path: file, tree },
    override: { path: file, tree: over, drop },
    additions,
  };
}

/** The managed config at `file`, or undefined when there is none. Throws `ConfigError` for one
 * that cannot be read or trusted: every command then says why, and hooks capture nothing, as for
 * a user config that cannot be read. */
export function readManagedConfig(
  file: string,
  options: { fs?: ManagedFs; platform?: NodeJS.Platform; uid?: number } = {},
): ManagedLayer | undefined {
  const fs = options.fs ?? nodeManagedFs;
  const stat = fs.stat(file);
  if (stat === undefined) return undefined;
  const why = untrustedFile(
    file,
    stat,
    options.platform ?? process.platform,
    options.uid ?? process.getuid?.(),
  );
  if (why !== undefined) throw new ConfigError([`managed config not used: ${why}`]);
  let text: string;
  try {
    text = fs.readFile(file);
  } catch (err) {
    throw new ConfigError([`cannot read ${file}: ${err instanceof Error ? err.message : err}`]);
  }
  return managedLayer(file, text);
}
