import { existsSync, lstatSync, readlinkSync, rmSync, statSync } from "node:fs";
import { dirname, posix, win32 } from "node:path";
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

/** Why `bin` (links already resolved) cannot be run as every user, or undefined when it can: on
 * macOS and Linux it, and every folder above it, must be owned by root and writable by no one
 * else. Otherwise whoever can write one could replace the binary, and it would run as every other
 * user at their login and in their agents' hooks (`/usr/local/bin` is the Homebrew user's on
 * Intel Macs). On Windows it must be under Program Files. */
export function unsafeBinary(
  bin: string,
  platform: NodeJS.Platform,
  options: {
    env?: Record<string, string | undefined>;
    stat?: (path: string) => { mode: number; uid: number } | undefined;
  } = {},
): string | undefined {
  const stat =
    options.stat ??
    ((path: string) => {
      try {
        const s = statSync(path);
        return { mode: s.mode, uid: s.uid };
      } catch {
        return undefined;
      }
    });
  if (platform === "win32") {
    // Whether a Windows folder lets users replace a file takes its ACL to tell; Program Files
    // is administrators' only, so the binary must be there.
    const env = options.env ?? {};
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramW6432]
      .filter((r): r is string => typeof r === "string" && r !== "")
      .map((r) => `${r.replace(/[\\/]+$/, "").toLowerCase()}\\`);
    // `..` resolved first, so `C:\Program Files\..\Users\...` is not taken for Program Files;
    // and the file must be there now, so no one can put one there after the task is registered.
    const path = win32.normalize(bin).toLowerCase();
    if (roots.length > 0 && roots.some((r) => path.startsWith(r))) {
      return stat(bin) === undefined ? `${bin} does not exist` : undefined;
    }
    return `${bin} is not under Program Files, where only administrators can change it`;
  }
  let path = bin;
  for (;;) {
    const s = stat(path);
    if (s === undefined) return `${path} does not exist`;
    const sticky = (s.mode & 0o1000) !== 0 && path !== bin;
    if (s.uid !== 0) return `${path} is not owned by root`;
    if ((s.mode & 0o022) !== 0 && !sticky) return `${path} can be written by its group or others`;
    const parent = dirname(path);
    if (parent === path) return undefined;
    path = parent;
  }
}

/** Why a folder that `managed install` writes into would be unsafe or unreadable for other users,
 * or undefined when it is fine (POSIX only; Windows folders get their ACL set instead). Every
 * folder on the way, from `/` down, must be owned by root, not writable by group or others
 * (sticky folders such as /tmp aside), and searchable by everyone. A link on the way is followed
 * where it points, so each folder the kernel walks through is checked, links to links included.
 * Folders that do not exist yet are skipped: install makes them `0755`. Install refuses rather
 * than changing the mode of a folder it did not make. */
export function unsafeFolder(
  dir: string,
  options: { lstat?: (path: string) => FolderEntry | undefined } = {},
): string | undefined {
  const lstat = options.lstat ?? realLstat;
  const rule = (path: string, s: FolderEntry): string | undefined => {
    const sticky = (s.mode & 0o1000) !== 0;
    if (s.uid !== 0) return `${path} is not owned by root`;
    if ((s.mode & 0o022) !== 0 && !sticky) return `${path} can be written by its group or others`;
    if ((s.mode & 0o001) === 0) {
      return `${path} cannot be searched by other users (mode ${(s.mode & 0o7777).toString(8)})`;
    }
    return undefined;
  };
  // Walked a name at a time as the kernel does, `.` and `..` included: `private/..` still needs
  // `private` searchable, so nothing is normalized away before it is checked.
  const walk = (from: string, names: string[], links: number): string | undefined => {
    if (links > 40) return `${dir} goes through too many links`;
    let at = from;
    for (const [i, name] of names.entries()) {
      if (name === "" || name === ".") continue;
      if (name === "..") {
        at = dirname(at);
        continue;
      }
      const next = posix.join(at, name);
      const s = lstat(next);
      if (s === undefined) return undefined;
      if (s.link !== undefined) {
        const target = s.link.startsWith("/") ? "/" : at;
        return walk(target, [...s.link.split("/"), ...names.slice(i + 1)], links + 1);
      }
      const bad = rule(next, s);
      if (bad !== undefined) return bad;
      at = next;
    }
    return undefined;
  };
  const top = lstat("/");
  const problem = top === undefined ? undefined : rule("/", top);
  if (problem !== undefined) return problem;
  if (!dir.startsWith("/")) return `${dir} is not an absolute path`;
  // The path as given, not normalized: `/opt/private/../x` enters /opt/private too.
  return walk("/", dir.split("/"), 0);
}

/** A folder's mode and owner, and where it points when it is a link. */
export type FolderEntry = { mode: number; uid: number; link?: string };

function realLstat(path: string): FolderEntry | undefined {
  try {
    const s = lstatSync(path);
    return s.isSymbolicLink()
      ? { mode: s.mode, uid: s.uid, link: readlinkSync(path) }
      : { mode: s.mode, uid: s.uid };
  } catch {
    return undefined;
  }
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
