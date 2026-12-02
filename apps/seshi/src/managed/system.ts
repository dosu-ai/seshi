import { existsSync, rmSync, statSync } from "node:fs";
import { posix } from "node:path";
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
  return systemEntries(context).every((e) => existsSync(e));
}
