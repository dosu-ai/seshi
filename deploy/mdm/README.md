# Fleet rollout (MDM/UEM)

Scripts an IT admin's MDM runs as root (SYSTEM on Windows) to install seshi on every developer
machine and set it up for every user who logs in. The guide is [docs/fleet.md](../../docs/fleet.md).

| File | For |
|---|---|
| [`managed.example.toml`](managed.example.toml) | The managed config, every key explained |
| [`macos.sh`](macos.sh) | Jamf Pro (parameters 4 and 5), Iru (formerly Kandji), Intune for macOS, Workspace ONE |
| [`windows.ps1`](windows.ps1) | Intune and Workspace ONE on Windows |
| [`linux.sh`](linux.sh) | Ansible, Puppet, Chef, Salt, Fleet |

Each one installs the binary with the release's install script, writes the managed config held
in the script, and runs `seshi managed install`. Edit the managed config in the script before
you upload it.
