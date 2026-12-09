/** Where Devin CLI keeps its files. Imports only `node:`, so `seshi hook` can load it. */

import { readFileSync, readlinkSync } from "node:fs";
import { basename, isAbsolute, posix, win32 } from "node:path";
import type { CaptureHost } from "@seshi/kit";

const joiner = (host: CaptureHost) => (host.platform === "win32" ? win32.join : posix.join);

/** Devin's data folder: `$XDG_DATA_HOME/devin/cli` (`~/.local/share/devin/cli`), or
 * `%APPDATA%\devin\cli` on Windows. */
export function devinDataDir(host: CaptureHost): string {
  const at = joiner(host);
  if (host.platform === "win32") {
    return at(host.env.APPDATA || at(host.home, "AppData", "Roaming"), "devin", "cli");
  }
  return at(host.env.XDG_DATA_HOME || at(host.home, ".local", "share"), "devin", "cli");
}

/** Devin's config folder, which holds `config.json` and `skills/`: `$XDG_CONFIG_HOME/devin`
 * (`~/.config/devin`), or `%APPDATA%\devin` on Windows. */
export function devinConfigDir(host: CaptureHost): string {
  const at = joiner(host);
  if (host.platform === "win32") {
    return at(host.env.APPDATA || at(host.home, "AppData", "Roaming"), "devin");
  }
  return at(host.env.XDG_CONFIG_HOME || at(host.home, ".config"), "devin");
}

/** Devin's session database: in `$DEVIN_SESSIONS_DIR` when set, else in its data folder. */
export function devinDatabasePath(host: CaptureHost): string {
  const moved = host.env.DEVIN_SESSIONS_DIR;
  const dir = moved && isAbsolute(moved) ? moved : devinDataDir(host);
  return joiner(host)(dir, "sessions.db");
}

/** The key seshi files a Devin session under. Devin names sessions with two words, unique on one
 * install only, so the key adds the start of the install's own id: `dawn-lilac.3fa2c1d0`. */
export function devinSessionKey(name: string, host: CaptureHost): string {
  let install = "";
  try {
    install = readFileSync(joiner(host)(devinDataDir(host), "installation_id"), "utf8");
  } catch {}
  const prefix = install
    .replace(/[^0-9a-f]/gi, "")
    .slice(0, 8)
    .toLowerCase();
  return prefix ? `${name}.${prefix}` : name;
}

/** The Devin session name in a key `devinSessionKey` made. */
export function devinSessionName(key: string): string {
  return key.replace(/\.[0-9a-f]{8}$/, "");
}

/** The Devin release installed here, from the install's `_versions/current` link; undefined
 * where Devin was installed another way (Homebrew). Its sessions do not say which ran them. */
export function devinVersion(host: CaptureHost): string | undefined {
  try {
    const target = basename(readlinkSync(joiner(host)(devinDataDir(host), "_versions", "current")));
    return /^\d+(\.\d+)+/.test(target) ? target : undefined;
  } catch {
    return undefined;
  }
}
