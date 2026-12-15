# Rolling seshi out to a managed fleet (MDM/UEM)

For IT admins who deploy seshi to every developer machine with Jamf, Iru (formerly Kandji), Intune, Workspace
ONE or any tool that can run a script as root (or SYSTEM). Nobody has to set seshi up by hand:
the MDM installs it once per machine, and each developer's agents are wired up when they log in.

```
MDM (as root)                                each user, at login and hourly
──────────────                               ──────────────────────────────
install.sh --dir /opt/seshi/bin              seshi managed reconcile
seshi managed install --config managed.toml    ├─ reads /…/seshi/managed.toml under their own config
  ├─ /…/seshi/managed.toml   (0644, root)      ├─ wires up the agents it names (capture install)
  ├─ /…/seshi/org-key        (optional)        ├─ adds the uploader service, if asked
  └─ a login entry for every user              └─ records the outcome for seshi managed status
```

| Piece | macOS | Linux | Windows |
|---|---|---|---|
| Binary | `/opt/seshi/bin/seshi` (linked from `/usr/local/bin`) | `/opt/seshi/bin/seshi` (linked from `/usr/local/bin`) | `C:\Program Files\seshi\seshi.exe` |
| Managed config | `/Library/Application Support/seshi/managed.toml` | `/etc/seshi/managed.toml` | `%ProgramData%\seshi\managed.toml` |
| Login entry | LaunchAgent `/Library/LaunchAgents/dev.seshi.managed.plist` | systemd user timer `/etc/systemd/user/seshi-managed.timer`, enabled `--global` | Task Scheduler task `seshi-managed` for the Users group |

The login entry runs `seshi managed reconcile --quiet` as the signed-in user (never as root) at
each login and every hour, so an agent installed after login is picked up within the hour.

## 1. Write the managed config

`managed.toml` is the [CLI config](config.md#the-clis-config) every user on the machine reads,
plus a `[managed]` table about the rollout. [`deploy/mdm/managed.example.toml`](../deploy/mdm/managed.example.toml)
is a commented starting point:

```toml
server = "https://seshi.acme.internal"

[capture]
remotes = ["github.com/acme"]            # only the company's repos are captured
exclude = ["acme/legal", "~/personal"]   # added to the server's own exclude list

[labels]
team = { env = "ACME_TEAM" }

[managed]
agents = ["claude-code", "codex", "cursor"]   # every agent seshi captures, when left out
service = true                                 # keep the uploader running between sessions
```

Try it on your own machine before rolling it out, without installing anything:

```sh
SESHI_MANAGED_CONFIG=./managed.toml seshi config show --cli --origin   # what each user would get
SESHI_MANAGED_CONFIG=./managed.toml seshi managed reconcile --dry-run  # what their agents would get
```

### What the managed config decides, and what users still can

| Setting | Rule |
|---|---|
| `server`, `[serverless]` | **Managed wins.** A user's own `server` or `[serverless]` is not used (with a warning) |
| `capture.remotes` | **Managed wins.** The org rule: only repos with a matching remote are captured |
| `capture.exclude`, `capture.redact_tool_calls` | **Added together.** The user may add entries, never remove the managed ones |
| `[[capture.paths]]`, `[[labels.paths]]` | **Added together.** Folder rules from both; the longest folder still wins |
| `capture.enabled`, `[labels]`, `theme`, `keychain`, `user`, `[search]` | **Defaults.** The user's own config may change them |

So a developer can still turn capture off for a session, a folder or everything
(`seshi capture off`, [capture.md](capture.md#what-is-captured)), and a repo can still opt out
with its own `.seshi/config.toml`; nobody can send sessions to another server or capture
repos outside `capture.remotes`. `SESHI_*` variables and `--set` still go over everything for one
run, so the managed config sets up a fleet; it is not a lock against a machine's own user, who
could also uninstall seshi.

`seshi config show --cli --origin` names the managed file for every value it set, and
`seshi config check --cli` checks both files.

### Who may write it

seshi reads the managed config only when it is owned by root (or by the user reading it, on a
machine of their own) and not writable by its group or others. Otherwise every command says so
and hooks capture nothing until it is fixed, as they do for a user config that cannot be read.
On Windows, `%ProgramData%\seshi\` gets its rights from ProgramData: administrators write,
users read. `seshi managed install` writes the file that way.

## 2. Signing in

Sessions are uploaded with a credential. There are two ways to get one onto a fleet.

**With an IdP (recommended).** Configure the server's IdP ([server.md](server.md#setting-up-who-may-call-it)).
No Okta or Entra? Google Workspace or a GitHub organization works the same way
([server.md](server.md#sign-in-without-okta-or-entra-google-or-github)): the managed config
still only names the server.
Each developer signs in once with `seshi login` (the device flow: a URL and a code, in any
browser). Until then capture runs and sessions wait on the machine; they upload after sign-in.
`seshi capture status`, the agents' status lines and `seshi managed status` all say
`not signed in`, so you can find who has not signed in yet. No secret goes through the MDM, and
every session's owner is verified.

**With the org key (no sign-in).** Put the server's org key in a file named `org-key` beside
`managed.toml` (`seshi managed install --org-key <file>` copies it there). A user who has not signed in uploads with it, stating their username
as `seshi login --key` does (`user` in the config, else `git config user.email`, else the OS user),
and only to the server the managed config names. Nobody signs in; sessions are recorded as
`owner_basis: claimed`. The org key can write as any username and read every org session, so
every machine holds that power: use it when you have no IdP, keep the file root-owned and
`0644` (users must read it), and rotate it with `seshi admin init --rotate-org-key` when a
machine leaves the fleet, then push the new file. A user's own `seshi login` always wins over it.

`seshi whoami` shows which one a machine uses.

## 3. Deploy

The binary and the managed config are installed as root; `seshi managed install` checks the
config before writing anything and refuses one that would not load.

```sh
seshi managed install --config managed.toml [--org-key org-key] [--bin /opt/seshi/bin/seshi] [--dry-run] [--json]
```

It writes the managed config (and the org key, as `org-key` in the same folder), adds the login
entry and, on macOS, loads it for the user at the console at once. Anyone else gets it at their
next login. Run it again to change the config: it replaces the file and the entry. `--bin` is
the binary the entry runs (the running seshi by default).

Every user runs that binary, at login and in their agents' hooks, so `install` refuses one that
anyone but root could replace: the file and every folder above it must be root's and writable by
no one else. `/usr/local/bin` is not, on an Intel Mac with Homebrew (it belongs to whoever
installed Homebrew), which is why the scripts install to `/opt/seshi/bin` and only link
`/usr/local/bin/seshi` to it. On Windows, `install` makes the managed config's folder (and the
org key's) Administrators' own with `icacls`, users reading only: ProgramData otherwise lets any
user create a file there, and so plant a managed config before it is installed.

The scripts in [`deploy/mdm/`](../deploy/mdm/) do all of it in one go: install the binary with
the [install script](install.md), write the managed config, and run `seshi managed install`.

### Jamf Pro (macOS)

1. **Settings → Scripts → New**: paste [`deploy/mdm/macos.sh`](../deploy/mdm/macos.sh). Edit
   the managed config in it. Parameter 4 is the seshi version (the latest by default; pin it, so
   every Mac runs the release you tested), Parameter 5 the org key, if you use one. Jamf passes
   parameters on the script's command line, where any user signed in to the Mac can see them
   while it runs; to keep the org key off it, put the key file on Macs another way (a package
   that installs it root-owned, `0644`) and leave Parameter 5 empty.
2. **Computers → Policies → New**: add the script, trigger *Recurring Check-in* (or *Enrollment
   Complete*), execution frequency *Once per computer*, and scope it to your developers' Macs.
   To change the config later, edit the script and flush the policy's logs.
3. For compliance, add an **Extension Attribute** (script) that reports whether the machine is
   set up:

   ```sh
   #!/bin/sh
   user=$(stat -f %Su /dev/console)
   sudo -H -u "$user" /opt/seshi/bin/seshi managed status --json >/dev/null 2>&1
   case $? in 0) echo "<result>compliant</result>" ;; 8) echo "<result>attention</result>" ;; *) echo "<result>error</result>" ;; esac
   ```

### Iru, formerly Kandji (macOS)

Add a **Custom Script** Library Item with [`deploy/mdm/macos.sh`](../deploy/mdm/macos.sh) as
the audit-and-enforce script, run *Once per device*; it is safe to run again, so a changed
managed config goes out by running it once more. Iru has no script parameters: set
`SESHI_VERSION` and `ORG_KEY` at the top of the script.

### Microsoft Intune (Windows)

1. **Devices → Scripts and remediations → Platform scripts → Add (Windows 10 and later)**: upload
   [`deploy/mdm/windows.ps1`](../deploy/mdm/windows.ps1) with *Run this script using the logged on
   credentials* **No** (it runs as SYSTEM) and *Run script in 64 bit PowerShell Host* **Yes**.
2. Assign it to your developers' device group.

   `seshi managed install` only registers a binary that already exists under Program Files,
   because the login task runs it as every user. It relies on the folder keeping Program Files'
   default permissions, where only administrators can write. Don't loosen them for
   `C:\Program Files\seshi`.
3. For compliance, a **Remediation** whose scripts run as the logged-on user. Intune remediates
   when detection exits 1, so detection maps every answer but compliant to 1:

   ```powershell
   & "$env:ProgramFiles\seshi\seshi.exe" managed status --json | Out-Null
   if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 1 }
   ```

   and remediation runs `& "$env:ProgramFiles\seshi\seshi.exe" managed reconcile; exit $LASTEXITCODE`.

### Intune (macOS) and Workspace ONE

Intune's **Devices → macOS → Shell scripts** and Workspace ONE's **Resources → Scripts** run
[`deploy/mdm/macos.sh`](../deploy/mdm/macos.sh) as root as they are; Workspace ONE's Windows
scripts run [`deploy/mdm/windows.ps1`](../deploy/mdm/windows.ps1) as System. Run as the signed-in
user, `seshi managed status --json` is the compliance check for both (Workspace ONE: a *Sensor*).

### Linux

Any configuration management tool (Ansible, Puppet, Chef, Salt, a Fleet script) runs
[`deploy/mdm/linux.sh`](../deploy/mdm/linux.sh) as root. The login entry is a systemd user
timer, enabled for every user with `systemctl --global`.

Without systemd, don't run `seshi managed install` or the script, since both need `systemctl`.
Deliver the files yourself instead:

1. Install the binary in a folder only root writes, such as `/opt/seshi/bin/seshi`.
2. Write the managed config to `/etc/seshi/managed.toml`, owned by root and mode `0644`, with
   `service = false` in `[managed]`. The uploader service is a systemd user unit too, and the
   hooks start the uploader when they need it.
3. If you use an org key, write it to `/etc/seshi/org-key`, owned by root and mode `0644`.
4. Run `/opt/seshi/bin/seshi managed reconcile --quiet` from each user's login profile, for
   example from `/etc/profile.d/seshi.sh`.

`seshi managed status` then reports the login entry as not installed: read that problem as expected there.

### Claude Code only

If Claude Code is the only agent you roll out, its own managed settings can carry seshi's hooks
too: the plugin in [`integrations/claude-code/plugin/`](../integrations/claude-code/plugin/) has
them, for a plugin marketplace or `managed-settings.json`. You still need the binary and the
managed config; leave `claude-code` out of `[managed] agents` so the hooks are not installed twice.

## 4. Check a machine

```sh
seshi managed status [--json]     # as the user
```

It names the managed config, whether the login entry is installed, each agent the config names
(`wired up`, `not wired up yet`, `not found here`, or why it cannot be), the uploader service,
and the sign-in (`signed in`, the org key, or `not signed in`). It exits 0
when everything is in place, 8 (`attention`) when something is not, and 3 when the managed
config cannot be used: a compliance check needs nothing more than the exit status. Run as root,
it reports only the machine's side.

The login entry runs with the OS's default environment, so it wires up each agent in its default
folder (`~/.claude`, `~/.codex`, …). A user who moves one with `CLAUDE_CONFIG_DIR`,
`CODEX_HOME`, `COPILOT_HOME` or `PI_CODING_AGENT_DIR` runs `seshi capture install` from their own
shell for that agent, adding `--service` when the uploader runs as a service so its sweep looks
there too (on macOS and Linux; a Windows task carries no environment).

`seshi managed reconcile [--dry-run] [--json]` does by hand what the login entry does. It refuses
to run as root: it writes into one user's agent configs, which must stay theirs.

## Changing and removing it

Change the managed config by running the deploy script (or `seshi managed install`) again; every
user's seshi reads the new file at once (hooks notice its change), and the next reconcile wires
up any agent it adds. Removing an agent from `[managed] agents` does not unwire it: run
`seshi capture uninstall <agent>` as the user.

```sh
sudo seshi managed uninstall
```

removes the login entry, the managed config and an org key kept beside it. Each user's agent
hooks stay until they run `seshi capture uninstall --service`; with no server any more, sessions
stay on the machine. Then delete the binary ([install.md](install.md#uninstalling)).

## Not yet

- macOS configuration profiles (a `.mobileconfig` payload read from managed preferences) and
  Windows Group Policy / registry settings: today the managed config is a file, which every MDM
  can write with a script.
- A signed `.pkg` and `.msi`: install with the install script.
- Per-machine enrollment tokens issued by the server, as a middle way between the org key and an
  IdP sign-in.
