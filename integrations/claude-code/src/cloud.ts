/** Capturing a repository's Claude Code cloud sessions (claude.ai/code, `claude --cloud`,
 * routines), which run in a VM no laptop hook reaches and whose files are gone with it.
 *
 * Claude Code runs a repository's own `.claude/settings.json` hooks in a cloud session, so
 * `seshi capture install claude-code --cloud` commits two files to the repository:
 *
 * - `.claude/seshi-cloud.sh`, which does nothing unless `CLAUDE_CODE_REMOTE` is `true` (only
 *   in a cloud session: on a laptop the person's own hooks capture). On SessionStart it installs
 *   the seshi release that wrote it when the VM has none, and signs in with `--proxy-auth`; on
 *   every event it hands the payload to `seshi hook claude-code <event>`.
 * - seshi's hooks in `.claude/settings.json`, each running that script.
 *
 * No secret is committed: the token reaches the server as the cloud environment's network
 * secret, which the environment's proxy adds to each request to the server's host.
 *
 * seshi's Claude Code plugin does the same for an org that enables it in server-managed settings
 * instead: its hooks run `pluginScript()` (`plugin/hooks/capture.sh`), which shares the script's
 * body and reads the server from the settings' `env`. */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type FileChange,
  jsonText,
  type PlannedFile,
  plannedText,
  readJsonConfig,
} from "@seshi/kit";
import { AGENT, CLAUDE_CODE_EVENTS } from "./capture";

export const CLOUD_SCRIPT = ".claude/seshi-cloud.sh";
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

export function cloudScript(server: string, version: string): string {
  if (!SAFE_SERVER.test(server)) throw new Error(`'${server}' cannot go in the hook script`);
  if (!SAFE_VERSION.test(version)) throw new Error(`'${version}' is not a seshi version`);
  // The host to read, and a hash of the whole URL so that no two servers share a directory.
  const key = createHash("sha256").update(server).digest("hex").slice(0, 16);
  const host = new URL(server).hostname.replace(/[^A-Za-z0-9.-]/g, "_");
  return `#!/bin/sh
# Written by \`seshi capture install ${AGENT} --cloud\`: captures this repository's Claude Code
# cloud sessions to ${server}. It does nothing outside a cloud session.
# The cloud environment needs ${new URL(server).host} in its allowed domains and a network secret
# for that host holding a seshi token (Authorization: Bearer <token>). Nothing secret is here.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exit 0
server='${server}'
version='${version}'
event="$1"
${cloudCapture(`${host}-${key}`)}`;
}

/** The script seshi's Claude Code plugin runs on each event, `plugin/hooks/capture.sh`, which
 * `capture.test.ts` keeps equal to this. Outside a cloud session it is the plugin's hook as on a
 * laptop. In one, it captures as `cloudScript` does, to the server the org sets as `SESHI_SERVER`
 * in its managed settings' `env` (a name seshi's CLI reads as its server, and the server ignores),
 * installing the seshi release named by `DOSU_SESHI_VERSION` (not a `SESHI_` name: seshi's CLI
 * refuses a `SESHI_*` variable that is not one of its settings). */
export function pluginScript(): string {
  return `#!/bin/sh
# seshi's Claude Code plugin runs this on each of Claude Code's events. It is pluginScript() in
# integrations/claude-code/src/cloud.ts: change it there.
event="$1"
# Outside a cloud session, the plugin's hook as it always was.
[ "$CLAUDE_CODE_REMOTE" = "true" ] || exec seshi hook ${AGENT} "$event"
# A repository with seshi's own cloud hooks (seshi capture install ${AGENT} --cloud) captures
# through them: both would upload each session twice.
[ -f "$CLAUDE_PROJECT_DIR/${CLOUD_SCRIPT}" ] && exit 0
# The server and the seshi release come from the org's managed settings (env). The token does
# not: it is the cloud environment's network secret for the server's host.
server="$SESHI_SERVER"
[ -n "$server" ] || exit 0
version="\${DOSU_SESHI_VERSION:-latest}"
# The folder cloudScript() names for this server: its host, and a hash of the whole URL.
host=\${server#*://}
host=\${host%%[/?#]*}
host=$(printf '%s' "\${host%:[0-9]*}" | tr -c 'A-Za-z0-9.-' _)
key=$(printf '%s' "$server" | { sha256sum || shasum -a 256; } 2>/dev/null | cut -c1-16)
[ \${#key} -eq 16 ] || { echo "seshi: found neither sha256sum nor shasum" >&2; exit 0; }
${cloudCapture("$host-$key")}`;
}

/** What both scripts do in a cloud session once `server`, `version` and `event` are set: sign in
 * on SessionStart, then hand each event to seshi, in the folders `seshi-cloud-<name>`. */
function cloudCapture(name: string): string {
  return `# Every seshi command here uploads to this server, with a CLI config, capture state, spool and
# uploader of its own, kept apart from those of any other server: nothing another seshi on the
# VM set up reads or sends these sessions.
SESHI_SERVER="$server"
XDG_CONFIG_HOME="$HOME/.config/seshi-cloud-${name}"
XDG_STATE_HOME="$HOME/.local/state/seshi-cloud-${name}"
export SESHI_SERVER XDG_CONFIG_HOME XDG_STATE_HOME
# Set once a sign-in to this server succeeded on this VM; no event is captured before then. A
# later SessionStart (resume, clear, compact) whose sign-in fails keeps it, so one failed retry
# does not stop the rest of the session.
ready="$XDG_STATE_HOME/signed-in"
if [ "$event" = SessionStart ]; then
  payload=$(cat)
  if ! command -v seshi >/dev/null 2>&1; then
    npm install -g "@dosu/seshi@$version" >/dev/null 2>&1 ||
      { echo "seshi: could not install @dosu/seshi@$version" >&2; exit 0; }
    command -v seshi >/dev/null 2>&1 ||
      { echo "seshi: installed @dosu/seshi@$version, but seshi is not on PATH" >&2; exit 0; }
  fi
  seshi login --server "$server" --proxy-auth >/dev/null || {
    echo "seshi: could not sign in to $server; is its host an allowed domain with a network secret?" >&2
    [ -f "$ready" ] || exit 0
  }
  mkdir -p "$XDG_STATE_HOME" && : >"$ready"
  printf '%s' "$payload" | seshi hook ${AGENT} SessionStart
  exit 0
fi
[ -f "$ready" ] || exit 0
command -v seshi >/dev/null 2>&1 || exit 0
seshi hook ${AGENT} "$event"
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
