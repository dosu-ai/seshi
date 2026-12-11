/** Where Devin CLI keeps its files. Imports only `node:`, so `seshi hook` can load it. */

import { readFileSync, readlinkSync } from "node:fs";
import { basename, posix, win32 } from "node:path";
import type { CaptureHost } from "@seshi/kit";

const joiner = (host: CaptureHost) => (host.platform === "win32" ? win32.join : posix.join);

export function devinDataDir(host: CaptureHost): string {
  const at = joiner(host);
  if (host.platform === "win32") {
    return at(host.env.APPDATA || at(host.home, "AppData", "Roaming"), "devin", "cli");
  }
  return at(host.env.XDG_DATA_HOME || at(host.home, ".local", "share"), "devin", "cli");
}

/** Holds `config.json` and `skills/`. */
export function devinConfigDir(host: CaptureHost): string {
  const at = joiner(host);
  if (host.platform === "win32") {
    return at(host.env.APPDATA || at(host.home, "AppData", "Roaming"), "devin");
  }
  return at(host.env.XDG_CONFIG_HOME || at(host.home, ".config"), "devin");
}

/** `DEVIN_SESSIONS_DIR` moves it to `<dir>/cli/`. Devin resolves a relative one against the
 * folder it runs in, which hooks get as `DEVIN_PROJECT_DIR`; without that it is not followed. */
export function devinDatabasePath(host: CaptureHost): string {
  const path = host.platform === "win32" ? win32 : posix;
  const moved = host.env.DEVIN_SESSIONS_DIR;
  const from = host.env.DEVIN_PROJECT_DIR;
  const dir = !moved
    ? undefined
    : path.isAbsolute(moved)
      ? moved
      : from
        ? path.resolve(from, moved)
        : undefined;
  return dir ? path.join(dir, "cli", "sessions.db") : path.join(devinDataDir(host), "sessions.db");
}

/** The start of the install's id. Throws when Devin has not written it: a key without it would
 * file the session apart from its later turns. */
export function devinInstall(host: CaptureHost): string {
  const file = joiner(host)(devinDataDir(host), "installation_id");
  let install = "";
  try {
    install = readFileSync(file, "utf8");
  } catch {}
  const prefix = install
    .replace(/[^0-9a-f]/gi, "")
    .slice(0, 8)
    .toLowerCase();
  if (prefix.length < 8) throw new Error(`no Devin install id in ${file}`);
  return prefix;
}

/** Devin's two-word session names are unique on one install only, so the key adds the
 * install's id: `dawn-lilac.3fa2c1d0`. */
export function devinSessionKey(name: string, host: CaptureHost, install = devinInstall(host)) {
  return `${name}.${install}`;
}

export function devinSessionName(key: string): string {
  return key.replace(/\.[0-9a-f]{8}$/, "");
}

/** The installed release, from the `_versions/current` link; undefined for other installs
 * (Homebrew). For a session that names no release. */
export function devinVersion(host: CaptureHost): string | undefined {
  try {
    const target = basename(readlinkSync(joiner(host)(devinDataDir(host), "_versions", "current")));
    return /^\d+(\.\d+)+/.test(target) ? target : undefined;
  } catch {
    return undefined;
  }
}
