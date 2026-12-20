# Fleet deployment (MDM)

Deploy Seshi across managed developer workstations using Jamf Pro, Iru (formerly Kandji), Microsoft Intune, Workspace ONE, or any configuration management tool that runs scripts as root or SYSTEM.

The MDM installs the binary and a managed configuration once per machine. A per-user login task automatically runs `seshi managed reconcile` at login and every hour to register hooks for each developer's installed agents.

```text
MDM (as root / SYSTEM)                        Each user (at login and hourly)
──────────────────────                        ───────────────────────────────
install.sh --dir /opt/seshi/bin               seshi managed reconcile
seshi managed install --config managed.toml     ├─ merges managed.toml with user CLI config
  ├─ /…/seshi/managed.toml (0644, root)         ├─ runs capture install for configured agents
  ├─ /…/seshi/org-key      (optional)           ├─ installs uploader service (if enabled)
  └─ system login entry for all users           └─ records status for seshi managed status
```

| Component | macOS | Linux | Windows |
|---|---|---|---|
| Binary | `/opt/seshi/bin/seshi` (symlinked in `/usr/local/bin`) | `/opt/seshi/bin/seshi` (symlinked in `/usr/local/bin`) | `C:\Program Files\seshi\seshi.exe` |
| Managed config | `/Library/Application Support/seshi/managed.toml` | `/etc/seshi/managed.toml` | `%ProgramData%\seshi\managed.toml` |
| Login entry | LaunchAgent `/Library/LaunchAgents/dev.seshi.managed.plist` | systemd user timer `/etc/systemd/user/seshi-managed.timer` (`--global`) | Task Scheduler task `seshi-managed` for the `Users` group |

The login entry runs `seshi managed reconcile --quiet` as the signed-in user (never as root) at login and hourly, automatically picking up newly installed coding agents.

## 1. Create the managed configuration

`managed.toml` uses the same schema as the [CLI configuration](config.md#the-clis-config) plus a `[managed]` section controlling fleet reconciliation. See [`deploy/mdm/managed.example.toml`](../deploy/mdm/managed.example.toml) for a commented template:

```toml
server = "https://seshi.acme.internal"

[capture]
remotes = ["github.com/acme"]            # capture only company repositories
exclude = ["acme/legal", "~/personal"]   # merged with the server's exclude list

[labels]
team = { env = "ACME_TEAM" }

[managed]
agents = ["claude-code", "codex", "cursor"]   # omit to wire all supported agents
service = true                                # keep the background uploader running
```

Test the configuration locally before deploying without modifying your machine:

```sh
# Preview the effective configuration each user will receive
SESHI_MANAGED_CONFIG=./managed.toml seshi config show --cli --origin

# Preview which agent files would be modified
SESHI_MANAGED_CONFIG=./managed.toml seshi managed reconcile --dry-run
```

### Precedence rules

| Setting | Precedence |
|---|---|
| `server`, `[serverless]` | **Managed overrides user.** User-level `server` or `[serverless]` settings are ignored with a warning. |
| `capture.remotes` | **Managed overrides user.** Only repositories matching the organization's allowed remotes are captured. |
| `capture.exclude`, `capture.redact_tool_calls` | **Merged.** Users can append additional entries but cannot remove managed entries. |
| `[[capture.paths]]`, `[[labels.paths]]` | **Merged.** Path rules from both configs combine; longest path prefix wins. |
| `capture.enabled`, `[labels]`, `theme`, `keychain`, `user`, `[search]` | **Defaults.** Users can override these in their own CLI config. |

Developers can still pause or disable capture for a session, directory, or globally (`seshi capture off`, see [What is captured](capture.md#what-is-captured)), and repositories can still opt out via `.seshi/config.toml`. However, users cannot redirect uploads to a different server or capture repositories outside `capture.remotes`.

> [!NOTE]
> `SESHI_*` environment variables and `--set` flags still override config for a single invocation. Managed config standardizes fleet deployment rather than acting as a tamper-proof lock against a local administrator.

Run `seshi config show --cli --origin` to inspect which file supplied each setting, and `seshi config check --cli` to validate both managed and user configs.

### File ownership and permissions

Seshi loads `managed.toml` only when it is owned by root (or by the reading user) and is not group- or world-writable. If permissions are insecure, every `seshi` command reports an error and capture hooks pause until fixed.

On Windows, `%ProgramData%\seshi\` inherits administrator-write, user-read ACLs (enforced explicitly by `seshi managed install`).

## 2. Choose an authentication method

Workstations require a credential to upload sessions. Two fleet options are supported:

### IdP authentication (recommended)

Configure an identity provider on the server ([Server authentication](server.md#setting-up-who-may-call-it)). Google Workspace and GitHub organizations work without Okta or Entra ([Google and GitHub sign-in](server.md#sign-in-without-okta-or-entra-google-or-github)).

- `managed.toml` contains only the `server` URL; no secret is distributed through your MDM.
- Each developer signs in once with `seshi login` via device authorization flow.
- Sessions captured before sign-in remain queued locally and upload once authenticated.
- `seshi capture status`, agent status lines, and `seshi managed status` report `not signed in` until completed.
- Every session's owner identity is cryptographically verified by the IdP.

### Shared organization key (zero-touch)

If you do not use an IdP, deploy the server's org key to an `org-key` file alongside `managed.toml` (`seshi managed install --org-key <file>`).

- Users who have not run `seshi login` upload automatically to the managed server, claiming their username from CLI `user`, `git config user.email`, or the OS username (`owner_basis: claimed`).
- An explicit `seshi login` always takes precedence over `org-key`.

> [!WARNING]
> The org key can write sessions as any username and read all `org`-visibility sessions. Keep `org-key` root-owned with mode `0644` (users must be able to read it). When a device leaves the fleet, rotate the key with `seshi admin init --rotate-org-key` and redistribute the updated file.

Run `seshi whoami` on any workstation to inspect the active authentication mode.

## 3. Deploy to workstations

Run `seshi managed install` as root or SYSTEM. It validates `managed.toml` before writing any files and aborts on configuration errors:

```sh
seshi managed install --config managed.toml \
  [--org-key org-key] \
  [--bin /opt/seshi/bin/seshi] \
  [--dry-run] \
  [--json]
```

This command writes `managed.toml` (and `org-key` if provided), installs the system-wide login entry, and on macOS loads the LaunchAgent immediately for the active console user. Re-run the command to push config updates.

> [!IMPORTANT]
> Because every user executes the registered binary at login and on agent hooks, `seshi managed install` rejects any binary path (or parent directory) writable by non-root users. On Intel Macs with Homebrew, `/usr/local/bin` is user-owned; install the binary to `/opt/seshi/bin/seshi` and symlink `/usr/local/bin/seshi` instead. On Windows, `install` locks `%ProgramData%\seshi\` permissions using `icacls` so standard users cannot pre-create a rogue `managed.toml`.

Complete end-to-end deployment scripts (binary install + config write + `managed install`) are available in [`deploy/mdm/`](../deploy/mdm/).

### Jamf Pro (macOS)

1. Go to **Settings -> Scripts -> New** and paste [`deploy/mdm/macos.sh`](../deploy/mdm/macos.sh). Edit the embedded `managed.toml`.
   - **Parameter 4:** Pin a tested Seshi version (defaults to latest).
   - **Parameter 5:** Optional org key. Because Jamf passes script parameters on the command line (visible to local users in `ps`), prefer delivering `org-key` via a separate root-owned `0644` package and leaving Parameter 5 empty.
2. Go to **Computers -> Policies -> New**, attach the script with trigger **Recurring Check-in** (or **Enrollment Complete**), frequency **Once per computer**, and scope to developer Macs. To update the config later, edit the script and flush policy logs.
3. Add a compliance **Extension Attribute** script:

   ```sh
   #!/bin/sh
   user=$(stat -f %Su /dev/console)
   sudo -H -u "$user" /opt/seshi/bin/seshi managed status --json >/dev/null 2>&1
   case $? in
     0) echo "<result>compliant</result>" ;;
     8) echo "<result>attention</result>" ;;
     *) echo "<result>error</result>" ;;
   esac
   ```

### Iru (formerly Kandji, macOS)

Create a **Custom Script** Library Item using [`deploy/mdm/macos.sh`](../deploy/mdm/macos.sh) as the audit-and-enforce script running **Once per device**. Because Iru does not support positional script parameters, set `SESHI_VERSION` and `ORG_KEY` directly at the top of the script. Re-run the script to distribute configuration changes.

### Microsoft Intune (Windows)

1. Go to **Devices -> Scripts and remediations -> Platform scripts -> Add (Windows 10 and later)** and upload [`deploy/mdm/windows.ps1`](../deploy/mdm/windows.ps1).
   - **Run this script using the logged on credentials:** `No` (runs as SYSTEM)
   - **Run script in 64 bit PowerShell Host:** `Yes`
2. Assign the script to your developer device group. Keep default `C:\Program Files\seshi` permissions (Administrators write, Users read), because `seshi managed install` refuses binaries outside protected system directories.
3. Add a **Remediation** running as the logged-on user:
   - **Detection script** (Intune triggers remediation on exit code `1`):

     ```powershell
     & "$env:ProgramFiles\seshi\seshi.exe" managed status --json | Out-Null
     if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 1 }
     ```

   - **Remediation script:**

     ```powershell
     & "$env:ProgramFiles\seshi\seshi.exe" managed reconcile
     exit $LASTEXITCODE
     ```

### Intune (macOS) and Workspace ONE

- **Intune macOS:** Upload [`deploy/mdm/macos.sh`](../deploy/mdm/macos.sh) under **Devices -> macOS -> Shell scripts** (runs as root).
- **Workspace ONE:** Deploy [`deploy/mdm/macos.sh`](../deploy/mdm/macos.sh) (macOS, as root) or [`deploy/mdm/windows.ps1`](../deploy/mdm/windows.ps1) (Windows, as SYSTEM) under **Resources -> Scripts**.
- **Compliance check:** Run `seshi managed status --json` as the signed-in user (configure as a *Sensor* in Workspace ONE).

### Linux

Run [`deploy/mdm/linux.sh`](../deploy/mdm/linux.sh) as root via Ansible, Puppet, Chef, Salt, or Fleet. The script installs a global systemd user timer (`systemctl --global`).

#### Linux without systemd

Do not run `seshi managed install` or `linux.sh` on systems without systemd. Instead, deploy the files directly:

1. Install the binary in a root-owned directory such as `/opt/seshi/bin/seshi`.
2. Write `/etc/seshi/managed.toml` (owned by root, mode `0644`) with `service = false` under `[managed]`. Hooks spawn the uploader on demand without a systemd unit.
3. If using an org key, write `/etc/seshi/org-key` (owned by root, mode `0644`).
4. Run `/opt/seshi/bin/seshi managed reconcile --quiet` from a global login profile such as `/etc/profile.d/seshi.sh`.

In this setup, `seshi managed status` reports the systemd login entry as missing. This warning is expected.

### Claude Code-only fleets

If your organization deploys only Claude Code, you can distribute Seshi's hooks through Claude Code's own managed settings or plugin marketplace using [`integrations/claude-code/plugin/`](../integrations/claude-code/plugin/). Still deploy the `seshi` binary and `managed.toml`, and omit `claude-code` from `[managed] agents` to avoid duplicate hook registration.

## 4. Check a machine

Run as the signed-in developer:

```sh
seshi managed status [--json]
```

The command reports the active managed config path, login entry status, per-agent hook state (`wired up`, `not wired up yet`, `not found here`, or error reason), uploader service status, and authentication state (`signed in`, org key, or `not signed in`).

| Exit code | Meaning |
|---|---|
| `0` | Machine is fully compliant. |
| `8` | Attention required (unregistered agent, missing sign-in, or service issue). |
| `3` | Managed configuration is invalid or unreadable. |

Running `seshi managed status` as root checks only the machine-level components.

To trigger reconciliation manually as a developer (refuses to run as root):

```sh
seshi managed reconcile [--dry-run] [--json]
```

> [!NOTE]
> The scheduled login entry runs with the OS default environment and configures default agent folders (`~/.claude`, `~/.codex`, etc.). Developers who customize `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, `GROK_HOME`, `XDG_DATA_HOME`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, or Oh My Pi's `PI_CONFIG_DIR`, `OMP_PROFILE` or `PI_PROFILE` should run `seshi capture install` from their own shell, adding `--service` if the uploader runs as a service so its sweep checks those folders too (macOS and Linux only; a Windows task carries no environment).

## Updating and removing

- **Update configuration:** Re-run your MDM deploy script or `seshi managed install`. Active hooks pick up `managed.toml` changes immediately, and the next reconcile registers any newly added agents.
- **Remove a single agent:** Removing an agent from `[managed] agents` does not automatically remove its existing hooks; run `seshi capture uninstall <agent>` as the user.
- **Uninstall fleet management:**

  ```sh
  sudo seshi managed uninstall
  ```

  This removes the login entry, `managed.toml`, and `org-key`. User-level agent hooks remain until each user runs `seshi capture uninstall --service`, after which you can delete the binary ([Uninstalling](install.md#uninstalling)).

## Planned capabilities

The following enterprise features are not yet supported:

- Native macOS configuration profiles (`.mobileconfig` managed preferences) and Windows Group Policy / registry configuration (currently managed via `managed.toml`).
- Signed `.pkg` and `.msi` installers (use the install scripts).
- Server-issued per-machine enrollment tokens as an intermediate option between the shared org key and interactive IdP sign-in.
