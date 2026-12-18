/** seshi's GitHub Action (`action.yml` at the repository root): as the job starts it installs
 * seshi; when the job ends, a failed one too, it signs in, uploads the sessions of the agents the
 * job ran and signs out, so no step of the job finds the token on disk. Node runs this file as it
 * is (node24 strips the types), so it uses Node's own modules only. Nothing here fails the job: a
 * problem is a warning. */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

/** The action's own checkout: `install.sh` is in it. */
const ROOT = resolve(import.meta.dirname, "../..");

/** The system's own folders, ahead of the job's PATH for install.sh and seshi: an earlier step
 * can put a folder of its own first on the job's (through GITHUB_PATH), with a `curl` or `tar`
 * that would swap in another binary, or a `git` (seshi runs it) that would read the token. */
const SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/** The job's PATH behind the system's folders: still there for a runner whose tools are
 * elsewhere. */
export function systemFirst(path: string | undefined): string {
  return path ? `${SYSTEM_PATH}:${path}` : SYSTEM_PATH;
}

/** An input as GitHub passes it: `INPUT_<NAME>`, upper-cased, spaces as `_`; trimmed unless
 * `trim` is false. */
export function input(env: Env, name: string, trim = true): string {
  const value = env[`INPUT_${name.toUpperCase().replaceAll(" ", "_")}`] ?? "";
  return trim ? value.trim() : value;
}

/** The link to this run, for the `run` label. */
export function runLink(env: Env): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = env;
  return server && repo && id ? `${server}/${repo}/actions/runs/${id}` : undefined;
}

/** The release to install: the `version` input, else the release the action's own ref names
 * (`uses: dosu-ai/seshi@v1.2.3`), else none (the latest). */
export function releaseVersion(version: string, actionRef: string | undefined): string | undefined {
  if (version) {
    const bare = version.replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+$/.test(bare)) throw new Error(`version takes X.Y.Z, not '${version}'`);
    return bare;
  }
  return /^v(\d+\.\d+\.\d+)$/.exec(actionRef ?? "")?.[1];
}

/** `--since` as the action's own start: a session from before it (a previous job's, on a runner
 * that keeps its home) isn't this job's. */
export function sinceFor(startedMs: number): string {
  return new Date(startedMs).toISOString();
}

/** Whether seshi already captures on the runner's account (its state is there): its uploader can
 * send the job's sessions too, under its own sign-in, and nothing here can stop it. An earlier
 * use's state folder, under RUNNER_TEMP, doesn't count. */
export function accountCaptures(env: Env): boolean {
  const state = env.XDG_STATE_HOME;
  const own = state && !(env.RUNNER_TEMP && state.startsWith(env.RUNNER_TEMP)) ? state : undefined;
  const base = own ?? join(env.HOME || homedir(), ".local", "state");
  return existsSync(join(base, "seshi", "state.json"));
}

export function agentNames(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/** A `seshi upload` of the sessions in `folder` only, for one agent or every agent: a self-hosted
 * runner's other sessions (another runner's, a person's own) stay out. Each value is joined to
 * its option, so one that starts with `-` isn't read as an option. */
export function uploadArgs(since: string, folder: string, agent?: string): string[] {
  return ["upload", `--since=${since}`, `--in=${folder}`, ...(agent ? [`--agent=${agent}`] : [])];
}

/** https, or http to this machine (or, with `file`, `file:`), with no spaces or control
 * characters. */
function secureUrl(text: string, file = false): boolean {
  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {}
  if (url === undefined || /[\p{Cc}\s]/u.test(text)) return false;
  const local =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(url.hostname);
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && local) ||
    (file && url.protocol === "file:")
  );
}

/** The `server` input: anything else would send the token in the clear, and a line break
 * couldn't be saved for the end step. */
export function checkedServer(text: string): string {
  if (!secureUrl(text)) {
    throw new Error(`server takes an https URL (http only to this machine), not '${text}'`);
  }
  return text;
}

/** The `base-url` input: a mirror reached in the clear could hand over another binary with a
 * checksum to match, and the action gives that binary the token. */
export function checkedMirror(text: string): string {
  if (!secureUrl(text, true)) {
    throw new Error(
      `base-url takes an https or file URL (http only to this machine), not '${text}'`,
    );
  }
  // install.sh tells https by its scheme, in lower case.
  return text.replace(/^[a-z][a-z0-9+.-]*:/i, (scheme) => scheme.toLowerCase());
}

/** How long seshi's commands may take before the action stops them and goes on: a stalled
 * download or server must not hold the job until GitHub's own timeout. `upload` is for all of
 * the end step's uploads together, however many agents it names. */
export const TIME_LIMITS_MS = {
  install: 10 * 60_000,
  check: 60_000,
  login: 2 * 60_000,
  upload: 20 * 60_000,
  logout: 60_000,
} as const;

/** A workflow command's message: GitHub reads `%`, CR and LF in it as escapes. */
export function escapeMessage(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

function warn(text: string): void {
  console.log(`::warning title=seshi::${escapeMessage(text)}`);
}

function setIn(file: string | undefined, name: string, value: string): void {
  setAllIn(file, { [name]: value });
}

/** Lines for GITHUB_ENV or GITHUB_STATE in one write: the end step gets all of them or none. */
function setAllIn(file: string | undefined, values: Record<string, string>): void {
  if (!file) return;
  const lines = Object.entries(values).map(([name, value]) => {
    if (/[\r\n]/.test(value)) throw new Error(`${name} holds a line break`);
    return `${name}=${value}\n`;
  });
  appendFileSync(file, lines.join(""));
}

/** A new folder under RUNNER_TEMP for this use of the action, so two uses in one job (or two
 * runners on a host) keep apart what each installs and signs in. */
function ownFolder(env: Env, name: string): string {
  const base = env.RUNNER_TEMP || tmpdir();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, `${name}-`));
}

/** The runner's own CLI config folder. */
function runnerConfig(env: Env): string {
  return env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
}

/** Copies the runner's CLI config into this use's config folder (its capture rules and labels
 * still apply), or removes the copy when the runner has none. */
function copyConfig(env: Env, dir: string): void {
  const from = join(runnerConfig(env), "seshi", "config.toml");
  const to = join(dir, "seshi", "config.toml");
  if (existsSync(from)) copyFileSync(from, to);
  else rmSync(to, { force: true });
}

/** Links the runner's git config into this use's config folder, replacing a link to anywhere
 * else, or removes the link when the runner has none: seshi reads git's config there too. */
function linkGit(env: Env, dir: string): void {
  const git = join(runnerConfig(env), "git");
  const link = join(dir, "git");
  const there = lstatSync(link, { throwIfNoEntry: false });
  const has = existsSync(git);
  if (has && there?.isSymbolicLink() && readlinkSync(link) === git) return;
  // Fails on a real folder there, which then isn't replaced: the end step uploads nothing.
  if (there) unlinkSync(link);
  if (has) symlinkSync(git, link);
}

/** Fills a CLI config folder of this use's own (`ownFolder`), so its sign-in neither replaces
 * nor is signed out by another seshi on the runner: a copy of the runner's CLI config and, for
 * an upload, a link to git's. */
function fillConfig(env: Env, dir: string, git: boolean): void {
  mkdirSync(join(dir, "seshi"), { recursive: true });
  try {
    copyConfig(env, dir);
  } catch (error) {
    throw new Error(`could not copy the runner's seshi config: ${(error as Error).message}`);
  }
  if (!git) return;
  try {
    linkGit(env, dir);
  } catch (error) {
    // Without it seshi misses its rewrites of remote URLs, which repository exclusions match:
    // upload nothing rather than miss one.
    throw new Error(`could not link git's config for seshi: ${(error as Error).message}`);
  }
}

/** The job's environment for seshi, without the action's inputs (the token is one) or SESHI_TOKEN
 * (seshi prefers it to the sign-in for a server on this machine), and the keychain off (a
 * runner's may prompt or hang). */
function seshiEnv(
  env: Env,
  folders: { config: string; state: string },
  server: string,
  link: string | undefined,
): Env {
  const out: Env = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith("INPUT_")) out[key] = value;
  delete out.SESHI_TOKEN;
  out.PATH = systemFirst(env.PATH);
  out.XDG_CONFIG_HOME = folders.config;
  out.XDG_STATE_HOME = folders.state;
  // The action's server, whatever SESHI_SERVER the job set.
  out.SESHI_SERVER = server;
  out.SESHI_KEYCHAIN = "false";
  if (link) out.SESHI_LABELS__RUN = link;
  return out;
}

// Catch changes between installation and sign-in. A runner shared with
// untrusted code still cannot safely receive credentials.
function binaryDigest(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error("expected a regular seshi executable");
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** What `seshi upload --help` shows once upload takes `--in`. */
export const UPLOAD_IN_USAGE = "[--in <folder>]";

/** Why this seshi can't run the end step's upload, if it can't: `seshi upload --help` failed, or
 * its upload takes no `--in` (nor a time for `--since`, which came with it). */
function uploadProblem(seshi: string, env: Env): string | undefined {
  const result = spawnSync(seshi, ["upload", "--help"], {
    env: env as NodeJS.ProcessEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: TIME_LIMITS_MS.check,
    killSignal: "SIGKILL",
  });
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error?.code === "ETIMEDOUT") {
    return `seshi upload --help was stopped after ${TIME_LIMITS_MS.check / 1000} s`;
  }
  if (error) return `seshi upload --help did not run: ${error.message}`;
  if (result.status !== 0) {
    const said = firstLine(result.stderr ?? "") || firstLine(result.stdout ?? "");
    const how =
      result.status === null ? `was stopped by ${result.signal}` : `exited ${result.status}`;
    return `seshi upload --help ${how}${said ? `: ${said}` : ""}`;
  }
  if (!(result.stdout ?? "").includes(UPLOAD_IN_USAGE)) {
    return "the seshi installed is too old for this action (its upload takes no --in): set the action's version input to a newer release";
  }
  return undefined;
}

/** The first line of `text` with anything in it, cut short. */
function firstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      .find((l) => l.trim() !== "")
      ?.trim() ?? "";
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/** Runs a command to its end, or for `timeoutMs` at most; a warning says which, and it returns
 * 1, when it could not start or was stopped. */
export function run(
  command: string,
  args: string[],
  env: Env,
  options: { timeoutMs: number; stdin?: string },
): number {
  const { stdin, timeoutMs } = options;
  const result = spawnSync(command, args, {
    env: env as NodeJS.ProcessEnv,
    input: stdin,
    stdio: [stdin === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    warn(`${command} ${args[0] ?? ""} was stopped after ${Math.round(timeoutMs / 1000)} s`);
    return 1;
  }
  if (result.error) {
    warn(`${command} did not start: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

export function main(env: Env = process.env, now: number = Date.now()): void {
  try {
    setIn(env.GITHUB_STATE, "started", String(now));
    // Whatever happens below, hooks in later steps start no uploader (it would send under the
    // runner's sign-in) and queue into this use's own state folder, which no other uploader reads.
    setIn(env.GITHUB_ENV, "SESHI_NO_UPLOADER", "1");
    const state = ownFolder(env, "seshi-state");
    setIn(env.GITHUB_ENV, "XDG_STATE_HOME", state);
    const server = input(env, "server");
    const token = input(env, "token");
    if (token) console.log(`::add-mask::${escapeMessage(token)}`);
    if (accountCaptures(env)) {
      warn(
        "seshi already captures sessions on this runner's account: its own uploader can send this job's sessions under its own sign-in too. Run the runner as a user no one runs seshi under.",
      );
    }
    if (process.platform === "win32") {
      warn("seshi's action runs on Linux and macOS runners: this job's sessions are not uploaded");
      return;
    }
    if (!server || !token) {
      // A pull request from a fork gets no secrets.
      warn(`no ${server ? "token" : "server"}: this job's sessions are not uploaded`);
      return;
    }
    checkedServer(server);
    const agents = agentNames(input(env, "agents"));
    const bad = agents.find((agent) => !/^[a-z0-9][a-z0-9-]*$/.test(agent));
    if (bad !== undefined) throw new Error(`agents takes seshi's agent names, not '${bad}'`);
    // As given: a folder's name can end in a space.
    const folder = input(env, "folder", false) || env.GITHUB_WORKSPACE || "";
    if (/[\r\n]/.test(folder)) throw new Error("folder holds a line break");
    const baseUrl = input(env, "base-url");
    const mirror = baseUrl ? checkedMirror(baseUrl) : undefined;
    const version = releaseVersion(input(env, "version"), env.GITHUB_ACTION_REF);
    // Always a seshi of its own, never one on the PATH: that may be an earlier step's, and the end
    // step hands it the token.
    const bin = ownFolder(env, "seshi-bin");
    const link = runLink(env);
    // Installed and checked with the runner's seshi settings, in a config folder that holds no
    // sign-in and is gone before the next step.
    const config = ownFolder(env, "seshi-config");
    let problem: string | undefined;
    try {
      fillConfig(env, config, false);
      const child = seshiEnv(env, { config, state }, server, link);
      const args = [join(ROOT, "scripts/install/install.sh"), "--dir", bin, "--no-modify-path"];
      if (version) args.push("--version", version);
      if (mirror) args.push("--base-url", mirror);
      if (run("/bin/sh", args, child, { timeoutMs: TIME_LIMITS_MS.install }) !== 0) {
        problem = "seshi did not install";
      } else {
        problem = uploadProblem(join(bin, "seshi"), child);
      }
    } finally {
      rmSync(config, { recursive: true, force: true });
    }
    if (problem) {
      warn(`${problem}. This job's sessions are not uploaded`);
      return;
    }
    if (env.GITHUB_PATH) appendFileSync(env.GITHUB_PATH, `${bin}\n`);
    // Hooks in later steps label what they capture too.
    if (link) setIn(env.GITHUB_ENV, "SESHI_LABELS__RUN", link);
    // The folder first and the server last: a write cut short leaves the end step no server to
    // reach, rather than a folder cut to its parent.
    setAllIn(env.GITHUB_STATE, {
      folder,
      agents: agents.join(","),
      seshi: join(bin, "seshi"),
      sha256: binaryDigest(join(bin, "seshi")),
      state_home: state,
      server,
    });
  } catch (error) {
    warn(`seshi's action: ${(error as Error).message}`);
  }
}

/** Runs `seshi upload` for each agent (or once, for every agent) while the step's time for
 * uploads lasts: one time limit for them all, so more agents don't make the step longer. */
function uploadAll(
  seshi: string,
  env: Env,
  upload: { since: string; folder: string; agents: string[] },
  clock: () => number,
): void {
  const deadline = clock() + TIME_LIMITS_MS.upload;
  const agents = upload.agents.length ? upload.agents : [undefined];
  for (const [i, agent] of agents.entries()) {
    const left = deadline - clock();
    if (left <= 0) {
      const rest = agents.slice(i).join(", ");
      warn(
        `seshi's uploads ran past their ${TIME_LIMITS_MS.upload / 60_000} minutes, so ${rest} ${agents.length - i === 1 ? "was" : "were"} not uploaded`,
      );
      return;
    }
    const args = uploadArgs(upload.since, upload.folder, agent);
    const status = run(seshi, args, env, { timeoutMs: left });
    if (status !== 0) warn(`seshi ${args.join(" ")} exited ${status}`);
  }
}

export function post(env: Env = process.env, clock: () => number = Date.now): void {
  try {
    const { STATE_seshi: seshi, STATE_server: server } = env;
    const state = env.STATE_state_home;
    if (!seshi || !state || !server) return;
    const folder = env.STATE_folder;
    // Without its folder, an upload would take every session since the action started.
    if (!folder) {
      warn("seshi's action lost the folder to upload from, so it uploads nothing");
      return;
    }
    // GitHub gives the end step the inputs too.
    const token = input(env, "token");
    if (!token) {
      warn("seshi's action had no token when the job ended, so it uploads nothing");
      return;
    }
    console.log(`::add-mask::${escapeMessage(token)}`);
    const since = sinceFor(Number(env.STATE_started) || clock());
    const agents = agentNames(env.STATE_agents ?? "");
    const config = ownFolder(env, "seshi-config");
    const child = seshiEnv(env, { config, state }, server, runLink(env));
    let tried = false;
    try {
      // The runner's settings and git's config as they are now: a step may have changed them
      // (`seshi capture off --path` writes the runner's config) or made git's.
      try {
        fillConfig(env, config, true);
      } catch (error) {
        warn(`seshi's action ${(error as Error).message}, so it uploads nothing`);
        return;
      }
      if (!env.STATE_sha256 || binaryDigest(seshi) !== env.STATE_sha256) {
        warn("could not verify the installed seshi binary, skipping sign-in and upload");
        return;
      }
      // Tried at all, a sign-in may have saved the token: signed out of below.
      tried = true;
      const login = ["login", "--server", server, "--token", "-"];
      if (run(seshi, login, child, { timeoutMs: TIME_LIMITS_MS.login, stdin: token }) !== 0) {
        warn("seshi did not sign in: this job's sessions are not uploaded");
        return;
      }
      uploadAll(seshi, child, { since, folder, agents }, clock);
    } finally {
      // RUNNER_TEMP is emptied after the job, but leave no token behind should it not be, nor
      // should signing out fail or anything above throw.
      try {
        if (tried) {
          run(seshi, ["logout", "--server", server], child, { timeoutMs: TIME_LIMITS_MS.logout });
        }
      } finally {
        rmSync(config, { recursive: true, force: true });
      }
    }
  } catch (error) {
    warn(`seshi's action: ${(error as Error).message}`);
  }
}
