/** Capturing Claude Code cloud sessions (claude.ai/code, `claude --cloud`, routines), which run in
 * a VM no laptop hook reaches and whose files are gone with it. Two ways, which work together:
 *
 * - For one repository, `seshi capture install claude-code --cloud` commits two files to it:
 *   `.claude/seshi-cloud.sh` (`cloudScript`), and seshi's hooks in `.claude/settings.json`, each
 *   running that script. The script does nothing unless `CLAUDE_CODE_REMOTE` is `true` (only in a
 *   cloud session: on a laptop the person's own hooks capture). On SessionStart it installs the
 *   seshi release that wrote it and signs in with `--proxy-auth`, in folders of its own for its
 *   server; on every event it hands the payload to `seshi hook claude-code <event>`.
 * - For a whole organization, seshi's Claude Code plugin, enabled in Claude's server-managed
 *   settings with the server as `CLOUD_SESHI_SERVER` in their `env`. Its hooks are the ones
 *   the installer writes (`seshi hook claude-code <event>`), and on SessionStart it also runs
 *   `pluginScript()` (`plugin/hooks/capture.sh`), which installs seshi in a cloud session and
 *   signs it in, so that those hooks capture there as on a laptop.
 *
 * In a session where a repository's hooks have signed in, every other seshi leaves the session to
 * them (`capture.ts`), so it is uploaded once. No secret is committed or set: the token reaches the
 * server as the cloud environment's network secret, which the environment's proxy adds to each
 * request to the server's host. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type FileChange,
  jsonText,
  type PlannedFile,
  plannedText,
  readJsonConfig,
} from "@seshi/kit";
import { AGENT, CLAUDE_CODE_EVENTS, CLOUD_HOOKS_ENV, CLOUD_SCRIPT, cloudFolder } from "./capture";

const SETTINGS = ".claude/settings.json";
/** SessionStart may install seshi with npm first. */
const START_TIMEOUT = 180;
const TIMEOUT = 30;

export interface CloudOptions {
  /** The repository's root. */
  repo: string;
  /** The seshi server, as `normalizeServer` writes it. */
  server: string;
  /** The seshi release the script installs on a VM without one. */
  version: string;
}

/** A URL the script can hold as it is: letters, digits and URL punctuation, but nothing a shell
 * reads inside quotes (no quote, `$`, backtick or backslash) and no whitespace. */
const SAFE_SERVER = /^https?:\/\/[A-Za-z0-9._~:/?#[\]@!&()*+,;=%-]+$/;
const SAFE_VERSION = /^[0-9A-Za-z.+-]+$/;
/** A seshi release, as npm names it: never a tag, a URL or an alias. */
const RELEASE = "[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?";

/** The shell that leaves `seshi` (the program `seshi` names) at the release `$version` names:
 * installed with npm (`-g` and `where`) unless it already is that release (another may not sign
 * in this way). When npm fails (an environment that blocks package managers but ships seshi),
 * `fallback` runs instead: it either settles on a seshi already there or exits. */
function install(seshi: string, where: string, fallback: string): string {
  return `if [ "$(${seshi} --version 2>/dev/null)" != "seshi $version" ]; then
  if npm install -g${where} "@dosu/seshi@$version" >/dev/null 2>&1; then
    [ "$(${seshi} --version 2>/dev/null)" = "seshi $version" ] ||
      { say "installed @dosu/seshi@$version, but $(command -v ${seshi} || echo "no seshi") is not that release"; exit 0; }
  else
${indent(indent(fallback))}
  fi
fi`;
}

/** The shell that signs `seshi` in to `$server` through the proxy, running `failed` if it cannot. */
function login(seshi: string, failed: string): string {
  return `${seshi} login --server "$server" --proxy-auth >/dev/null || {
  say "could not sign in to $server; is its host an allowed domain with a network secret?"
  ${failed}
}`;
}

/** Indents every line of `text` by two spaces. */
const indent = (text: string) => text.replace(/^/gm, "  ");

/** Without npm, the repository's script uses a seshi on the PATH that is its release, linked into
 * its state folder so that every later event finds it there. */
const REPO_FALLBACK = `found=$(command -v seshi) && [ "$("$found" --version 2>/dev/null)" = "seshi $version" ] &&
  mkdir -p "\${seshi%/*}" && ln -sf "$found" "$seshi" ||
  { say "could not install @dosu/seshi@$version, and no seshi $version is on PATH"; exit 0; }`;

/** Without npm, the plugin uses whatever seshi the VM has. */
const PLUGIN_FALLBACK = `command -v seshi >/dev/null 2>&1 || { say "could not install @dosu/seshi@$version"; exit 0; }
say "could not install @dosu/seshi@$version; using $(seshi --version 2>/dev/null) already on PATH"`;

export function cloudScript(server: string, version: string): string {
  if (!SAFE_SERVER.test(server)) throw new Error(`'${server}' cannot go in the hook script`);
  if (!SAFE_VERSION.test(version)) throw new Error(`'${version}' is not a seshi version`);
  const folder = cloudFolder(server);
  return `#!/bin/sh
# Written by \`seshi capture install ${AGENT} --cloud\`: captures this repository's Claude Code
# cloud sessions to ${server}. It does nothing outside a cloud session.
# The cloud environment needs ${new URL(server).host} in its allowed domains and a network secret
# for that host holding a seshi token (Authorization: Bearer <token>). Nothing secret is here.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
server='${server}'
version='${version}'
event="$1"
say() { echo "seshi: $*" >&2; }
# Every seshi command here uploads to this server, with a CLI config, capture state, spool and
# uploader of its own, kept apart from those of any other server: nothing another seshi on the
# VM set up reads or sends these sessions. It is a seshi of its own too, installed in the state
# folder, so it stays the release this script names whatever seshi another hook installs.
SESHI_SERVER="$server"
XDG_CONFIG_HOME="$HOME/.config/${folder}"
XDG_STATE_HOME="$HOME/.local/state/${folder}"
export SESHI_SERVER XDG_CONFIG_HOME XDG_STATE_HOME
seshi="$XDG_STATE_HOME/npm/bin/seshi"
# Set once a sign-in to this server succeeded on this VM; no event is captured before then. A
# later SessionStart (resume, clear, compact) whose sign-in fails keeps it, so one failed retry
# does not stop the rest of the session.
ready="$XDG_STATE_HOME/signed-in"
if [ "$event" = SessionStart ]; then
  payload=$(cat)
${indent(install('"$seshi"', ' --prefix "$XDG_STATE_HOME/npm"', REPO_FALLBACK))}
${indent(login('"$seshi"', '[ -f "$ready" ] || exit 0'))}
  mkdir -p "$XDG_STATE_HOME" && : >"$ready"
  # The session's own seshi commands (the /session-capture skill, seshi capture status) use these
  # folders too: Claude Code sets CLAUDE_ENV_FILE's lines for each command it runs, and this puts
  # first on their PATH a seshi that runs this one with them.
  case "$HOME" in
  *\\'*) say "could not point the session's seshi commands at $server: $HOME has a quote" ;;
  *)
    if [ -n "$CLAUDE_ENV_FILE" ] && mkdir -p "$XDG_STATE_HOME/bin"; then
      printf "#!/bin/sh\\nSESHI_SERVER='%s' XDG_CONFIG_HOME='%s' XDG_STATE_HOME='%s' exec '%s' \\"\\$@\\"\\n" \\
        "$server" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$seshi" >"$XDG_STATE_HOME/bin/seshi" &&
        chmod +x "$XDG_STATE_HOME/bin/seshi" &&
        printf "export PATH='%s':\\"\\$PATH\\"\\n" "$XDG_STATE_HOME/bin" >>"$CLAUDE_ENV_FILE"
    fi
    ;;
  esac
  printf '%s' "$payload" | ${CLOUD_HOOKS_ENV}=1 "$seshi" hook ${AGENT} SessionStart
  exit 0
fi
[ -f "$ready" ] || exit 0
[ -x "$seshi" ] || exit 0
${CLOUD_HOOKS_ENV}=1 "$seshi" hook ${AGENT} "$event"
exit 0
`;
}

/** The script seshi's Claude Code plugin runs on SessionStart, beside its `seshi hook claude-code
 * SessionStart` (`plugin/hooks/capture.sh`, which `capture.test.ts` keeps equal to this for the
 * repository's version, and `scripts/release-version.ts` writes at each release). Outside a
 * cloud session it does nothing. In one, it installs `version` (or the release the org pins as
 * `CLOUD_SESHI_VERSION`) and signs seshi in to the server the org names as
 * `CLOUD_SESHI_SERVER`, with the VM's own seshi config: the plugin's hooks, the
 * `/session-capture` skill and every seshi command in the session then use that sign-in. Neither
 * name starts with `SESHI_`: managed settings' `env` reaches laptops too, where seshi's CLI reads
 * `SESHI_SERVER` as its server and refuses a `SESHI_*` name that is not one of its settings. */
export function pluginScript(version: string): string {
  if (!new RegExp(`^${RELEASE}$`).test(version)) throw new Error(`'${version}' is not a release`);
  return `#!/bin/sh
# seshi's Claude Code plugin runs this on SessionStart, beside \`seshi hook ${AGENT} SessionStart\`.
# It is pluginScript() in integrations/claude-code/src/cloud.ts: change it there.
# Outside a Claude Code cloud session it does nothing.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
# In one, it sets seshi up for the server the org names in its managed settings (env), so that
# the plugin's hooks capture the session as on a laptop. The token is not in the settings: it is
# the cloud environment's network secret for the server's host, which its proxy adds.
server="$CLOUD_SESHI_SERVER"
[ -n "$server" ] || exit 0
version="\${CLOUD_SESHI_VERSION:-${version}}"
log="\${XDG_STATE_HOME:-$HOME/.local/state}/seshi/cloud-setup.log"
say() {
  echo "seshi: $*" >&2
  mkdir -p "\${log%/*}" && echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >>"$log"
}
printf '%s\\n' "$version" | grep -Eqx '${RELEASE}' ||
  { say "CLOUD_SESHI_VERSION '$version' is not a seshi release (X.Y.Z)"; exit 0; }
payload=$(cat)
# The plugin's own SessionStart hook runs beside this one: when it found a seshi, it has started
# the session, so this starts it only on a VM that had none.
had=$(command -v seshi)
${install("seshi", "", PLUGIN_FALLBACK)}
${login("seshi", "exit 0")}
say "signed in to $server with $(seshi --version)"
[ -n "$had" ] || printf '%s' "$payload" | seshi hook ${AGENT} SessionStart
exit 0
`;
}

function command(event: string): string {
  return `sh "$CLAUDE_PROJECT_DIR/${CLOUD_SCRIPT}" ${event}`;
}

/** seshi's own hook: exactly the command install writes, for one of Claude Code's events. */
function isOurs(hook: unknown): boolean {
  if (typeof hook !== "object" || hook === null) return false;
  const line = (hook as { command?: unknown }).command;
  return CLAUDE_CODE_EVENTS.some((event) => line === command(event));
}

type Groups = { hooks?: unknown[]; [key: string]: unknown }[];

function hooksTable(path: string, settings: Record<string, unknown>): Record<string, Groups> {
  const hooks = settings.hooks;
  if (hooks === undefined) return {};
  if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
    throw new Error(`${path} has a 'hooks' that is not an object`);
  }
  return hooks as Record<string, Groups>;
}

/** An event's hook groups; refuses a value that is not a list rather than lose it. */
function groupsOf(path: string, table: Record<string, Groups>, event: string): Groups {
  const groups = table[event];
  if (groups === undefined) return [];
  if (!Array.isArray(groups) || groups.some((g) => typeof g !== "object" || g === null)) {
    throw new Error(`${path} has hooks for ${event} that are not a list of groups`);
  }
  return groups;
}

/** A group's hooks; refuses a value that is not a list. */
function hooksOf(path: string, event: string, group: Groups[number]): unknown[] {
  if (group.hooks === undefined) return [];
  if (!Array.isArray(group.hooks)) {
    throw new Error(`${path} has a ${event} hook group whose 'hooks' is not a list`);
  }
  return group.hooks;
}

/** The repository's settings with seshi's cloud hooks in them, and the script: what install
 * writes. */
export function cloudInstallChanges(options: CloudOptions): FileChange[] {
  const path = join(options.repo, SETTINGS);
  const settings = readJsonConfig(path);
  const table = hooksTable(path, settings);
  for (const event of CLAUDE_CODE_EVENTS) {
    const groups = groupsOf(path, table, event);
    const timeout = event === "SessionStart" ? START_TIMEOUT : TIMEOUT;
    let found = false;
    for (const group of groups) {
      for (const hook of hooksOf(path, event, group)) {
        if (!isOurs(hook)) continue;
        Object.assign(hook as object, { type: "command", command: command(event), timeout });
        found = true;
      }
    }
    if (!found) groups.push({ hooks: [{ type: "command", command: command(event), timeout }] });
    table[event] = groups;
  }
  settings.hooks = table;
  return [
    { path: join(options.repo, CLOUD_SCRIPT), text: cloudScript(options.server, options.version) },
    { path, text: jsonText(settings) },
  ];
}

/** What uninstall writes and removes: the script, and seshi's cloud hooks in the settings. */
export function cloudUninstallChanges(repo: string): FileChange[] {
  const path = join(repo, SETTINGS);
  const script = join(repo, CLOUD_SCRIPT);
  const changes: FileChange[] = existsSync(script) ? [{ path: script }] : [];
  if (!existsSync(path)) return changes;
  const settings = readJsonConfig(path);
  const table = hooksTable(path, settings);
  let touched = false;
  for (const event of Object.keys(table)) {
    const groups = groupsOf(path, table, event);
    const kept: Groups = [];
    for (const group of groups) {
      if (group.hooks === undefined) {
        kept.push(group);
        continue;
      }
      const all = hooksOf(path, event, group);
      const hooks = all.filter((h) => !isOurs(h));
      if (hooks.length === all.length) kept.push(group);
      else {
        touched = true;
        if (hooks.length > 0) kept.push({ ...group, hooks });
      }
    }
    if (kept.length > 0) table[event] = kept;
    else if (groups.length > 0) {
      delete table[event];
      touched = true;
    }
  }
  if (!touched) return changes;
  if (Object.keys(table).length === 0) delete settings.hooks;
  else settings.hooks = table;
  return [...changes, { path, text: jsonText(settings) }];
}

/** `--dry-run`: what install would do to each file. */
export function cloudInstallPlan(options: CloudOptions): PlannedFile[] {
  return cloudInstallChanges(options).map((change) =>
    change.path.endsWith(".sh")
      ? plannedText(change.path, change.text ?? "", "the script seshi's cloud hooks run")
      : plannedText(change.path, change.text ?? "", "seshi's cloud hooks"),
  );
}
