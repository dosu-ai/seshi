# Roll out Seshi with MDM

Install Seshi on every developer's machine from Jamf Pro, Iru (formerly Kandji), Microsoft Intune, Workspace ONE, or any tool that runs a script as root. Your script installs the program and one managed config for each machine. At every login, and once an hour, Seshi then sets up capture for the person who is signed in.

1. [Create the managed config](#create-the-managed-config).
2. Decide how people [sign in](#signing-in).
3. [Deploy the script](#deploy-the-script) with your MDM.
4. [Check a machine](#check-a-machine).

## Create the managed config

The managed config is a [CLI config](config-cli.md) with one more section, `[managed]`:

```toml
server = "https://seshi.acme.internal"

[capture]
remotes = ["github.com/acme"]            # Capture only company repositories
exclude = ["acme/legal", "~/personal"]   # Never capture these

[managed]
agents = ["claude-code", "codex", "cursor"]
service = true
```

| Key | Default | Description |
| --- | --- | --- |
| `managed.agents` | Every agent Seshi finds | The [agents](capture-agents.md) to set up, by name |
| `managed.service` | `false` | Keep each person's uploader running, instead of starting it when an agent runs |

The [example managed config](../deploy/mdm/managed.example.toml) explains every key. Try yours on your own machine first. These commands change nothing:

```sh
SESHI_MANAGED_CONFIG=./managed.toml seshi config show --cli --origin
SESHI_MANAGED_CONFIG=./managed.toml seshi managed reconcile --dry-run
```

### What people can change

| Setting | What a person's own config can do |
| --- | --- |
| `server`, `[serverless]` | Nothing. Seshi ignores their own and shows a warning |
| `capture.remotes` | Nothing |
| `capture.exclude`, `capture.redact_tool_calls` | Add entries, not remove yours |
| `capture.paths`, `labels.paths` | Add folders. The longest matching folder wins, even if it's theirs |
| Everything else, such as `capture.enabled`, `labels`, and `theme` | Replace your value |

People can still turn capture off for a session, a folder, or everything. See [Choose what to capture](capture-rules.md).

> [!NOTE]
> A managed config sets defaults for people who cooperate. It isn't a lock. Anyone can replace a setting for one command with a `SESHI_…` variable or `--set`, or point `SESHI_MANAGED_CONFIG` at another file.

## Signing in

A machine needs credentials before it can upload.

### With your identity provider

This is the better choice. Your MDM distributes no secret, and Seshi knows who each session belongs to.

1. [Set up sign-in on the server](server-access.md#create-the-first-credentials). Without Okta or Entra, you can use [Google or GitHub](server-access.md#set-up-sign-in).
2. Ask each person to run `seshi login` once.

Until they do, Seshi keeps their sessions on their machine, and uploads them after they sign in. The status line shows `sign in`.

### With the organization key

People do nothing. You put the server's shared key on each machine, and Seshi uploads under the person's `user` setting, their git email, or their system username. Someone who runs `seshi login` uses their own sign-in instead.

> [!WARNING]
> Everyone on the machine can read the key. Anyone who has it can upload and read sessions under any username. When a machine leaves your fleet, run `seshi admin init --rotate-org-key` on the server and distribute the new key.

## Deploy the script

Edit the managed config inside the script for your system, then upload the script to your MDM:

| System | Script | Runs as |
| --- | --- | --- |
| macOS | [macos.sh](../deploy/mdm/macos.sh) | root |
| Windows | [windows.ps1](../deploy/mdm/windows.ps1) | SYSTEM, in 64-bit PowerShell |
| Linux with systemd | [linux.sh](../deploy/mdm/linux.sh) | root |

Each script downloads Seshi, checks it against the release's checksums, and runs `seshi managed install`. You can run it again at any time. Set `SESHI_VERSION` in the script (`$SeshiVersion` on Windows) to the version you tested. Otherwise you get the latest one.

### Jamf Pro

1. Under **Settings > Scripts**, add `macos.sh`. Parameter 4 is the Seshi version, and parameter 5 is the organization key.
2. Under **Computers > Policies**, add a policy that runs the script at **Recurring Check-in**, **Once per computer**.
3. To see which machines are ready, add this script as an **Extension Attribute**:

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

Leave parameter 5 empty if you can. While the script runs, anyone on the machine can see its parameters. Deliver the key as a file instead, owned by root with mode `0644`, at `/Library/Application Support/seshi/org-key`.

To change the config later, edit the script and flush the policy's log so it runs again.

### Iru (formerly Kandji)

Add `macos.sh` as a **Custom Script** that runs **Once per device**. Set `SESHI_VERSION`, and `ORG_KEY` if you use it, at the top of the script.

### Intune on Windows

1. Under **Devices > Scripts and remediations > Platform scripts**, add `windows.ps1`. Set **Run this script using the logged on credentials** to **No**, and **Run script in 64 bit PowerShell Host** to **Yes**.
2. Assign it to your developers' devices.
3. Add a **Remediation** that runs as the signed-in user. This script detects a problem:

   ```powershell
   & "$env:ProgramFiles\seshi\seshi.exe" managed status --json | Out-Null
   if ($LASTEXITCODE -eq 0) { exit 0 } else { exit 1 }
   ```

   This one repairs it:

   ```powershell
   & "$env:ProgramFiles\seshi\seshi.exe" managed reconcile
   exit $LASTEXITCODE
   ```

### Intune on macOS, and Workspace ONE

- **Intune:** Add `macos.sh` under **Devices > macOS > Shell scripts**.
- **Workspace ONE:** Add `macos.sh` or `windows.ps1` under **Resources > Scripts**. To check machines, run `seshi managed status --json` as the signed-in user from a **Sensor**.

### Linux

Run `linux.sh` as root from Ansible, Puppet, Chef, Salt, or Fleet.

<details>
<summary>Linux without systemd</summary>

`seshi managed install` needs systemd. Without it, put the files in place yourself:

1. Install Seshi in a folder that only root can change, such as `/opt/seshi/bin`.
2. Write `/etc/seshi/managed.toml`, owned by root with mode `0644`. Leave out `service`.
3. If you use the organization key, write `/etc/seshi/org-key` the same way.
4. Run `/opt/seshi/bin/seshi managed reconcile --quiet` at login, for example from `/etc/profile.d/seshi.sh`.

`seshi managed status` then always reports that the login entry is missing.

</details>

### If you use only Claude Code

You can distribute Seshi's hooks as a [Claude Code plugin](../integrations/claude-code/plugin/), through Claude Code's own managed settings. You still need Seshi and the managed config on each machine. Leave `claude-code` out of `managed.agents`, so its hooks aren't set up twice.

## Check a machine

Run this as the person who uses the machine:

```sh
seshi managed status
```

It shows the managed config, the login entry, each agent, the uploader service, and whether the person is signed in. It ends with `compliant`, or with `needs attention:` and what to fix.

| Exit code | What it means |
| --- | --- |
| `0` | Everything is set up |
| `8` | Something needs attention, such as a missing sign-in, an agent that isn't set up, or no managed config |
| `3` | Seshi can't use the managed config or the person's own config |

As root, `seshi managed status` checks only the parts that everyone shares. To set up new agents without waiting for the next hour, run `seshi managed reconcile` as the person. It refuses to run as root.

**If an agent keeps its files in another folder,** the hourly task doesn't know. People who set a variable such as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or `XDG_CONFIG_HOME` should run `seshi capture install` from their own shell, with `--service` if you use the service. On Windows, the service can't use these variables.

<details>
<summary>Every variable that moves an agent's files</summary>

`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME`, `GROK_HOME`, `OPENCODE_DB`, `DEVIN_SESSIONS_DIR`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, `PI_CONFIG_DIR`, `OMP_PROFILE`, `PI_PROFILE`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, and `XDG_STATE_HOME`.

</details>

## Update or remove Seshi

- **Change the config** by running your script again with the new one. Capture uses it at once, and the next hourly run sets up any new agents.
- **Stop capturing one agent** in two steps. Take it out of `managed.agents` and run your script again, then have each person run `seshi capture uninstall <agent>`. In the other order, the hourly run adds the hooks back. Sessions that Seshi has already seen keep uploading their new turns, so ask people to start new ones.

To remove Seshi:

1. As root, remove the login entry, the managed config, and the organization key:

   ```sh
   sudo seshi managed uninstall
   ```

2. As each person, remove the hooks and the uploader service:

   ```sh
   seshi capture uninstall --service
   ```

3. [Delete the program](install.md#uninstalling).

## What goes where

| | macOS | Linux | Windows |
| --- | --- | --- | --- |
| Program | `/opt/seshi/bin/seshi` | `/opt/seshi/bin/seshi` | `C:\Program Files\seshi\seshi.exe` |
| Managed config | `/Library/Application Support/seshi/managed.toml` | `/etc/seshi/managed.toml` | `%ProgramData%\seshi\managed.toml` |
| Organization key | `org-key`, beside the managed config | `org-key`, beside the managed config | `org-key`, beside the managed config |
| Login entry | `/Library/LaunchAgents/dev.seshi.managed.plist` | `/etc/systemd/user/seshi-managed.timer` | Scheduled task `seshi-managed` |

On macOS and Linux, the scripts also link the program into `/usr/local/bin`.

### Run the install step yourself

If you install Seshi another way, run this as root:

```sh
seshi managed install --config managed.toml --org-key org-key --bin /opt/seshi/bin/seshi
```

Leave out `--org-key` if people sign in themselves. Add `--dry-run` to see what it would write.

- **Only root may be able to change the program.** Everyone's agents run it, so Seshi refuses a file, or any folder above it, that another user can write to. Homebrew's `/usr/local/bin` on an Intel Mac is one. On Windows, the program must be under Program Files.
- **Only root may be able to change the managed config.** If your tool writes the file itself on macOS or Linux, make root its owner and use mode `0644`. If others can write to it, every `seshi` command stops with an error, and nothing is captured.
- **On Windows, always use `seshi managed install`.** Any user can create files in `%ProgramData%`, so the command locks Seshi's folder for you. Seshi doesn't check that later.

## Not supported

- macOS configuration profiles (`.mobileconfig`), Windows Group Policy, and registry settings.
- `.pkg` and `.msi` installers.
- A separate credential for each machine.
