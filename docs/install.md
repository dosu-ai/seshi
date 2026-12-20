# Install Seshi

Seshi ships as a single compiled binary that includes the CLI, capture hooks, and HTTP server. Every distribution channel installs the same release artifact.

| Channel | Command | Upgrade |
|---|---|---|
| macOS / Linux shell script | `curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh \| sh` | Re-run the install command |
| Windows PowerShell script | `irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1 \| iex` | Re-run the install command |
| npm | `npm i -g @dosu/seshi` or `npx @dosu/seshi …` | `npm i -g @dosu/seshi@latest` |
| GitHub Releases | Download the platform archive and `SHA256SUMS` | Replace the binary manually |
| Docker (server) | `docker run ghcr.io/dosu-ai/seshi` or the [Docker Compose kit](../deploy/compose/README.md) ([Server](server.md)) | Pull the new image tag |
| Docker Sandboxes (`sbx` agents) | [Docker Sandboxes kit](../deploy/sandbox/README.md#the-published-kit) (`ghcr.io/dosu-ai/seshi-sandbox-kit:X.Y.Z`, after allowing the repo in `kit.allowedSources`) | Create a new sandbox from the new tag |

> [!NOTE]
> Homebrew formulas and signed or notarized binaries are not yet available.

## Supported platforms

| Platform | Release archive | npm package |
|---|---|---|
| macOS (Apple silicon) | `seshi-darwin-arm64.tar.gz` | `@dosu/seshi-darwin-arm64` |
| macOS (Intel) | `seshi-darwin-x64.tar.gz` | `@dosu/seshi-darwin-x64` |
| Linux x64 (glibc) | `seshi-linux-x64.tar.gz` | `@dosu/seshi-linux-x64` |
| Linux arm64 (glibc) | `seshi-linux-arm64.tar.gz` | `@dosu/seshi-linux-arm64` |
| Windows x64 | `seshi-windows-x64.zip` | `@dosu/seshi-windows-x64` |
| Windows arm64 | `seshi-windows-arm64.zip` | `@dosu/seshi-windows-arm64` |

Each archive contains `seshi` (`seshi.exe` on Windows) and `LICENSE`. The x64 binaries run on x64 CPUs without AVX2 and under Rosetta 2 on Apple silicon, though the install script selects the native arm64 build on Apple silicon.

### Server build for LanceDB search

Servers using object-storage search indexing (`search.backend = "lance"`, see [Shared index (LanceDB)](search.md#a-shared-index-lancedb)) require the **server build**, which bundles LanceDB's native library:

- Use the container image (`ghcr.io/dosu-ai/seshi`), or
- Download `seshi-server-linux-x64.tar.gz` (~340 MB unpacked) or `seshi-server-linux-arm64.tar.gz` (~550 MB unpacked), compared to ~120 MB for the standard binary.

All other deployments, including servers running SQLite search, use the standard platform archives listed above.

> [!WARNING]
> Linux binaries require glibc. Alpine Linux and other musl-based distributions are not supported natively; the install script and npm launcher report an error instead of installing an incompatible binary. Use the Docker image or a glibc-based container on those systems.

## Install script (macOS and Linux)

Run the installer:

```sh
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh
```

The script automatically:

1. Detects your OS and CPU architecture.
2. Downloads the matching archive and `SHA256SUMS` from the same release, aborting if checksum verification fails.
3. Installs `seshi` into `~/.local/bin` (or `$XDG_BIN_HOME` if set) and verifies `seshi --version`.
4. Adds the install directory to your shell startup file (`~/.zshrc`, `~/.bashrc`, `~/.bash_profile` on macOS, fish's `config.fish`, or `~/.profile`) if it is not already on `PATH`.

Re-running the script upgrades in place, even if a `seshi` process is currently running.

**Requirements:** `curl` (or `wget`), `tar`, and one of `sha256sum`, `shasum`, or `openssl`.

### Script options

Pass options after `sh -s --`:

```sh
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh -s -- \
  --version 1.2.3 \
  --dir /usr/local/bin \
  --no-modify-path
```

| Option | Description |
|---|---|
| `--version <X.Y.Z>` | Install a specific release version instead of the latest release. |
| `--dir <folder>` | Custom installation directory for the `seshi` binary. |
| `--no-modify-path` | Do not edit shell startup files; print a notice if the install directory is not on `PATH`. |
| `--join <link>` | After installing, run `seshi join <link>` to join a team using an invite link ([Joining with an invite](cli.md#joining-with-an-invite)). |
| `--base-url <url>` | Custom release mirror URL serving `<url>/latest/download/<asset>` and `<url>/download/v<X.Y.Z>/<asset>`. Defaults to `https://github.com/dosu-ai/seshi/releases`. A plain `http` mirror's redirects are followed only to `https`, and only with curl: with wget alone it must serve the files itself. A `file:` mirror needs curl. |

> [!NOTE]
> The installers use CLI flags instead of `SESHI_*` environment variables because `seshi` rejects unrecognized `SESHI_*` variables at startup ([Configuration](config.md)). Leaving an installer variable exported in a shell profile would break subsequent `seshi` commands.

## Install script (Windows)

Run the installer in Windows PowerShell 5.1 or PowerShell 7:

```powershell
irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1 | iex
```

The script downloads `seshi-windows-x64.zip` (or `-arm64`), verifies it against `SHA256SUMS`, extracts `seshi.exe` to `%LOCALAPPDATA%\Programs\seshi`, and appends that directory to your user `PATH` as an expandable registry value (preserving `%USERPROFILE%`-style entries). Changes take effect immediately in the current terminal and in new terminals. If `seshi.exe` is currently running, the installer renames it before writing the update so upgrades succeed without stopping active processes.

### PowerShell options

Pass parameters using a script block:

```powershell
& ([scriptblock]::Create((irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1))) `
  -Version 1.2.3 -NoModifyPath
```

Supported parameters match the Unix installer: `-Version`, `-InstallDir`, `-NoModifyPath`, `-BaseUrl`, and `-Join`.

## npm

Install globally or run one-off commands with `npx`:

```sh
npm i -g @dosu/seshi
npx @dosu/seshi --help
```

`@dosu/seshi` is a lightweight Node launcher that pulls in the matching platform binary via npm's optional dependencies (`@dosu/seshi-darwin-arm64`, etc., selected by `os`, `cpu`, and `libc`). The launcher spawns the native binary directly and forwards its exit code.

When you run `seshi capture install`, hooks reference the compiled binary directly so coding agents do not incur Node startup overhead on each turn.

> [!WARNING]
> Always run `seshi capture install` from a permanent installation rather than `npx`. `npx` stores binaries in a temporary cache that can be evicted, breaking installed agent hooks (`seshi` prints a warning if it detects an `npx` cache path).

If npm skips optional dependencies (`--omit=optional`) or uses a lockfile generated on another OS/architecture, the platform binary will be missing and `seshi` will report an error. Reinstall with optional dependencies enabled or use the install script instead.

### TypeScript SDK packages

Two companion libraries are published to npm at the same version as the binary as ES modules for Node 20+ and Bun with full TypeScript declarations ([Client libraries](client.md)):

- `@dosu/seshi-client`: typed HTTP client for the Seshi API.
- `@dosu/seshi-model`: shared types, canonical text/JSON hashing, and trace validation.

## Manual checksum verification

Every GitHub release includes a `SHA256SUMS` manifest covering all platform archives and both install scripts:

```sh
curl -fsSLO https://github.com/dosu-ai/seshi/releases/latest/download/seshi-linux-x64.tar.gz
curl -fsSLO https://github.com/dosu-ai/seshi/releases/latest/download/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS    # macOS: shasum -a 256 --ignore-missing -c SHA256SUMS
tar -xzf seshi-linux-x64.tar.gz
```

On Windows, compare the output of:

```powershell
(Get-FileHash seshi-windows-x64.zip -Algorithm SHA256).Hash
```

against the corresponding line in `SHA256SUMS`.

## Fleet deployment (MDM)

To roll Seshi out across managed developer workstations with Jamf Pro, Iru, Microsoft Intune, or Workspace ONE, run the install script as root or SYSTEM with a system-wide directory:

- **macOS / Linux:** `--dir /opt/seshi/bin --no-modify-path`
- **Windows:** `-InstallDir "$env:ProgramFiles\seshi" -NoModifyPath`

Then run `seshi managed install` to configure per-user reconciliation. See [Fleet deployment (MDM)](fleet.md) and the ready-to-use scripts in [`deploy/mdm/`](../deploy/mdm/README.md).

## Credentials on headless machines

`seshi login` stores credentials in `credentials.json` (plaintext, mode `0600`) by default ([Signing in](cli.md#signing-in)). Set `keychain = true` in your CLI config or export `SESHI_KEYCHAIN=true` to use the OS keychain (macOS Keychain, Windows Credential Manager, or Linux Secret Service) with `credentials.json` as fallback.

On CI runners or headless containers where the keychain must never be touched, set `keychain = false` or export `SESHI_KEYCHAIN=false` to skip even the [one-time migration](config.md#credential-storage) of old keychain credentials.

## Uninstalling

1. Remove stored credentials:
   ```sh
   seshi logout --all
   ```
2. Delete the binary (`~/.local/bin/seshi`, `%LOCALAPPDATA%\Programs\seshi`, or `npm rm -g @dosu/seshi`).
3. Remove the `# seshi` line added to your shell startup file (or remove the directory from your Windows user `PATH`).
4. Optionally remove CLI configuration from `~/.config/seshi/` (`%APPDATA%\seshi\` on Windows).
