import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { usernameOwner } from "@seshi/auth";
import { homeOf } from "../account/account";
import { writePrivateFile } from "../account/secrets";
import { SAMPLE_SESSION_ID } from "./sample";

export const LOCAL_SCHEMA = "seshi/local/1";
export const LOCAL_SCHEMA_V2 = "seshi/local/2";
export const DEFAULT_LOCAL_OWNER = "local";
export const DEFAULT_LOCAL_PORT = 7300;
export const DEFAULT_LOCAL_INSTANCE = "default";

const INSTANCE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidInstanceName(name: string): boolean {
  return INSTANCE_NAME_RE.test(name);
}

/** Environment variables stripped from the parent env when running inside the local sandbox. */
const STRIPPED_AGENT_ENV = new Set([
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "COPILOT_HOME",
  "CURSOR_CONFIG_DIR",
  "GROK_HOME",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DATA_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "DEVIN_SESSIONS_DIR",
  "OPENCODE_DB",
]);

export interface SandboxLayout {
  root: string;
  bucket: string;
  bucketUrl: string;
  samples: string;
  sampleFile: string;
  home: string;
  configHome: string;
  stateHome: string;
  cacheHome: string;
  exportsDir: string;
  metaFile: string;
  lockFile: string;
  runtimeFile: string;
  credentialsFile: string;
  serverConfig: string;
  logFile: string;
}

export interface LocalMeta {
  schema: typeof LOCAL_SCHEMA | typeof LOCAL_SCHEMA_V2;
  created_at: string;
  seshi_version: string;
  owner: string;
  sample_session_id: string;
  sample_seeded: boolean;
  port?: number;
}

export interface LocalCredentials {
  owner: string;
  api_token: string;
  otlp_token: string;
  ui_token: string;
}

export interface LocalRuntimeInfo {
  pid: number;
  instance_id: string;
  port: number;
  started_at: string;
  ephemeral: boolean;
  api_url: string;
  ui_url: string;
  otlp_url: string;
  log_file: string;
}

export interface LockInfo {
  pid: number;
  instance_id: string;
  started_at: string;
  port?: number;
}

export interface InstanceLock {
  readonly path: string;
  readonly instanceId: string;
  updatePort(port: number): void;
  release(): void;
}

/** Tracks locks currently held by this process (for concurrent in-process calls in tests). */
const ACTIVE_LOCKS = new Map<string, string>();

export function localDataDir(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  home: string = homeOf(env),
  instance?: string,
): string {
  const joinPath = platform === "win32" ? win32.join : posix.join;
  const base =
    platform === "win32"
      ? env.LOCALAPPDATA || win32.join(home, "AppData", "Local")
      : env.XDG_DATA_HOME || posix.join(home, ".local", "share");
  if (instance && instance !== DEFAULT_LOCAL_INSTANCE) {
    return joinPath(base, "seshi", "local-instances", instance);
  }
  return joinPath(base, "seshi", "local");
}

export function resolveSandboxRoot(
  env: Record<string, string | undefined>,
  options: { dir?: string; instance?: string } = {},
): string {
  if (options.dir !== undefined) return resolve(options.dir);
  if (options.instance !== undefined) {
    if (!isValidInstanceName(options.instance)) {
      throw new Error(
        `invalid instance name ${JSON.stringify(options.instance)}: use 1-64 lowercase letters, digits, ".", "_", or "-"`,
      );
    }
    return resolve(localDataDir(env, process.platform, homeOf(env), options.instance));
  }
  const envDir = env.SESHI_LOCAL_DIR?.trim();
  if (envDir) return resolve(envDir);
  const envInstance = env.SESHI_LOCAL_INSTANCE?.trim();
  if (envInstance) {
    if (!isValidInstanceName(envInstance)) {
      throw new Error(
        `invalid SESHI_LOCAL_INSTANCE ${JSON.stringify(envInstance)}: use 1-64 lowercase letters, digits, ".", "_", or "-"`,
      );
    }
    return resolve(localDataDir(env, process.platform, homeOf(env), envInstance));
  }
  return resolve(localDataDir(env));
}

/** Dedicated durable local store for real agent capture (`~/.local/share/seshi/store`), kept
 * strictly separate from the `local` demo sandbox. */
export function defaultRealStoreDir(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  home: string = homeOf(env),
): string {
  if (platform === "win32") {
    const base = env.LOCALAPPDATA || win32.join(home, "AppData", "Local");
    return win32.join(base, "seshi", "store");
  }
  const base = env.XDG_DATA_HOME || posix.join(home, ".local", "share");
  return posix.join(base, "seshi", "store");
}

export function sandboxLayout(dir: string): SandboxLayout {
  const root = resolve(dir);
  const bucket = join(root, "bucket");
  const samples = join(root, "samples");
  return {
    root,
    bucket,
    bucketUrl: pathToFileURL(bucket).href.replace(/\/+$/, ""),
    samples,
    sampleFile: join(samples, `${SAMPLE_SESSION_ID}.jsonl`),
    home: join(root, "home"),
    configHome: join(root, "config"),
    stateHome: join(root, "state"),
    cacheHome: join(root, "cache"),
    exportsDir: join(root, "exports"),
    metaFile: join(root, "local.json"),
    lockFile: join(root, "run.lock"),
    runtimeFile: join(root, "runtime.json"),
    credentialsFile: join(root, "local-credentials.json"),
    serverConfig: join(root, "seshi.toml"),
    logFile: join(root, "server.log"),
  };
}

function isPathWithin(target: string, root: string): boolean {
  const rel = relative(root, target);
  return (
    rel === "" ||
    (rel !== ".." &&
      !rel.startsWith(`..${sep}`) &&
      !(sep === "\\" && rel.startsWith("../")) &&
      !isAbsolute(rel))
  );
}

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/** `path` with symlinks resolved in its longest existing prefix, so a path that does not exist
 * yet still compares by where it would be created. */
function canonicalPath(path: string): string {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...rest);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

/** Whether `path` is `root` or inside it, either as written or once symlinks are resolved. */
export function pathWithin(path: string, root: string): boolean {
  return (
    isPathWithin(resolve(path), resolve(root)) ||
    isPathWithin(canonicalPath(path), canonicalPath(root))
  );
}

export function samePath(a: string, b: string): boolean {
  return pathWithin(a, b) && pathWithin(b, a);
}

const REMOTE_STORE = /^(s3|r2|az|gs):\/\//;

/** The folder a store URL names when the store is a local folder, resolved the way `FsStore`
 * does (a `file://` URL or a bare absolute path); undefined for a remote bucket. Throws when the
 * location cannot be resolved, so callers fail closed. */
export function localStoreDir(url: string): string | undefined {
  if (url.startsWith("file://")) return resolve(fileURLToPath(url));
  if (REMOTE_STORE.test(url)) return undefined;
  if (url.startsWith("/") || isAbsolute(url)) return resolve(url);
  throw new Error(`cannot resolve the store location '${url}'`);
}

/** Root entries that are hard-linked for a moment while a lock is published or replaced. */
function isTransientLockEntry(dir: string, root: string, name: string): boolean {
  if (dir === root && (name === "run.lock" || name.startsWith(".run.lock."))) return true;
  return name.endsWith(".~lock") || /\.~lock\.[0-9a-f]+\.tmp$/.test(name);
}

/** Verify that `layout.root` is a real directory and that every existing entry inside it
 * (including nested paths like `cache/seshi/search`) is a directory that resolves inside the
 * canonical sandbox root or a regular file that is not hard-linked elsewhere: no symlinks,
 * junctions, FIFOs, sockets or devices. */
export function assertSandboxPathsSafe(layout: SandboxLayout): void {
  if (!existsSync(layout.root)) return;
  const rootStat = lstatSync(layout.root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`${layout.root} must be a real directory (not a symlink or file)`);
  }
  const canonRoot = realpathSync(layout.root);
  const stack: string[] = [canonRoot];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`refusing to write through symlink inside sandbox: ${full}`);
      }
      if (st.isDirectory()) {
        // `dir` is already canonical and `st` is not a symlink, so on POSIX a plain child
        // directory cannot resolve outside `canonRoot` (and calling `realpathSync` on POSIX
        // names containing `\` trips Bun 1.4.2's path normalizer). Still canonicalize on Windows
        // to catch junctions and volume mount points.
        if (process.platform === "win32") {
          const real = realpathSync(full);
          if (!isPathWithin(real, canonRoot)) {
            throw new Error(`sandbox path ${full} resolves outside ${canonRoot}`);
          }
        }
        stack.push(full);
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`refusing to use ${full}: not a regular file or directory`);
      }
      if (st.nlink > 1 && !isTransientLockEntry(dir, canonRoot, name)) {
        throw new Error(
          `refusing to write ${full}: it is hard-linked to another file (${st.nlink} links)`,
        );
      }
    }
  }
}

export function assertSandboxLayoutSafe(layout: SandboxLayout): void {
  if (!existsSync(layout.root)) return;
  const rootStat = lstatSync(layout.root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`${layout.root} must be a real directory (not a symlink or file)`);
  }
  const canonRoot = realpathSync(layout.root);
  const checkRegular = (full: string): void => {
    const st = lstatOrUndefined(full);
    if (!st) return;
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to write through symlink inside sandbox: ${full}`);
    }
    if (!st.isFile()) {
      throw new Error(`refusing to use ${full}: not a regular file or directory`);
    }
    if (st.nlink > 1 && !isTransientLockEntry(dirname(full), canonRoot, basename(full))) {
      throw new Error(
        `refusing to write ${full}: it is hard-linked to another file (${st.nlink} links)`,
      );
    }
  };
  const walkSmallDir = (start: string): void => {
    const startSt = lstatOrUndefined(start);
    if (!startSt) return;
    if (startSt.isSymbolicLink() || !startSt.isDirectory()) {
      throw new Error(`refusing to use ${start}: expected a real directory`);
    }
    const stack: string[] = [start];
    while (stack.length > 0) {
      const dir = stack.pop() as string;
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) {
          throw new Error(`refusing to write through symlink inside sandbox: ${full}`);
        }
        if (st.isDirectory()) {
          if (process.platform === "win32") {
            const real = realpathSync(full);
            if (!isPathWithin(real, canonRoot)) {
              throw new Error(`sandbox path ${full} resolves outside ${canonRoot}`);
            }
          }
          stack.push(full);
          continue;
        }
        if (!st.isFile()) {
          throw new Error(`refusing to use ${full}: not a regular file or directory`);
        }
        if (st.nlink > 1 && !isTransientLockEntry(dir, canonRoot, name)) {
          throw new Error(
            `refusing to write ${full}: it is hard-linked to another file (${st.nlink} links)`,
          );
        }
      }
    }
  };

  for (const name of readdirSync(canonRoot)) {
    const full = join(canonRoot, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      throw new Error(`refusing to write through symlink inside sandbox: ${full}`);
    }
    if (name === "bucket") {
      if (!st.isDirectory()) throw new Error(`refusing to use ${full}: expected a directory`);
      checkRegular(join(full, "seshi.json"));
      continue;
    }
    if (st.isDirectory()) {
      walkSmallDir(full);
    } else if (!st.isFile()) {
      throw new Error(`refusing to use ${full}: not a regular file or directory`);
    } else if (st.nlink > 1 && !isTransientLockEntry(canonRoot, canonRoot, name)) {
      throw new Error(
        `refusing to write ${full}: it is hard-linked to another file (${st.nlink} links)`,
      );
    }
  }
}

/** Leftovers of an interrupted lock or `local.json` write, which never make a folder in use. */
function isStartupLeftover(name: string): boolean {
  return (
    name === "run.lock" ||
    name.startsWith(".run.lock.") ||
    /^run\.lock\..+\.tmp$/.test(name) ||
    /^local\.json\..+\.tmp$/.test(name) ||
    /^runtime\.json\..+\.tmp$/.test(name)
  );
}

/** Validate that `root` is safe to initialize or resume as a `seshi local` sandbox:
 * it must not exist yet, be empty (or contain only stale lock or interrupted-write leftovers), or
 * hold a valid `seshi/local/1` `local.json`. Unrelated non-empty directories are always refused. */
export function validateSandboxRootForStart(
  root: string,
): { ok: true; existingMeta?: LocalMeta } | { ok: false; reason: string } {
  const abs = resolve(root);
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(abs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true };
    return { ok: false, reason: (err as Error).message };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return {
      ok: false,
      reason: `${abs} is not a real directory; pass an empty --dir`,
    };
  }
  const entries = readdirSync(abs);
  if (entries.length === 0) return { ok: true };
  if (entries.every(isStartupLeftover)) return { ok: true };
  const metaPath = join(abs, "local.json");
  let metaStat: ReturnType<typeof lstatSync>;
  try {
    metaStat = lstatSync(metaPath);
  } catch {
    return {
      ok: false,
      reason: `${abs} already exists and is not a recognized seshi local sandbox (missing local.json); pass an empty --dir`,
    };
  }
  if (metaStat.isSymbolicLink() || !metaStat.isFile()) {
    return {
      ok: false,
      reason: `${metaPath} is not a regular file; refusing to use ${abs}`,
    };
  }
  try {
    const existingMeta = readLocalMeta(metaPath);
    if (!existingMeta) {
      return {
        ok: false,
        reason: `${abs} is not a recognized seshi local sandbox; pass an empty --dir`,
      };
    }
    return { ok: true, existingMeta };
  } catch (err) {
    return {
      ok: false,
      reason: `${abs} is not a recognized seshi local sandbox (${err instanceof Error ? err.message : String(err)}); pass an empty --dir`,
    };
  }
}

/** Create the sandbox's child folders. The root and its `local.json` come first (see
 * `startLocalInstance`), so an interrupted start is recognized and resumed. */
export function ensureSandboxDirs(layout: SandboxLayout): void {
  assertSandboxLayoutSafe(layout);
  for (const dir of [
    layout.home,
    layout.configHome,
    layout.stateHome,
    layout.cacheHome,
    layout.samples,
    layout.exportsDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  assertSandboxLayoutSafe(layout);
}

export function resolveLocalOwner(env: Record<string, string | undefined>): string {
  const raw = env.USER || env.USERNAME;
  if (raw) {
    const normalized = usernameOwner(raw);
    if (normalized) return normalized;
  }
  return DEFAULT_LOCAL_OWNER;
}

/** Build a strictly isolated environment for commands running inside the local sandbox:
 * strips all inherited `SESHI_*` settings and agent root overrides, points every XDG/Windows
 * user path inside `layout`, disables keychain prompts, and prevents background uploaders. */
export function sandboxEnv(
  parentEnv: Record<string, string | undefined>,
  layout: SandboxLayout,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    const upper = key.toUpperCase();
    if (upper.startsWith("SESHI_")) continue;
    if (STRIPPED_AGENT_ENV.has(upper)) continue;
    next[key] = value;
  }
  next.HOME = layout.home;
  next.USERPROFILE = layout.home;
  next.XDG_CONFIG_HOME = layout.configHome;
  next.XDG_STATE_HOME = layout.stateHome;
  next.XDG_CACHE_HOME = layout.cacheHome;
  next.XDG_DATA_HOME = layout.root;
  next.APPDATA = layout.configHome;
  next.LOCALAPPDATA = layout.stateHome;
  next.SESHI_KEYCHAIN = "false";
  next.SESHI_NO_UPLOADER = "1";
  next.SESHI_NO_SYSTEM_CONFIG = "1";
  next.SESHI_MANAGED_CONFIG = join(layout.configHome, "seshi", "no-managed.toml");
  return next;
}

/** `lstat` of `path`, undefined when it does not exist. */
function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export function readLocalMeta(path: string): LocalMeta | undefined {
  const st = lstatOrUndefined(path);
  if (!st) return undefined;
  if (!st.isFile()) throw new Error(`${path} is not a regular file`);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<LocalMeta>;
  if (
    (parsed.schema !== LOCAL_SCHEMA && parsed.schema !== LOCAL_SCHEMA_V2) ||
    typeof parsed.created_at !== "string" ||
    typeof parsed.owner !== "string" ||
    typeof parsed.sample_session_id !== "string"
  ) {
    throw new Error(`unrecognized local sandbox metadata in ${path}`);
  }
  return {
    schema: parsed.schema,
    created_at: parsed.created_at,
    seshi_version: typeof parsed.seshi_version === "string" ? parsed.seshi_version : "0.0.0",
    owner: parsed.owner,
    sample_session_id: parsed.sample_session_id,
    sample_seeded: parsed.sample_seeded === true,
    ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
  };
}

export function writeLocalMeta(path: string, meta: LocalMeta): void {
  writePrivateFile(path, `${JSON.stringify(meta, null, 2)}\n`);
}

export function readLocalCredentials(path: string): LocalCredentials | undefined {
  const st = lstatOrUndefined(path);
  if (!st?.isFile()) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LocalCredentials>;
    if (
      typeof parsed.owner !== "string" ||
      typeof parsed.api_token !== "string" ||
      typeof parsed.otlp_token !== "string" ||
      typeof parsed.ui_token !== "string"
    ) {
      return undefined;
    }
    return {
      owner: parsed.owner,
      api_token: parsed.api_token,
      otlp_token: parsed.otlp_token,
      ui_token: parsed.ui_token,
    };
  } catch {
    return undefined;
  }
}

export function writeLocalCredentials(path: string, creds: LocalCredentials): void {
  writePrivateFile(path, `${JSON.stringify(creds, null, 2)}\n`);
}

export function readRuntimeInfo(path: string): LocalRuntimeInfo | undefined {
  const st = lstatOrUndefined(path);
  if (!st?.isFile()) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LocalRuntimeInfo>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.instance_id !== "string" ||
      typeof parsed.port !== "number" ||
      typeof parsed.api_url !== "string" ||
      typeof parsed.ui_url !== "string" ||
      typeof parsed.otlp_url !== "string"
    ) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      instance_id: parsed.instance_id,
      port: parsed.port,
      started_at: typeof parsed.started_at === "string" ? parsed.started_at : "",
      ephemeral: parsed.ephemeral === true,
      api_url: parsed.api_url,
      ui_url: parsed.ui_url,
      otlp_url: parsed.otlp_url,
      log_file: typeof parsed.log_file === "string" ? parsed.log_file : "",
    };
  } catch {
    return undefined;
  }
}

export function writeRuntimeInfo(path: string, info: LocalRuntimeInfo): void {
  writePrivateFile(path, `${JSON.stringify(info, null, 2)}\n`);
}

export function clearRuntimeInfo(path: string, instanceId?: string): void {
  if (instanceId !== undefined) {
    const current = readRuntimeInfo(path);
    if (current && current.instance_id !== instanceId) return;
  }
  try {
    unlinkSync(path);
  } catch {}
}

export function activeRuntime(layout: SandboxLayout): LocalRuntimeInfo | undefined {
  const canon = canonicalDir(layout.root);
  const lock = readLockInfo(join(canon, "run.lock"));
  if (!lock || !isLockAlive(canon, lock)) return undefined;
  const rt = readRuntimeInfo(join(canon, "runtime.json"));
  if (!rt || rt.instance_id !== lock.instance_id) return undefined;
  return rt;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LockFileState {
  info?: LockInfo;
  ino: number;
  mtimeMs: number;
}

function parseLockInfo(path: string): LockInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LockInfo>;
    if (typeof parsed.pid !== "number" || typeof parsed.instance_id !== "string") return undefined;
    return {
      pid: parsed.pid,
      instance_id: parsed.instance_id,
      started_at: typeof parsed.started_at === "string" ? parsed.started_at : "",
      ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
    };
  } catch {
    return undefined;
  }
}

/** A lock file and the owner it names, undefined when it does not exist. Only a regular file is
 * ever opened, so a FIFO planted at the path cannot hang the read; anything else throws. */
function inspectLockFile(path: string): LockFileState | undefined {
  const st = lstatOrUndefined(path);
  if (!st) return undefined;
  if (!st.isFile()) throw new Error(`refusing to read ${path}: not a regular file`);
  const info = parseLockInfo(path);
  return { ...(info ? { info } : {}), ino: st.ino, mtimeMs: st.mtimeMs };
}

export function readLockInfo(path: string): LockInfo | undefined {
  try {
    return inspectLockFile(path)?.info;
  } catch {
    return undefined;
  }
}

/** How long a lock file may stay unreadable while its publisher finishes writing it. */
const UNREADABLE_GRACE_MS = 2000;

/** Whether the owner a lock file names is gone: its process is dead, or the file was never
 * readable and is older than the grace period. */
function isStale(state: LockFileState, alive: (info: LockInfo) => boolean): boolean {
  if (state.info) return !alive(state.info);
  return Date.now() - state.mtimeMs >= UNREADABLE_GRACE_MS;
}

/** Whether `path` is still the very file `seen` described (not replaced by a new owner's). */
function isSameLockFile(path: string, seen: LockFileState): boolean {
  const now = inspectLockFile(path);
  return (
    now !== undefined &&
    now.ino === seen.ino &&
    now.mtimeMs === seen.mtimeMs &&
    now.info?.instance_id === seen.info?.instance_id
  );
}

export class AlreadyRunningError extends Error {
  constructor(readonly info: LockInfo) {
    super(`already running (pid ${info.pid})`);
    this.name = "AlreadyRunningError";
  }
}

function tryPublishLockFile(
  dir: string,
  lockPath: string,
  payload: string,
  tmpTag: string,
): boolean {
  const tmpPath = join(dir, `.run.lock.${process.pid}.${tmpTag}`);
  writeFileSync(tmpPath, payload, { mode: 0o600 });
  try {
    linkSync(tmpPath, lockPath);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
      // Fallback for filesystems that disallow hard links.
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        try {
          writeFileSync(fd, payload, "utf8");
        } finally {
          closeSync(fd);
        }
        return true;
      } catch (openErr) {
        if ((openErr as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw openErr;
      }
    }
    throw err;
  } finally {
    try {
      unlinkSync(tmpPath);
    } catch {}
  }
}

function isLockAlive(canonical: string, existing: LockInfo): boolean {
  return existing.pid === process.pid
    ? ACTIVE_LOCKS.get(canonical) === existing.instance_id
    : isPidAlive(existing.pid);
}

const MAX_TAKEOVER_GENERATIONS = 16;

function staleLockKey(state: LockFileState): string {
  const id = state.info?.instance_id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return id ? `${state.ino}.${id}` : `${state.ino}.${Math.trunc(state.mtimeMs)}`;
}

/** Claim the first unused takeover slot `.run.lock.takeover.<key>.<gen>` for a specific stale
 * guard. Stale slots are never unlinked to be reused in place — contenders advance to the next
 * generation instead — so no process can ever unlink a live contender's takeover claim. */
function claimTakeoverSlot(
  dir: string,
  key: string,
  payload: string,
  instanceId: string,
  guardAlive: (info: LockInfo) => boolean,
): { slotPath: string; predecessors: Array<{ path: string; state: LockFileState }> } | undefined {
  const predecessors: Array<{ path: string; state: LockFileState }> = [];
  for (let gen = 0; gen < MAX_TAKEOVER_GENERATIONS; gen++) {
    const slotPath = join(dir, `.run.lock.takeover.${key}.${gen}`);
    const existing = inspectLockFile(slotPath);
    if (existing) {
      if (!isStale(existing, guardAlive)) return undefined;
      predecessors.push({ path: slotPath, state: existing });
      continue;
    }
    if (tryPublishLockFile(dir, slotPath, payload, `${instanceId}.takeover.${gen}`)) {
      return { slotPath, predecessors };
    }
    const raced = inspectLockFile(slotPath);
    if (!raced || !isStale(raced, guardAlive)) return undefined;
    predecessors.push({ path: slotPath, state: raced });
  }
  return undefined;
}

/** Take `.run.lock.recover`, which serializes stale-lock removal. It carries the same owner
 * payload as `run.lock`, so a guard left by a process that died is removed and taken again via
 * monotonic per-stale-guard takeover slots so contending processes can never unlink each other's
 * live claim or replacement guard. Returns its release, or undefined while another live process
 * holds it. */
function acquireRecoveryGuard(
  dir: string,
  payload: string,
  instanceId: string,
): (() => void) | undefined {
  const guardPath = join(dir, ".run.lock.recover");
  // Acquisition is synchronous, so a guard naming this process was left behind, never held.
  const guardAlive = (info: LockInfo) => info.pid !== process.pid && isPidAlive(info.pid);
  const releaseGuard = () => {
    if (readLockInfo(guardPath)?.instance_id !== instanceId) return;
    try {
      unlinkSync(guardPath);
    } catch {}
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryPublishLockFile(dir, guardPath, payload, `${instanceId}.recover`)) {
      return releaseGuard;
    }
    const held = inspectLockFile(guardPath);
    if (!held) continue;
    if (!isStale(held, guardAlive)) return undefined;

    const claim = claimTakeoverSlot(dir, staleLockKey(held), payload, instanceId, guardAlive);
    if (!claim) {
      if (!isSameLockFile(guardPath, held)) continue;
      return undefined;
    }

    try {
      if (!isSameLockFile(guardPath, held)) continue;
      try {
        unlinkSync(guardPath);
      } catch {}
      if (tryPublishLockFile(dir, guardPath, payload, `${instanceId}.recover`)) {
        return releaseGuard;
      }
    } finally {
      // Remove dead predecessor slots only after `held` is gone and while we still hold our live
      // generation slot, so no contender can reuse an earlier slot while `held` exists.
      if (!isSameLockFile(guardPath, held)) {
        for (const prev of claim.predecessors) {
          if (isSameLockFile(prev.path, prev.state)) {
            try {
              unlinkSync(prev.path);
            } catch {}
          }
        }
      }
      if (readLockInfo(claim.slotPath)?.instance_id === instanceId) {
        try {
          unlinkSync(claim.slotPath);
        } catch {}
      }
    }
  }
  return undefined;
}

/** Acquire an exclusive lock on the sandbox directory by publishing complete lock ownership
 * atomically via `linkSync` (so `run.lock` is never observed empty). A stale lock from a dead
 * process is removed only while holding the recovery guard, after checking it is still the same
 * stale file; a live lock throws `AlreadyRunningError`. */
export function acquireInstanceLock(layout: SandboxLayout): InstanceLock {
  mkdirSync(layout.root, { recursive: true, mode: 0o700 });
  const key = canonicalDir(layout.root);
  const lockPath = join(key, "run.lock");
  const instanceId = randomBytes(16).toString("hex");
  const info: LockInfo = {
    pid: process.pid,
    instance_id: instanceId,
    started_at: new Date().toISOString(),
  };
  const payload = `${JSON.stringify(info)}\n`;
  const alive = (owner: LockInfo) => isLockAlive(key, owner);

  for (let attempt = 0; attempt < 3; attempt++) {
    if (tryPublishLockFile(key, lockPath, payload, instanceId)) {
      ACTIVE_LOCKS.set(key, instanceId);
      let released = false;
      return {
        path: lockPath,
        instanceId,
        updatePort(port: number) {
          if (released) return;
          const current = readLockInfo(lockPath);
          if (current?.instance_id !== instanceId) return;
          const tmp = join(key, `.run.lock.tmp.${instanceId}`);
          try {
            writeFileSync(tmp, `${JSON.stringify({ ...info, port })}\n`, { mode: 0o600 });
            renameSync(tmp, lockPath);
          } catch {
            try {
              unlinkSync(tmp);
            } catch {}
          }
        },
        release() {
          if (released) return;
          released = true;
          if (ACTIVE_LOCKS.get(key) === instanceId) ACTIVE_LOCKS.delete(key);
          clearRuntimeInfo(join(key, "runtime.json"), instanceId);
          const current = readLockInfo(lockPath);
          if (current?.instance_id === instanceId) {
            try {
              unlinkSync(lockPath);
            } catch {}
          }
        },
      };
    }

    const seen = inspectLockFile(lockPath);
    if (!seen) continue;
    if (!isStale(seen, alive)) {
      throw new AlreadyRunningError(
        seen.info ?? { pid: 0, instance_id: "pending", started_at: new Date().toISOString() },
      );
    }

    const releaseGuard = acquireRecoveryGuard(key, payload, instanceId);
    if (!releaseGuard) {
      throw new Error(`another seshi local is recovering the lock in ${layout.root}; try again`);
    }
    try {
      if (isSameLockFile(lockPath, seen)) {
        try {
          unlinkSync(lockPath);
        } catch {}
      }
    } finally {
      releaseGuard();
    }
  }

  const existing = readLockInfo(lockPath);
  if (existing && alive(existing)) throw new AlreadyRunningError(existing);
  throw new Error(`could not acquire lock in ${layout.root}`);
}

export interface ProtectedPath {
  /** What the path is, as said in messages: "CLI config", "store". */
  label: string;
  path: string;
}

export type ResetValidation =
  | { ok: true; exists: false }
  | { ok: true; exists: true; canonical: string; meta: LocalMeta }
  | { ok: false; reason: "not_sandbox" | "running" | "in_use_by_config"; message: string };

/** Validate that `dir` is safe to wipe: must be a recognized `seshi/local/1` sandbox (not a
 * symlink), not currently running, and contain none of `protectedPaths` (the real profile's
 * config, capture state and store), compared both as written and with symlinks resolved. */
export function validateResetTarget(
  dir: string,
  protectedPaths: readonly ProtectedPath[] = [],
  options: { ignoreLockId?: string } = {},
): ResetValidation {
  const root = resolve(dir);
  if (!existsSync(root)) return { ok: true, exists: false };

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(root);
  } catch {
    return { ok: true, exists: false };
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return {
      ok: false,
      reason: "not_sandbox",
      message: `${root} is not a seshi local sandbox directory`,
    };
  }

  const canonical = canonicalDir(root);
  const metaPath = join(canonical, "local.json");
  let metaStat: ReturnType<typeof lstatSync>;
  try {
    metaStat = lstatSync(metaPath);
  } catch {
    return {
      ok: false,
      reason: "not_sandbox",
      message: `${root} does not look like a seshi local sandbox (missing local.json); refusing to delete`,
    };
  }
  if (metaStat.isSymbolicLink() || !metaStat.isFile()) {
    return {
      ok: false,
      reason: "not_sandbox",
      message: `${root} is not a recognized seshi local sandbox (invalid local.json); refusing to delete`,
    };
  }

  let meta: LocalMeta | undefined;
  try {
    meta = readLocalMeta(metaPath);
  } catch {
    return {
      ok: false,
      reason: "not_sandbox",
      message: `${root} is not a recognized seshi local sandbox (invalid local.json); refusing to delete`,
    };
  }
  if (!meta) {
    return {
      ok: false,
      reason: "not_sandbox",
      message: `${root} does not look like a seshi local sandbox (missing local.json); refusing to delete`,
    };
  }

  const lock = readLockInfo(join(canonical, "run.lock"));
  if (lock && lock.instance_id !== options.ignoreLockId && isLockAlive(canonical, lock)) {
    return {
      ok: false,
      reason: "running",
      message: `seshi local is currently running for ${root} (pid ${lock.pid}); stop it with Ctrl-C first`,
    };
  }

  for (const { label, path } of protectedPaths) {
    if (pathWithin(path, root) || pathWithin(path, canonical)) {
      return {
        ok: false,
        reason: "in_use_by_config",
        message: `your real ${label} (${path}) is inside ${root}; refusing to delete active data`,
      };
    }
  }

  return { ok: true, exists: true, canonical, meta };
}

export function deleteSandboxDir(canonical: string): void {
  rmSync(canonical, { recursive: true, force: true });
}
