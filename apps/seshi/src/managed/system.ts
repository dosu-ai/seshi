import { existsSync, lstatSync, readlinkSync, rmSync, statSync } from "node:fs";
import { dirname, posix, win32 } from "node:path";
import { changeableByOthers } from "@seshi/config";
import { writeFileAtomic } from "@seshi/kit";
import type { Exec } from "../capture-service";

/** The system-wide entry that runs `seshi managed reconcile` as each user, at login and hourly
 * (fleet rollout): a LaunchAgent every user loads (macOS), a global systemd user timer (Linux),
 * or a Task Scheduler task for the Users group (Windows). */
export const MANAGED_LAUNCHD_LABEL = "dev.seshi.managed";
export const MANAGED_SYSTEMD_UNIT = "seshi-managed.service";
export const MANAGED_SYSTEMD_TIMER = "seshi-managed.timer";
export const MANAGED_WINDOWS_TASK = "seshi-managed";
/** How often the entry reconciles, so an agent installed after login is wired up too. */
export const RECONCILE_INTERVAL_SECONDS = 3600;
/** BUILTIN\Users, by SID: the group's name is translated on non-English Windows. */
const USERS_SID = "S-1-5-32-545";

export interface SystemContext {
  platform: NodeJS.Platform;
  /** The absolute path of the seshi binary the entry runs. */
  bin: string;
  exec: Exec;
  /** Where LaunchAgents and systemd's global user units live; overridden by tests. */
  root?: string;
}

export interface SystemReport {
  entries: string[];
  changed: boolean;
  problems: string[];
  notes: string[];
}

const xml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const RECONCILE_ARGS = ["managed", "reconcile", "--quiet"] as const;

export function managedLaunchdPlist(bin: string): string {
  const args = [bin, ...RECONCILE_ARGS].map((w) => `    <string>${xml(w)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MANAGED_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>StartInterval</key>
  <integer>${RECONCILE_INTERVAL_SECONDS}</integer>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

const systemdWord = (w: string) =>
  /^[\w@%+=:,./-]+$/.test(w)
    ? w.replace(/%/g, "%%")
    : `"${w.replace(/(["\\])/g, "\\$1").replace(/%/g, "%%")}"`;

export function managedSystemdService(bin: string): string {
  return `[Unit]
Description=seshi: wire this user's coding agents up as the managed config says

[Service]
Type=oneshot
ExecStart=${[bin, ...RECONCILE_ARGS].map(systemdWord).join(" ")}
`;
}

export function managedSystemdTimer(): string {
  return `[Unit]
Description=seshi: reconcile this user's capture setup at login and hourly

[Timer]
OnStartupSec=30s
OnUnitActiveSec=${RECONCILE_INTERVAL_SECONDS}s

[Install]
WantedBy=timers.target
`;
}

const psString = (text: string) => `'${text.replace(/'/g, "''")}'`;

/** The PowerShell that registers the Windows task: at each user's logon and hourly, as that
 * user (the Users group, limited rights), hidden. */
export function managedWindowsScript(bin: string): string {
  return [
    `$action = New-ScheduledTaskAction -Execute ${psString(bin)} -Argument ${psString(RECONCILE_ARGS.join(" "))}`,
    "$logon = New-ScheduledTaskTrigger -AtLogOn",
    `$hourly = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Seconds ${RECONCILE_INTERVAL_SECONDS})`,
    `$principal = New-ScheduledTaskPrincipal -GroupId ${psString(USERS_SID)} -RunLevel Limited`,
    "$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 10)",
    `Register-ScheduledTask -TaskName ${psString(MANAGED_WINDOWS_TASK)} -Action $action -Trigger $logon,$hourly -Principal $principal -Settings $settings -Force | Out-Null`,
  ].join("; ");
}

/** The files (or, on Windows, the task's name) the system entry is made of. */
export function systemEntries(context: Pick<SystemContext, "platform" | "root">): string[] {
  const root = context.root ?? "/";
  switch (context.platform) {
    case "darwin":
      return [posix.join(root, "Library/LaunchAgents", `${MANAGED_LAUNCHD_LABEL}.plist`)];
    case "win32":
      return [MANAGED_WINDOWS_TASK];
    default: {
      const dir = posix.join(root, "etc/systemd/user");
      return [posix.join(dir, MANAGED_SYSTEMD_UNIT), posix.join(dir, MANAGED_SYSTEMD_TIMER)];
    }
  }
}

async function run(context: SystemContext, words: string[]): Promise<string | undefined> {
  try {
    const { code, output } = await context.exec(words);
    return code === 0 ? undefined : `${words.join(" ")} exited ${code}: ${output.trim()}`;
  } catch (err) {
    return `${words.join(" ")}: ${(err as Error).message}`;
  }
}

/** The user at the Mac's console, if one is signed in: their LaunchAgent is loaded now rather
 * than at their next login. */
function consoleUid(): number | undefined {
  try {
    const uid = statSync("/dev/console").uid;
    return uid === 0 ? undefined : uid;
  } catch {
    return undefined;
  }
}

export async function installSystemEntry(
  context: SystemContext,
  options: { consoleUid?: number | null } = {},
): Promise<SystemReport> {
  const entries = systemEntries(context);
  const problems: string[] = [];
  const notes: string[] = [];
  switch (context.platform) {
    case "darwin": {
      const [plist] = entries as [string];
      writeFileAtomic(plist, managedLaunchdPlist(context.bin), 0o644);
      const uid = options.consoleUid === null ? undefined : (options.consoleUid ?? consoleUid());
      if (uid !== undefined) {
        await run(context, ["launchctl", "bootout", `gui/${uid}`, plist]);
        const problem = await run(context, ["launchctl", "bootstrap", `gui/${uid}`, plist]);
        if (problem) problems.push(problem);
        else notes.push(`loaded for the user at the console (uid ${uid}); others get it at login`);
      } else {
        notes.push("every user gets it at their next login");
      }
      break;
    }
    case "win32": {
      const problem = await run(context, [
        "powershell.exe",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        managedWindowsScript(context.bin),
      ]);
      if (problem) problems.push(problem);
      notes.push("every user gets it at their next logon, and signed-in users within the hour");
      break;
    }
    default: {
      const [service, timer] = entries as [string, string];
      writeFileAtomic(service, managedSystemdService(context.bin), 0o644);
      writeFileAtomic(timer, managedSystemdTimer(), 0o644);
      const problem = await run(context, [
        "systemctl",
        "--global",
        "enable",
        MANAGED_SYSTEMD_TIMER,
      ]);
      if (problem) problems.push(problem);
      notes.push(
        "every user gets it at their next login; a user signed in now can run seshi managed reconcile",
      );
    }
  }
  return { entries, changed: true, problems, notes };
}

export async function uninstallSystemEntry(
  context: SystemContext,
  options: { consoleUid?: number | null } = {},
): Promise<SystemReport> {
  const entries = systemEntries(context);
  const problems: string[] = [];
  switch (context.platform) {
    case "darwin": {
      const [plist] = entries as [string];
      if (!existsSync(plist)) return { entries, changed: false, problems, notes: [] };
      const uid = options.consoleUid === null ? undefined : (options.consoleUid ?? consoleUid());
      if (uid !== undefined) await run(context, ["launchctl", "bootout", `gui/${uid}`, plist]);
      rmSync(plist, { force: true });
      return { entries, changed: true, problems, notes: [] };
    }
    case "win32": {
      const problem = await run(context, [
        "schtasks",
        "/Delete",
        "/F",
        "/TN",
        MANAGED_WINDOWS_TASK,
      ]);
      return {
        entries,
        changed: problem === undefined,
        problems: problem && !/cannot find|does not exist/i.test(problem) ? [problem] : [],
        notes: [],
      };
    }
    default: {
      if (!entries.some((e) => existsSync(e)))
        return { entries, changed: false, problems, notes: [] };
      const problem = await run(context, [
        "systemctl",
        "--global",
        "disable",
        MANAGED_SYSTEMD_TIMER,
      ]);
      if (problem) problems.push(problem);
      for (const entry of entries) rmSync(entry, { force: true });
      return { entries, changed: true, problems, notes: [] };
    }
  }
}

export async function systemEntryInstalled(context: SystemContext): Promise<boolean> {
  if (context.platform === "win32") {
    return (await run(context, ["schtasks", "/Query", "/TN", MANAGED_WINDOWS_TASK])) === undefined;
  }
  const entries = systemEntries(context);
  if (!entries.every((e) => existsSync(e))) return false;
  if (context.platform !== "darwin") {
    // Enabled for every user: systemctl --global links the timer into timers.target.wants.
    const dir = posix.dirname(entries[1] as string);
    return existsSync(posix.join(dir, "timers.target.wants", MANAGED_SYSTEMD_TIMER));
  }
  return true;
}

/** A path's mode and owner, and where it points when it is a link. */
export type PathEntry = { mode: number; uid: number; link?: string };
type Lstat = (path: string) => PathEntry | undefined;

function realLstat(path: string): PathEntry | undefined {
  try {
    const s = lstatSync(path);
    return s.isSymbolicLink()
      ? { mode: s.mode, uid: s.uid, link: readlinkSync(path) }
      : { mode: s.mode, uid: s.uid };
  } catch {
    return undefined;
  }
}

/** Why a path that every user's seshi reads or runs would be unsafe or out of their reach, or
 * undefined when it is fine (macOS and Linux). Each folder on the way from `/`, and the path
 * itself, must be one only root can change (`changeableByOthers`) and that others may search or
 * run. A link on the way is followed where it points, so each folder the kernel walks through is
 * checked, links to links included; `.` and `..` are walked too, not normalized away, since
 * `private/..` still needs `private` searchable. A link must be root's itself, since whoever owns
 * a link in a sticky folder such as `/tmp` can swap it later. A path that does not exist yet passes
 * unless `mustExist`, as long as the folder it would go in is root's alone: install makes its
 * missing folders `0755`, and in a folder others can write (even a sticky one) someone could put a
 * link there first. */
export function unsafePath(
  path: string,
  options: { lstat?: Lstat; mustExist?: boolean } = {},
): string | undefined {
  const lstat = options.lstat ?? realLstat;
  const rule = (at: string, s: PathEntry): string | undefined =>
    changeableByOthers(at, s, [0]) ??
    ((s.mode & 0o001) === 0
      ? `${at} cannot be ${(s.mode & 0o170000) === 0o040000 ? "searched" : "run"} by other users (mode ${(s.mode & 0o7777).toString(8)})`
      : undefined);
  const walk = (from: string, names: string[], links: number): string | undefined => {
    if (links > 40) return `${path} goes through too many links`;
    let at = from;
    for (const [i, name] of names.entries()) {
      if (name === "" || name === ".") continue;
      if (name === "..") {
        at = dirname(at);
        continue;
      }
      const next = posix.join(at, name);
      const s = lstat(next);
      if (s === undefined) {
        if (options.mustExist) return `${next} does not exist`;
        const parent = lstat(at);
        return parent !== undefined && (parent.mode & 0o022) !== 0
          ? `${next} does not exist and ${at} can be written by others: make ${next} first, owned by root`
          : undefined;
      }
      if (s.link !== undefined) {
        if (s.uid !== 0) return `${next} is a link owned by uid ${s.uid}, not root`;
        const target = s.link.startsWith("/") ? "/" : at;
        return walk(target, [...s.link.split("/"), ...names.slice(i + 1)], links + 1);
      }
      const bad = rule(next, s);
      if (bad !== undefined) return bad;
      at = next;
    }
    return undefined;
  };
  if (!path.startsWith("/")) return `${path} is not an absolute path`;
  const top = lstat("/");
  return (top === undefined ? undefined : rule("/", top)) ?? walk("/", path.split("/"), 0);
}

/** Why `bin` cannot be run as every user, or undefined when it can. On macOS and Linux it must
 * pass `unsafePath` and exist: otherwise whoever can change it, or a folder above it, could
 * replace it, and it would run as every other user at their login and in their agents' hooks
 * (`/usr/local/bin` is the Homebrew user's on Intel Macs). On Windows it must exist under Program
 * Files. */
export function unsafeBinary(
  bin: string,
  platform: NodeJS.Platform,
  options: { env?: Record<string, string | undefined>; lstat?: Lstat } = {},
): string | undefined {
  const lstat = options.lstat ?? realLstat;
  if (platform !== "win32") return unsafePath(bin, { lstat, mustExist: true });
  // Whether a Windows folder lets users replace a file takes its ACL to tell; Program Files is
  // administrators' only, so the binary must be there.
  const env = options.env ?? {};
  const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]
    .filter((r): r is string => typeof r === "string" && r !== "")
    .map((r) => `${r.replace(/[\\/]+$/, "").toLowerCase()}\\`);
  // `..` resolved first, so `C:\Program Files\..\Users\...` is not taken for Program Files;
  // and the file must be there now, so no one can put one there after the task is registered.
  const path = win32.normalize(bin).toLowerCase();
  if (roots.length === 0 || !roots.some((r) => path.startsWith(r))) {
    return `${bin} is not under Program Files, where only administrators can change it`;
  }
  return lstat(bin) === undefined ? `${bin} does not exist` : undefined;
}

/** BUILTIN\Administrators, NT AUTHORITY\SYSTEM and BUILTIN\Users, by SID. */
const ADMINS_SID = "*S-1-5-32-544";
const SYSTEM_SID = "*S-1-5-18";

/** The icacls commands that make a Windows folder administrators' only: ProgramData lets any user
 * create files in a folder there, so one could plant a managed config before it is installed, or
 * own a file in it and keep changing it. Its owner becomes Administrators, every grant it had is
 * dropped and inheritance from ProgramData cut, users may only read, and what is in it is reset
 * to that. */
export function windowsLockdown(dir: string): string[][] {
  return [
    ["icacls", dir, "/setowner", ADMINS_SID, "/T", "/C", "/Q"],
    // Drops every explicit grant (one a user who made the folder first gave themselves), leaving
    // only what ProgramData passes down, which the next command cuts.
    ["icacls", dir, "/reset", "/Q"],
    [
      "icacls",
      dir,
      "/inheritance:r",
      "/grant:r",
      `${ADMINS_SID}:(OI)(CI)F`,
      `${SYSTEM_SID}:(OI)(CI)F`,
      `*${USERS_SID}:(OI)(CI)RX`,
      "/Q",
    ],
    ["icacls", `${dir}\\*`, "/reset", "/T", "/C", "/Q"],
  ];
}
