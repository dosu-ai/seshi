import { realpathSync, statSync } from "node:fs";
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
import {
  type CheckoutFolder,
  type DecideInput,
  normalizeRemote,
  type Place,
  type RepoConfig,
  within,
} from "./rules";
import { type KeptPlace, readingKey } from "./state";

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

/** The remotes a git config file names, each as its name and its first url normalized
 * (`github.com/acme/app`), in the order the file names them. */
export function namedRemotes(configText: string): { name: string; url: string }[] {
  const remotes: { name: string; url: string }[] = [];
  let remote: string | undefined;
  for (const raw of configText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      remote = /^\[remote\s+"(.*)"\s*\]/.exec(line)?.[1];
      continue;
    }
    if (remote === undefined) continue;
    const url = /^url\s*=\s*(.+)$/.exec(line)?.[1]?.trim();
    if (url) remotes.push({ name: remote, url: normalizeRemote(url.replace(/^"(.*)"$/, "$1")) });
  }
  return remotes;
}

/** The remotes a git config file names, normalized (`github.com/acme/app`). */
export function gitRemotes(configText: string): string[] {
  return [...new Set(namedRemotes(configText).map((r) => r.url))];
}

/** The repository's remote, as the session's `repo`: `origin`, else the first remote; none when
 * that remote is a folder on this machine (`repoLabel`). */
export function repoRemote(configText: string): string | undefined {
  const remotes = namedRemotes(configText);
  return repoLabel((remotes.find((r) => r.name === "origin") ?? remotes[0])?.url);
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
function checkoutOutside(repo: {
  root: string;
  gitDir: string;
  commonDir: string;
}): string | undefined {
  if (repo.commonDir === repo.gitDir) return undefined;
  const config = repoFile(join(repo.commonDir, "config"), "git's config", GIT_CONFIG_MAX_BYTES);
  const text = config.text ?? "";
  if (/^(true|yes|on|1)$/i.test(coreSetting(text, "bare") ?? "")) return undefined;
  const worktree = coreSetting(text, "worktree");
  const main =
    worktree !== undefined
      ? resolve(repo.commonDir, worktree)
      : basename(repo.commonDir) === ".git"
        ? dirname(repo.commonDir)
        : undefined;
  if (main === undefined) return undefined;
  const checkout = tryRealpath(main) ?? main;
  const root = tryRealpath(repo.root) ?? repo.root;
  return within(root, checkout, process.platform) ? undefined : checkout;
}

/** A `[core]` setting of a git config file, the last one written; undefined when unset. */
function coreSetting(configText: string, key: string): string | undefined {
  let core = false;
  let value: string | undefined;
  for (const raw of configText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("[")) {
      core = /^\[core\]/i.test(line);
      continue;
    }
    const setting = core ? /^([A-Za-z][\w-]*)\s*=\s*(.*)$/.exec(line) : null;
    if (setting?.[1]?.toLowerCase() === key) {
      value = setting[2]?.trim().replace(/^"(.*)"$/, "$1");
    }
  }
  return value;
}

/** `checkout`'s subfolder `path` (`/`-separated), joined for `platform`: a drive or share root
 * (`D:\\`) already ends in a separator. */
export function inFolder(checkout: string, path: string | undefined, platform: NodeJS.Platform) {
  if (!path) return checkout;
  return platform === "win32" ? win32.join(checkout, path) : posix.join(checkout, path);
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
): CheckoutFolder[] {
  const found = new Map<string, CheckoutFolder>();
  const platform = process.platform;
  for (const start of real === undefined ? [repo] : [repo, findRepo(cwd)]) {
    for (let at = start; at !== undefined; ) {
      const checkout = checkoutOutside(at);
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
  return [...found.values()];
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
  const mirrors = inMainCheckouts(cwd, place.real, repo);
  if (mirrors.length > 0) place.checkoutFolders = mirrors;
  if (repo) {
    if (repo.invalid !== undefined) {
      place.repo = {
        root: repo.root,
        name: repoName(repo.root, repo.commonDir),
        config: { invalid: repo.invalid },
        remotes: [],
      };
      return place;
    }
    const head = repoFile(join(repo.gitDir, "HEAD"), "git's HEAD");
    const config = repoFile(join(repo.root, REPO_CONFIG), REPO_CONFIG);
    const git = repoFile(join(repo.commonDir, "config"), "git's config", GIT_CONFIG_MAX_BYTES);
    const invalid = config.invalid ?? head.invalid ?? git.invalid;
    const branch = headBranch(head.text);
    const remote = repoRemote(git.text ?? "");
    const path = pathInRepo(repo.root, place.real ?? cwd);
    place.repo = {
      root: repo.root,
      name: repoName(repo.root, repo.commonDir),
      config: invalid !== undefined ? { invalid } : parseRepoConfig(config.text),
      remotes: gitRemotes(git.text ?? ""),
      ...(branch ? { branch } : {}),
      ...(remote ? { remote } : {}),
      ...(path ? { path } : {}),
    };
  }
  return place;
}

/** What of `place` is worth keeping for when its folder is gone, trimmed to what the rules go
 * by (`KeptPlace`). None for a folder in no repo and no worktree's checkout, whose rules go by
 * its path alone. */
export function keepable(place: Place): Omit<KeptPlace, "at"> | undefined {
  const repo = place.repo;
  if (repo === undefined && place.checkoutFolders === undefined) return undefined;
  const config = repo?.config;
  return {
    ...(place.real ? { real: place.real } : {}),
    ...(place.checkoutFolders ? { checkoutFolders: place.checkoutFolders } : {}),
    ...(repo && config
      ? {
          repo: {
            root: repo.root,
            name: repo.name,
            remotes: repo.remotes,
            config: {
              ...(config.capture !== undefined ? { capture: config.capture } : {}),
              ...(config.visibility !== undefined ? { visibility: config.visibility } : {}),
              ...(config.invalid !== undefined ? { invalid: config.invalid } : {}),
            },
          },
        }
      : {}),
  };
}

/** `folders` as `placeOf` reads them now, those worth keeping (`keepable`), by folder. */
export function keepablePlaces(
  places: readonly (readonly [string | undefined, Place])[],
): Record<string, Omit<KeptPlace, "at">> | undefined {
  const kept: Record<string, Omit<KeptPlace, "at">> = {};
  for (const [folder, place] of places) {
    const keep = folder ? keepable(place) : undefined;
    if (folder && keep) kept[folder] = keep;
  }
  return Object.keys(kept).length > 0 ? kept : undefined;
}

/** `folder` as a session read it before (`kept`, from `keptPlaces`), where it reads differently
 * now as `fresh`: each reading of another repo or checkout (`readingKey`), as when its repo is gone
 * (a worktree removed before the upload), another repo is found around it, or another checkout
 * has the same path. */
export function lastRead(
  kept: Record<string, KeptPlace[]> | undefined,
  folder: string | undefined,
  fresh: Place,
): Place[] {
  if (folder === undefined) return [];
  const now = readingKey(fresh);
  return (kept?.[folder] ?? [])
    .filter((r) => readingKey(r) !== now)
    .map(({ at: _, ...read }) => ({ ...read, cwd: folder }));
}

/** Where a session is judged: `folder` read now (`place`), and as read before where that differs
 * (`was`); each of `others` read now, with its other readings too (`seen`). `read` is what was
 * read now, for keeping (`keepablePlaces`). */
export function placesFor(
  kept: Record<string, KeptPlace[]> | undefined,
  folder: string | undefined,
  others: readonly string[] = [],
): Pick<DecideInput, "place" | "was" | "seen"> & {
  read: (readonly [string | undefined, Place])[];
} {
  const read = [folder, ...others].map((f) => [f, placeOf(f)] as const);
  const [[, place] = [folder, {}], ...rest] = read;
  const was = lastRead(kept, folder, place);
  return {
    place,
    ...(was.length > 0 ? { was } : {}),
    seen: rest.flatMap(([f, fresh]) => [fresh, ...lastRead(kept, f, fresh)]),
    read,
  };
}
