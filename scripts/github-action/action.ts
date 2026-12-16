/** seshi's GitHub Action (`action.yml` at the repository root): as the job starts it installs
 * seshi and signs in; when the job ends, a failed one too, it uploads the sessions of the agents
 * the job ran and signs out. Node runs this file as it is (node24 strips the types), so it uses
 * Node's own modules only. Nothing here fails the job: a problem is a warning. */

import { spawnSync } from "node:child_process";
import {
  accessSync,
  appendFileSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

type Env = Record<string, string | undefined>;

/** The action's own checkout: `install.sh` is in it. */
const ROOT = resolve(import.meta.dirname, "../..");

/** An input as GitHub passes it: `INPUT_<NAME>`, upper-cased, spaces as `_`. */
export function input(env: Env, name: string): string {
  return (env[`INPUT_${name.toUpperCase().replaceAll(" ", "_")}`] ?? "").trim();
}

/** The link to this run, for the `run` label. */
export function runLink(env: Env): string | undefined {
  const { GITHUB_SERVER_URL: server, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: id } = env;
  return server && repo && id ? `${server}/${repo}/actions/runs/${id}` : undefined;
}

/** The release to install: the `version` input, else the release the action's own ref names
 * (`uses: dosu-ai/seshi@v1.2.3`), else none (a seshi on the PATH, or the latest). */
export function releaseVersion(version: string, actionRef: string | undefined): string | undefined {
  if (version) {
    const bare = version.replace(/^v/, "");
    if (!/^\d+\.\d+\.\d+$/.test(bare)) throw new Error(`version takes X.Y.Z, not '${version}'`);
    return bare;
  }
  return /^v(\d+\.\d+\.\d+)$/.exec(actionRef ?? "")?.[1];
}

/** `--since` as the time the action started, and no earlier: a session that started before it (a
 * previous job's, on a runner that keeps its home) is not this job's. */
export function sinceFor(startedMs: number): string {
  return new Date(startedMs).toISOString();
}

/** Whether seshi already captures sessions on the runner's account: its own state is there.
 * Then its uploader can send the job's sessions too, found in the agents' folders, under its own
 * sign-in, and nothing here can stop it. A state folder of an earlier use of the action in this
 * job (under RUNNER_TEMP) is not the account's. */
export function accountCaptures(env: Env): boolean {
  const state = env.XDG_STATE_HOME;
  const own = state && !(env.RUNNER_TEMP && state.startsWith(env.RUNNER_TEMP)) ? state : undefined;
  const base = own ?? join(env.HOME || homedir(), ".local", "state");
  return existsSync(join(base, "seshi", "state.json"));
}

export function agentNames(text: string): string[] {
  return text.split(/[\s,]+/).filter(Boolean);
}

/** A `seshi upload` for one agent, or every agent; with a folder, only the sessions in it, so a
 * self-hosted runner's other sessions (another runner's, a person's own) stay out. */
export function uploadArgs(since: string, folder: string, agent?: string): string[] {
  return ["upload", "--since", since, "--in", folder, ...(agent ? ["--agent", agent] : [])];
}

/** Whether `text` is an https URL, or http to this machine (or, with `file`, a `file:` URL), with
 * no spaces or control characters. */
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

/** The `server` input, refused unless it is an https URL, or http to this machine: the token
 * would cross the network in the clear. Nor spaces or control characters (seshi would accept
 * some, but a line break cannot be saved for the step that signs out). */
export function checkedServer(text: string): string {
  if (!secureUrl(text)) {
    throw new Error(`server takes an https URL (http only to this machine), not '${text}'`);
  }
  return text;
}

/** The `base-url` input, refused unless it is https, http to this machine, or `file:`: a mirror
 * reached in the clear could hand over another binary with a checksum to match, and the action
 * gives that binary the token. */
export function checkedMirror(text: string): string {
  if (!secureUrl(text, true)) {
    throw new Error(
      `base-url takes an https or file URL (http only to this machine), not '${text}'`,
    );
  }
  // install.sh tells https by its scheme, in lower case.
  return text.replace(/^[a-z][a-z0-9+.-]*:/i, (scheme) => scheme.toLowerCase());
}

/** How long each seshi command may take before the action stops it and goes on: a stalled
 * download or server must not hold the job until GitHub's own timeout. */
export const TIME_LIMITS_MS = {
  install: 10 * 60_000,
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

/** Appends `name=value` to one of GitHub's files (GITHUB_ENV, GITHUB_STATE). */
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

/** A CLI config folder of this use's own, so its sign-in neither replaces nor is signed out by
 * another seshi on the runner (another use of the action, a second runner on the host, a person's
 * own). It holds a copy of the runner's CLI config, whose settings (capture rules, labels) still
 * apply, and a link to git's config, which seshi also reads from this folder. */
function jobConfig(env: Env): string {
  const dir = ownFolder(env, "seshi-config");
  const own = env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config");
  mkdirSync(join(dir, "seshi"));
  if (existsSync(join(own, "seshi", "config.toml"))) {
    copyFileSync(join(own, "seshi", "config.toml"), join(dir, "seshi", "config.toml"));
  }
  if (existsSync(join(own, "git"))) {
    try {
      symlinkSync(join(own, "git"), join(dir, "git"));
    } catch (error) {
      // Without it seshi misses its rewrites of remote URLs, which repository exclusions match:
      // upload nothing rather than miss one.
      throw new Error(`git's config could not be linked for seshi: ${(error as Error).message}`);
    }
  }
  return dir;
}

/** What seshi runs with: the job's environment without the action's inputs (the token is one) or
 * a SESHI_TOKEN (seshi would use it over the sign-in, for a server on this machine), with the
 * config and state folders and server of this use, the keychain off (a runner's may prompt or
 * hang) and the run's label. */
function seshiEnv(
  env: Env,
  folders: { config: string; state: string },
  server: string,
  link: string | undefined,
): Env {
  const out: Env = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith("INPUT_")) out[key] = value;
  delete out.SESHI_TOKEN;
  out.XDG_CONFIG_HOME = folders.config;
  out.XDG_STATE_HOME = folders.state;
  // The action's server, whatever SESHI_SERVER the job set.
  out.SESHI_SERVER = server;
  out.SESHI_KEYCHAIN = "false";
  if (link) out.SESHI_LABELS__RUN = link;
  return out;
}

function onPath(env: Env, name: string): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {}
  }
  return undefined;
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
    // Whatever happens below, seshi's hooks in later steps start no uploader of their own (it
    // would send the job's sessions under the runner's sign-in), and queue what they capture in a
    // state folder of this use's, which no uploader already running for the runner's account
    // reads, and which records only this use's uploads.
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
    // Everything the step that signs out needs is checked before signing in: it can be saved.
    checkedServer(server);
    const agents = agentNames(input(env, "agents"));
    const bad = agents.find((agent) => !/^[a-z0-9][a-z0-9-]*$/.test(agent));
    if (bad !== undefined) throw new Error(`agents takes seshi's agent names, not '${bad}'`);
    const folder = input(env, "folder") || env.GITHUB_WORKSPACE || "";
    if (/[\r\n]/.test(folder)) throw new Error("folder holds a line break");
    const baseUrl = input(env, "base-url");
    const mirror = baseUrl ? checkedMirror(baseUrl) : undefined;
    const version = releaseVersion(input(env, "version"), env.GITHUB_ACTION_REF);
    let seshi = version ? undefined : onPath(env, "seshi");
    const link = runLink(env);
    const config = jobConfig(env);
    const child = seshiEnv(env, { config, state }, server, link);
    if (!seshi) {
      const dir = ownFolder(env, "seshi-bin");
      const args = [join(ROOT, "scripts/install/install.sh"), "--dir", dir, "--no-modify-path"];
      if (version) args.push("--version", version);
      if (mirror) args.push("--base-url", mirror);
      if (run("sh", args, child, { timeoutMs: TIME_LIMITS_MS.install }) !== 0) {
        warn("seshi did not install: this job's sessions are not uploaded");
        return;
      }
      seshi = join(dir, "seshi");
      if (env.GITHUB_PATH) appendFileSync(env.GITHUB_PATH, `${dir}\n`);
    }
    const login = ["login", "--server", server, "--token", "-"];
    if (run(seshi, login, child, { timeoutMs: TIME_LIMITS_MS.login, stdin: token }) !== 0) {
      warn("seshi did not sign in: this job's sessions are not uploaded");
      return;
    }
    // Hooks in later steps label what they capture too.
    if (link) setIn(env.GITHUB_ENV, "SESHI_LABELS__RUN", link);
    // The folder first and the server last: a write cut short leaves the end step no server to
    // reach, rather than a folder cut to its parent.
    setAllIn(env.GITHUB_STATE, {
      folder,
      agents: agents.join(","),
      seshi,
      config,
      state_home: state,
      server,
    });
  } catch (error) {
    warn(`seshi's action: ${(error as Error).message}`);
  }
}

export function post(env: Env = process.env, clock: () => number = Date.now): void {
  try {
    const { STATE_seshi: seshi, STATE_config: config, STATE_server: server } = env;
    const state = env.STATE_state_home;
    if (!seshi || !config || !state || !server) return;
    const child = seshiEnv(env, { config, state }, server, runLink(env));
    const since = sinceFor(Number(env.STATE_started) || clock());
    const agents = agentNames(env.STATE_agents ?? "");
    const folder = env.STATE_folder;
    if (!folder) {
      // Without its folder, an upload would take every session since the action started.
      warn("seshi's action lost the folder to upload from, so it uploads nothing");
    } else {
      for (const agent of agents.length ? agents : [undefined]) {
        const args = uploadArgs(since, folder, agent);
        const status = run(seshi, args, child, { timeoutMs: TIME_LIMITS_MS.upload });
        if (status !== 0) warn(`seshi ${args.join(" ")} exited ${status}`);
      }
    }
    // RUNNER_TEMP is emptied after the job, but leave no token behind should it not be.
    run(seshi, ["logout", "--server", server], child, { timeoutMs: TIME_LIMITS_MS.logout });
  } catch (error) {
    warn(`seshi's action: ${(error as Error).message}`);
  }
}
