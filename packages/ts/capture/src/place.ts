import { accessSync, type BigIntStats, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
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
import { repoLabel } from "@seshi/kit";
import {
  GIT_CONFIG_MAX_BYTES,
  REPO_FILE_MAX_BYTES,
  readUntrustedRepoFile,
  tryRealpath,
} from "./files";
import { type GitConfigEntry, gitConfig } from "./git-config";
import {
  type CheckoutFolder,
  type DecideInput,
  normalizeRemote,
  type PathRule,
  type Place,
  type RepoConfig,
  within,
} from "./rules";
import {
  aboveOf,
  agreesWithKept,
  type CaptureState,
  denialStands,
  keptPlaces,
  otherFolders,
  placeKey,
  type SessionState,
} from "./state";

export const REPO_CONFIG = join(".seshi", "config.toml");

function kind(path: string): "dir" | "file" | undefined {
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? "dir" : stat.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

function repoFile(
  path: string,
  name: string,
  max = REPO_FILE_MAX_BYTES,
): { text?: string; invalid?: string } {
  const read = readUntrustedRepoFile(path, max);
  if ("text" in read) return { text: read.text };
  if ("invalid" in read) return { invalid: `${name} ${read.invalid}` };
  return {};
}

/** The repository `folder` is in: its root and its git folders (`.git`, or the folder a
 * worktree's `.git` file points at, and the shared one it names in `commondir`). `invalid`
 * says why a git file it had to read cannot be trusted (not a regular file, too large). */
export function findRepo(
  folder: string,
): { root: string; gitDir: string; commonDir: string; invalid?: string } | undefined {
  let at = resolve(folder);
  for (;;) {
    const dotGit = join(at, ".git");
    const found = kind(dotGit);
    if (found === "dir") return { root: at, gitDir: dotGit, commonDir: dotGit };
    if (found === "file") {
      const file = repoFile(dotGit, "the .git file");
      if (file.invalid !== undefined) {
        return { root: at, gitDir: dotGit, commonDir: dotGit, invalid: file.invalid };
      }
      const pointer = /^gitdir:\s*(.+)$/m.exec(file.text ?? "")?.[1]?.trim();
      if (pointer) {
        const gitDir = isAbsolute(pointer) ? pointer : resolve(at, pointer);
        const common = repoFile(join(gitDir, "commondir"), "the worktree's commondir");
        if (common.invalid !== undefined) {
          return { root: at, gitDir, commonDir: gitDir, invalid: common.invalid };
        }
        const commonText = common.text?.trim();
        const commonDir = commonText ? resolve(gitDir, commonText) : gitDir;
        return { root: at, gitDir, commonDir };
      }
    }
    const parent = dirname(at);
    if (parent === at) return undefined;
    at = parent;
  }
}

/** The repository's name: the folder of its main checkout (`commonDir` is that checkout's
 * `.git`, also from a worktree of it), or of a bare repository without its `.git` suffix. */
export function repoName(root: string, commonDir: string): string {
  if (basename(commonDir) === ".git") return basename(dirname(commonDir));
  if (commonDir.endsWith(".git")) return basename(commonDir).slice(0, -".git".length);
  return basename(root);
}

type Remote = { name: string; url: string };

/** Each url of each remote a git config file names, normalized (`github.com/acme/app`), in file
 * order. `url.<base>.insteadOf` rewrites apply, from the user's git config files (`userConfigs`,
 * where they usually are) and this one, the longest prefix first, as in git. */
export function namedRemotes(configText: string, userConfigs: readonly string[] = []): Remote[] {
  return remotesIn(gitConfig(configText), () => userConfigs.flatMap((text) => gitConfig(text)))
    .remotes;
}

/** Remote urls times rewrites past which a config is refused rather than checked: real ones have
 * a few of each, and the check runs in every hook. */
const MAX_REWRITE_CHECKS = 1_000_000;

/** Characters the rewritten remote urls may come to, together, before a config is refused: a
 * rewrite can lengthen every url by its base. */
const MAX_REWRITTEN_CHARS = GIT_CONFIG_MAX_BYTES;

/** The remotes in `entries`, rewritten. git breaks a tie between equal prefixes by the order in
 * which their bases first list one, then by the order within a base. None, and why, when there
 * are too many to check. */
function remotesIn(
  entries: readonly GitConfigEntry[],
  user: () => readonly GitConfigEntry[],
): { remotes: Remote[]; invalid?: string } {
  const urls = entries.flatMap(({ section, subsection, key, value }) =>
    section === "remote" && subsection !== undefined && key === "url" && value
      ? [{ name: subsection, url: value }]
      : [],
  );
  if (urls.length === 0) return { remotes: [] };
  const bases = new Map<string, string[]>();
  for (const { section, subsection, key, value } of [...user(), ...entries]) {
    if (section !== "url" || subsection === undefined || key !== "insteadof") continue;
    if (value === undefined) continue;
    const prefixes = bases.get(subsection);
    if (prefixes) prefixes.push(value);
    else bases.set(subsection, [value]);
  }
  const rewrites = [...bases].flatMap(([base, prefixes]) => prefixes.map((p) => ({ base, p })));
  if (urls.length * rewrites.length > MAX_REWRITE_CHECKS) {
    return {
      remotes: [],
      invalid: `git's config has too many remotes and url rewrites to check (${urls.length} × ${rewrites.length})`,
    };
  }
  const chosen = urls.map(({ name, url }) => {
    // An empty prefix matches every url, and loses to any longer one.
    let best: { base: string; p: string } | undefined;
    for (const r of rewrites) {
      if (url.startsWith(r.p) && (!best || r.p.length > best.p.length)) best = r;
    }
    return { name, url, best };
  });
  // Counted before any url is built.
  let chars = 0;
  for (const { url, best } of chosen) {
    chars += best ? best.base.length + url.length - best.p.length : url.length;
  }
  if (chars > MAX_REWRITTEN_CHARS) {
    return {
      remotes: [],
      invalid: `git's config rewrites its remote urls to more than ${MAX_REWRITTEN_CHARS} characters`,
    };
  }
  const remotes = chosen.map(({ name, url, best }) => ({
    name,
    url: normalizeRemote(best ? best.base + url.slice(best.p.length) : url),
  }));
  return { remotes };
}

/** Whether a user config file that fails with `code` is skipped: one that is missing, as git skips
 * it. git also skips one it can't read (EACCES), but seshi refuses that one: the hook may not be
 * able to read what the user's own git does, and its rewrites can name the repo another way. */
export function skipsUserConfig(code: string | undefined): boolean {
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The user's git config files, as git finds them: `GIT_CONFIG_GLOBAL`, none when it is set
 * empty, else `$XDG_CONFIG_HOME/git/config` and `~/.gitconfig`. Not the files they include, nor
 * the system config. A missing one is skipped; `invalid` names any other that can't be read
 * safely: its rewrites would be missed. */
export function userGitConfigs(
  env = process.env,
  home = homedir(),
): { texts: string[]; invalid?: string } {
  const global = env.GIT_CONFIG_GLOBAL;
  const files =
    global !== undefined
      ? global === ""
        ? []
        : [global]
      : [
          join(env.XDG_CONFIG_HOME || join(home, ".config"), "git", "config"),
          join(home, ".gitconfig"),
        ];
  const texts: string[] = [];
  let invalid: string | undefined;
  for (const file of files) {
    try {
      accessSync(file, constants.R_OK);
    } catch (err) {
      if (skipsUserConfig((err as NodeJS.ErrnoException).code)) continue;
    }
    const read = repoFile(file, `your git config ${file}`, GIT_CONFIG_MAX_BYTES);
    if (read.text !== undefined) texts.push(read.text);
    invalid ??= read.invalid;
  }
  return { texts, ...(invalid !== undefined ? { invalid } : {}) };
}

const urlsOf = (remotes: readonly Remote[]) => [...new Set(remotes.map((r) => r.url))];

/** `origin`, else the first remote; none when it is a folder on this machine (`repoLabel`). */
const mainRemote = (remotes: readonly Remote[]) =>
  repoLabel((remotes.find((r) => r.name === "origin") ?? remotes[0])?.url);

/** The remotes a git config file names, normalized (`github.com/acme/app`). */
export function gitRemotes(configText: string, userConfigs: readonly string[] = []): string[] {
  return urlsOf(namedRemotes(configText, userConfigs));
}

/** The repository's remote, as the session's `repo`. */
export function repoRemote(
  configText: string,
  userConfigs: readonly string[] = [],
): string | undefined {
  return mainRemote(namedRemotes(configText, userConfigs));
}

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The commit `HEAD` names, read from the git folders without running git: a detached `HEAD` is
 * the sha itself; a branch is its loose ref file (in the worktree's own folder, then the shared
 * one), else its line in `packed-refs`. A ref that names another ref is followed a few steps. */
export function headCommit(
  gitDir: string,
  commonDir: string,
  headText: string | undefined,
): string | undefined {
  let text = headText?.trim();
  for (let step = 0; step < 5 && text; step++) {
    if (SHA.test(text)) return text;
    const ref = /^ref:\s*(refs\/\S+)$/.exec(text)?.[1];
    if (!ref || ref.split("/").some((part) => part === ".." || part === "")) return undefined;
    text = undefined;
    for (const dir of new Set([gitDir, commonDir])) {
      const loose = repoFile(join(dir, ref), "a git ref").text?.trim();
      if (loose) {
        text = loose;
        break;
      }
    }
    text ??= packedRef(commonDir, ref);
  }
  return text !== undefined && SHA.test(text) ? text : undefined;
}

/** The commit `HEAD` names in the repository `cwd` is in; none outside one, or when git's files
 * cannot be trusted. Not part of `placeOf`, which every rule decision calls: it may read
 * `packed-refs`, so only the hook that captures a session and the uploader read it. */
export function headCommitAt(cwd: string | undefined): string | undefined {
  if (cwd === undefined || cwd === "") return undefined;
  let folder = cwd;
  try {
    folder = realpathSync(cwd);
  } catch {}
  const repo = findRepo(folder);
  if (!repo || repo.invalid !== undefined) return undefined;
  const head = repoFile(join(repo.gitDir, "HEAD"), "git's HEAD");
  if (head.invalid !== undefined) return undefined;
  return headCommit(repo.gitDir, repo.commonDir, head.text);
}

function packedRef(commonDir: string, ref: string): string | undefined {
  const packed = repoFile(
    join(commonDir, "packed-refs"),
    "git's packed-refs",
    GIT_CONFIG_MAX_BYTES,
  );
  for (const line of (packed.text ?? "").split("\n")) {
    const [sha, name] = line.trim().split(/\s+/);
    if (name === ref && sha && SHA.test(sha)) return sha;
  }
  return undefined;
}

/** `folder` relative to the repository's `root`, `/`-separated; undefined at the root, or for a
 * folder outside it. */
export function pathInRepo(root: string, folder: string): string | undefined {
  const rel = relative(root, folder);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

/** The branch `HEAD` names; undefined when detached. */
export function headBranch(headText: string | undefined): string | undefined {
  return /^ref:\s*refs\/heads\/(.+)$/m.exec(headText ?? "")?.[1]?.trim();
}

/** A repo's `.seshi/config.toml`: `capture = false` turns capture off for everyone who works in
 * the repo; `visibility = "owner"` keeps its sessions private (X5.10); `[labels]` gives its
 * sessions labels, plain strings only, which the CLI config's win over. A label that is not a
 * string is left out (and said), never read from the environment: a cloned repo must not copy
 * your variables into a label. A repo can only narrow:
 * `visibility = "org"` is accepted but never sent, so it cannot make anyone's sessions wider
 * than their token's default (the uploader's `details`). Unknown keys are left
 * for other tools; a value of the wrong type makes the file unreadable, which turns capture off
 * there (fail closed). */
export function parseRepoConfig(text: string | undefined): RepoConfig {
  if (text === undefined) return {};
  let parsed: Record<string, unknown>;
  try {
    parsed = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (err) {
    return { invalid: (err as Error).message };
  }
  const config: RepoConfig = {};
  if (parsed.capture !== undefined) {
    if (typeof parsed.capture !== "boolean") return { invalid: "capture must be true or false" };
    config.capture = parsed.capture;
  }
  if (parsed.visibility !== undefined) {
    if (parsed.visibility !== "org" && parsed.visibility !== "owner") {
      return { invalid: 'visibility must be "org" or "owner"' };
    }
    config.visibility = parsed.visibility;
  }
  if (parsed.labels !== undefined) {
    const labels = parsed.labels;
    if (typeof labels !== "object" || labels === null || Array.isArray(labels)) {
      config.labelProblems = ["[labels] must be a table"];
    } else {
      const kept: Record<string, string> = {};
      const problems: string[] = [];
      for (const [key, value] of Object.entries(labels)) {
        if (typeof value === "string") kept[key] = value;
        else problems.push(`label '${key}' must be a string (a repo cannot read the environment)`);
      }
      if (Object.keys(kept).length > 0) config.labels = kept;
      if (problems.length > 0) config.labelProblems = problems;
    }
  }
  return config;
}

/** The main checkout of a worktree that lives outside it, links resolved: the folder its shared
 * `.git` is in, or a submodule's, which its git folder names in `core.worktree`. None for a
 * checkout, a worktree inside its checkout (it already has the checkout's rules), a bare repo, or
 * a git folder kept elsewhere. */
function checkoutOutside(
  repo: { root: string; gitDir: string; commonDir: string },
  configs: GitConfigs,
): { checkout?: string; invalid?: string } {
  if (repo.commonDir === repo.gitDir) return {};
  const config = gitConfigOf(configs, repo.commonDir);
  const { core, invalid } =
    config.invalid !== undefined
      ? { core: new Map(), invalid: config.invalid }
      : coreSettings(repo.commonDir, entriesOf(config));
  // It may be another repo's, one this folder is nested in: say which.
  if (invalid !== undefined) return { invalid: `${invalid} (in ${repo.commonDir})` };
  if (isTrue(core, "bare")) return {};
  const worktree = core.get("worktree");
  const main =
    typeof worktree === "string"
      ? resolve(repo.commonDir, worktree)
      : basename(repo.commonDir) === ".git"
        ? dirname(repo.commonDir)
        : undefined;
  if (main === undefined) return {};
  const checkout = tryRealpath(main) ?? main;
  const root = tryRealpath(repo.root) ?? repo.root;
  return within(root, checkout, process.platform) ? {} : { checkout };
}

/** A git folder's config as `placeOf` has read it, and its settings once it has parsed them. */
type GitConfigFile = { text?: string; invalid?: string; entries?: GitConfigEntry[] };

/** Each git folder's config, so `placeOf` reads and parses each once. */
type GitConfigs = Map<string, GitConfigFile>;

function entriesOf(config: GitConfigFile): GitConfigEntry[] {
  config.entries ??= gitConfig(config.text ?? "");
  return config.entries;
}

function gitConfigOf(configs: GitConfigs, gitDir: string): GitConfigFile {
  let config = configs.get(gitDir);
  if (config === undefined) {
    config = repoFile(join(gitDir, "config"), "git's config", GIT_CONFIG_MAX_BYTES);
    configs.set(gitDir, config);
  }
  return config;
}

/** The `[core]` settings of a git folder's config (`shared`), each the last one written, a key
 * with no `=` as null. With `extensions.worktreeConfig` on, its `config.worktree` counts too:
 * git's docs move `core.worktree` and `core.bare` there. */
function coreSettings(
  gitDir: string,
  shared: readonly GitConfigEntry[],
): { core: Map<string, string | null>; invalid?: string } {
  const extensions = new Map(
    shared.flatMap((e) =>
      e.section === "extensions" && e.subsection === undefined ? [[e.key, e.value ?? null]] : [],
    ),
  );
  const own = isTrue(extensions, "worktreeconfig")
    ? repoFile(join(gitDir, "config.worktree"), "git's config.worktree", GIT_CONFIG_MAX_BYTES)
    : {};
  const entries = [...shared, ...gitConfig(own.text ?? "")];
  const core = entries.filter((e) => e.section === "core" && e.subsection === undefined);
  return {
    core: new Map(core.map((e) => [e.key, e.value ?? null])),
    ...(own.invalid !== undefined ? { invalid: own.invalid } : {}),
  };
}

/** Whether `settings` sets `key` to a true git boolean: written without `=`, or as one of git's
 * true words. */
function isTrue(settings: Map<string, string | null>, key: string): boolean {
  const value = settings.get(key);
  if (value === null) return true;
  if (value === undefined) return false;
  if (/^(true|yes|on)$/i.test(value)) return true;
  // A number is true unless it is 0, in any base git reads (`0x10`, `010`) and with a unit (`1k`).
  const number = /^[+-]?(0x[0-9a-f]+|[0-9]+)[kmg]?$/i.exec(value)?.[1];
  return number !== undefined && /[1-9a-f]/i.test(number.replace(/^0x/i, ""));
}

/** `checkout`'s subfolder `path` (`/`-separated), joined for `platform`: a drive or share root
 * (`D:\\`) already ends in a separator. */
export function inFolder(checkout: string, path: string | undefined, platform: NodeJS.Platform) {
  if (!path) return checkout;
  return platform === "win32" ? win32.join(checkout, path) : posix.join(checkout, path);
}

/** What `gitFolderId` reads of a file. */
export type FileStamp = Pick<BigIntStats, "ino" | "birthtimeNs" | "ctimeNs" | "mtimeNs">;

function stampOf(path: string): FileStamp | undefined {
  try {
    return statSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

/** Identity on disk of a repo's shared git folder, so another repo cloned at the same path doesn't
 * match: its inode, and the inode and birth time of its `description`, which git writes once, when
 * it makes the folder. Where the system keeps no birth time (no `statx`: Bun and libuv give 0, or
 * the ctime), that file's mtime stands in: no git command moves it, nor does a chmod, chown or an
 * overlay's copy-up, which move its ctime. A real birth time equal to the ctime is its mtime too.
 * Not the folder's device, which can change for the same folder (containers, network mounts, WSL).
 * Without that file, the folder's own birth time. */
export function gitFolderId(
  commonDir: string,
  stat: (path: string) => FileStamp | undefined = stampOf,
): string | undefined {
  const folder = stat(commonDir);
  if (folder === undefined) return undefined;
  const made = stat(join(commonDir, "description"));
  if (made !== undefined) {
    const born =
      made.birthtimeNs && made.birthtimeNs !== made.ctimeNs ? made.birthtimeNs : made.mtimeNs;
    return `${folder.ino}:${made.ino}:${born}`;
  }
  return folder.birthtimeNs ? `${folder.ino}:${folder.birthtimeNs}` : `${folder.ino}`;
}

/** `path` with its existing part's links resolved and the rest appended, so a folder only the
 * worktree's branch has still lands under the checkout's link. */
function realAsFarAsItGoes(path: string): string | undefined {
  const rest: string[] = [];
  for (let at = path; ; ) {
    const real = tryRealpath(at);
    if (real !== undefined) return rest.length > 0 ? join(real, ...rest.reverse()) : real;
    const parent = dirname(at);
    if (parent === at) return undefined;
    rest.push(basename(at));
    at = parent;
  }
}

/** The same folder in each main checkout of a worktree it is in, nearest first, through submodules
 * and nested worktrees. A folder reached through a link is mapped by both its names, also when
 * the link leaves the worktree, and each is resolved again by the checkout's own links. */
function inMainCheckouts(
  cwd: string,
  real: string | undefined,
  repo: ReturnType<typeof findRepo>,
  configs: GitConfigs,
): { folders: CheckoutFolder[]; invalid?: string } {
  const found = new Map<string, CheckoutFolder>();
  let invalid: string | undefined;
  const platform = process.platform;
  for (const start of real === undefined ? [repo] : [repo, findRepo(cwd)]) {
    for (let at = start; at !== undefined; ) {
      const outside = checkoutOutside(at, configs);
      invalid ??= outside.invalid;
      const checkout = outside.checkout;
      const root = at.root;
      const worktree = tryRealpath(root) ?? root;
      for (const folder of checkout === undefined ? [] : [cwd, real]) {
        if (checkout === undefined || folder === undefined || !within(folder, root, platform)) {
          continue;
        }
        const there = inFolder(checkout, pathInRepo(root, folder), platform);
        const resolved = realAsFarAsItGoes(there);
        const mirror: CheckoutFolder = {
          checkout,
          worktree,
          cwd: there,
          ...(resolved !== undefined && resolved !== there ? { real: resolved } : {}),
        };
        found.set(JSON.stringify(mirror), mirror);
      }
      const parent = dirname(root);
      at = parent === root ? undefined : findRepo(parent);
    }
  }
  return { folders: [...found.values()], ...(invalid !== undefined ? { invalid } : {}) };
}

/** Where `cwd` is: its repo, the repo's rules, remotes and branch. `cwd` undefined gives a place
 * the rules refuse (unknown). */
export function placeOf(cwd: string | undefined): Place {
  if (cwd === undefined || cwd === "") return {};
  const place: Place = { cwd };
  try {
    const real = realpathSync(cwd);
    if (real !== cwd) place.real = real;
  } catch {}
  const repo = findRepo(place.real ?? cwd);
  const configs: GitConfigs = new Map();
  const mirrors = inMainCheckouts(cwd, place.real, repo, configs);
  if (mirrors.folders.length > 0) place.checkoutFolders = mirrors.folders;
  if (repo) {
    const id = gitFolderId(repo.commonDir);
    if (repo.invalid !== undefined) {
      place.repo = {
        root: repo.root,
        name: repoName(repo.root, repo.commonDir),
        config: { invalid: repo.invalid },
        remotes: [],
        ...(id ? { id } : {}),
      };
      return place;
    }
    const head = repoFile(join(repo.gitDir, "HEAD"), "git's HEAD");
    const config = repoFile(join(repo.root, REPO_CONFIG), REPO_CONFIG);
    const git = gitConfigOf(configs, repo.commonDir);
    // The user's git config is read only for a repo with remotes, which its rewrites change.
    let userInvalid: string | undefined;
    const read = remotesIn(entriesOf(git), () => {
      const user = userGitConfigs();
      userInvalid = user.invalid;
      return user.texts.flatMap((t) => gitConfig(t));
    });
    // A git file that says where this folder's checkout is, and cannot be trusted, as well.
    const invalid =
      config.invalid ??
      head.invalid ??
      git.invalid ??
      mirrors.invalid ??
      read.invalid ??
      userInvalid;
    const branch = headBranch(head.text);
    const remotes = read.remotes;
    const remote = mainRemote(remotes);
    const path = pathInRepo(repo.root, place.real ?? cwd);
    place.repo = {
      root: repo.root,
      name: repoName(repo.root, repo.commonDir),
      config: invalid !== undefined ? { invalid } : parseRepoConfig(config.text),
      remotes: urlsOf(remotes),
      ...(branch ? { branch } : {}),
      ...(remote ? { remote } : {}),
      ...(path ? { path } : {}),
      ...(id ? { id } : {}),
    };
  }
  return place;
}

/** `placeKey` of each folder in a repo or checkout, by folder: what a session records. */
export function placeKeys(
  places: readonly (readonly [string | undefined, Place])[],
): Record<string, string> | undefined {
  const keys: Record<string, string> = {};
  for (const [folder, place] of places) {
    const key = placeKey(place);
    if (folder !== undefined && key !== undefined) keys[folder] = key;
  }
  return Object.keys(keys).length > 0 ? keys : undefined;
}

/** The readings of `read` to record: none for a folder whose kept record (its own or a parent's)
 * names another repo, which would hold the session once the folder is back in that repo. */
export function readingsToKeep<T extends readonly [string | undefined, Place]>(
  kept: Record<string, string[]> | undefined,
  read: readonly T[],
): T[] {
  return read.filter(([f, now]) => agreesWithKept(kept, f, placeKey(now)));
}

/** A folder whose repo is no longer the one recorded for it; `now` is unset outside a repo. */
export interface Released {
  folder: string;
  was: string[];
  now?: string;
}

/** The first folder a repo's or folder's own rule kept `session` out in (`denied`) that reads
 * otherwise now, while that rule stands (`paths`, the `[[capture.paths]]` rules): a release leaves
 * it held. */
export function deniedWhere(
  session: SessionState,
  paths: readonly PathRule[] | undefined,
  nowOf: (folder: string) => string | undefined = (folder) => placeKey(placeOf(folder)),
): string | undefined {
  return Object.entries(session.denied ?? {}).find(([folder, denial]) =>
    denialStands(denial, nowOf(folder), paths),
  )?.[0];
}

/** Release `session`'s hold (`seshi capture resend --release`): each moved folder of its
 * conversation (parents and subagents) is recorded on all of them as it reads now, or forgotten
 * when in no repo. One excluded, or held where its own rule kept it out (`deniedWhere`), stays
 * held (`kept`), and so its subagents: released, it would be judged where it is now, which
 * neither the entry nor that rule may name. `others`: the rest of the conversation this
 * released. */
export function releaseHolds(
  state: CaptureState,
  session: SessionState,
  paths?: readonly PathRule[],
): { released: Released[]; kept: SessionState[]; others: SessionState[] } {
  const family = new Set<SessionState>([session, ...aboveOf(state, session.agent, session)]);
  for (let grew = true; grew; ) {
    grew = false;
    const ids = new Set([...family].map((s) => s.session_id));
    for (const other of Object.values(state.sessions)) {
      if (other.agent !== session.agent || family.has(other)) continue;
      if (other.parent_session_id !== undefined && ids.has(other.parent_session_id)) {
        family.add(other);
        grew = true;
      }
    }
  }
  const readings = new Map<string, string | undefined>();
  const nowOf = (folder: string) => {
    if (!readings.has(folder)) readings.set(folder, placeKey(placeOf(folder)));
    return readings.get(folder);
  };
  const held = (member: SessionState) =>
    Object.entries(keptPlaces(state, member.agent, member)).some(([folder, keys]) =>
      keys.some((k) => k !== nowOf(folder)),
    );
  const keptOut = (member: SessionState) =>
    member.excluded !== undefined || deniedWhere(member, paths, nowOf) !== undefined;
  const wereHeld = [...family].filter((member) => member !== session && held(member));
  const kept: SessionState[] = [];
  for (const member of family) {
    if (!keptOut(member)) continue;
    const stale = Object.entries(keptPlaces(state, member.agent, member)).flatMap(
      ([folder, keys]) => {
        const key = keys.find((k) => k !== nowOf(folder));
        return key === undefined ? [] : [[folder, key] as const];
      },
    );
    if (stale.length === 0) continue;
    kept.push(member);
    // Its parents' records are released below: a copy keeps every repo it was seen through,
    // so it stays held until each is back, even if its own folders come back first.
    member.places = { ...member.places, ...Object.fromEntries(stale) };
  }
  const was = new Map<string, Set<string>>();
  for (const member of family) {
    const places = member.places;
    if (!places || keptOut(member)) continue;
    for (const [folder, key] of Object.entries(places)) {
      const now = nowOf(folder);
      if (key === now) continue;
      was.set(folder, (was.get(folder) ?? new Set()).add(key));
      if (now !== undefined) places[folder] = now;
      else delete places[folder];
      // Its rule no longer holds it there (`deniedWhere`): accepted where it is now.
      delete member.denied?.[folder];
    }
    if (Object.keys(places).length === 0) delete member.places;
    if (member.denied && Object.keys(member.denied).length === 0) delete member.denied;
  }
  const released = [...was].map(([folder, keys]) => {
    const now = nowOf(folder);
    return { folder, was: [...keys], ...(now !== undefined ? { now } : {}) };
  });
  return { released, kept, others: wereHeld.filter((member) => !held(member)) };
}

/** A session's folders as they read now, for `decide`; `moved` is the first that no longer
 * matches its record. `read` holds the readings to record. */
export function placesFor(
  kept: Record<string, string[]> | undefined,
  folder: string | undefined,
  others: readonly string[] = [],
): Pick<DecideInput, "place" | "seen" | "moved"> & {
  read: (readonly [string | undefined, Place])[];
} {
  const named = [folder, ...others];
  const recorded = Object.keys(kept ?? {}).filter((f) => !named.includes(f));
  const read = [...named, ...recorded].map((f) => [f, placeOf(f)] as const);
  const [[, place] = [folder, {}], ...rest] = read;
  const moved = read.find(
    ([f, now]) => f !== undefined && (kept?.[f] ?? []).some((key) => key !== placeKey(now)),
  )?.[0];
  return {
    place,
    seen: rest.map(([, now]) => now),
    ...(moved !== undefined ? { moved } : {}),
    read: readingsToKeep(kept, read),
  };
}

/** `placesFor` a session judged in `folder`: by every other folder it and the sessions above it
 * were seen in (`otherFolders`), and what they recorded (`keptPlaces`). `parentId` names the
 * parent of a session not in the state yet; `folders`, other folders it is seen in now. */
export function sessionPlaces(
  state: CaptureState | undefined,
  agent: string,
  session: Pick<SessionState, "cwd" | "folders" | "places" | "parent_session_id"> | undefined,
  folder: string | undefined,
  opts: { parentId?: string | undefined; folders?: readonly string[] | undefined } = {},
): ReturnType<typeof placesFor> {
  const others = [
    ...otherFolders(state, agent, session, folder, opts.parentId),
    ...(opts.folders ?? []).filter((f) => f !== folder),
  ];
  return placesFor(keptPlaces(state, agent, session, opts.parentId), folder, others);
}
