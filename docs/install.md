# Install Seshi

Seshi is one program, `seshi`. It holds the command line, the hooks for your coding agents, and the server. This page installs it on your machine and shows how to verify, upgrade, and remove it.

## Install on your machine

1. Run the command for your system.

   macOS and Linux:

   ```sh
   curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh
   ```

   Windows, in PowerShell 5.1 or 7:

   ```powershell
   irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1 | iex
   ```

   With npm, on any of them:

   ```sh
   npm i -g @dosu/seshi
   ```

2. If the installer says it added a folder to your `PATH`, open a new terminal.

3. Check that it runs:

   ```sh
   seshi --version
   ```

   ```text
   seshi 0.63.0
   ```

Installing changes nothing in your coding agents and uploads nothing.

## What to do next

| You want to | Do this |
| --- | --- |
| Look around first | Run `seshi local`. It starts a [private sandbox](local-sandbox.md) with a sample session |
| Capture your own sessions | [Set up capture](capture.md#set-up-capture) |
| Join a team that sent you an invite | Run the command in the invite ([Join with an invite](sign-in.md#join-with-an-invite)) |
| Have your coding agent set it up | Give it the [agent-guided setup](agent-setup.md) page |
| Run a server for your team | [Run a server](server.md#run-a-server) |

## Supported platforms

Each platform has a release archive on [GitHub Releases](https://github.com/dosu-ai/seshi/releases) and an npm package. The installers and npm pick the right one for you.

| Platform | Release archive | npm package |
| --- | --- | --- |
| macOS, Apple silicon | `seshi-darwin-arm64.tar.gz` | `@dosu/seshi-darwin-arm64` |
| macOS, Intel | `seshi-darwin-x64.tar.gz` | `@dosu/seshi-darwin-x64` |
| Linux x64 | `seshi-linux-x64.tar.gz` | `@dosu/seshi-linux-x64` |
| Linux arm64 | `seshi-linux-arm64.tar.gz` | `@dosu/seshi-linux-arm64` |
| Windows x64 | `seshi-windows-x64.zip` | `@dosu/seshi-windows-x64` |
| Windows arm64 | `seshi-windows-arm64.zip` | `@dosu/seshi-windows-arm64` |

The Linux programs need glibc. On Alpine and other systems that use musl, run Seshi from the Docker image or a glibc-based container. The installer and the npm package stop with an error there. The x64 programs also run on CPUs without AVX2.

There is no Homebrew formula yet, and the programs are not signed or notarized.

Two more ways to run Seshi don't use these installers:

- **As a server,** use the `ghcr.io/dosu-ai/seshi` image, the [Docker Compose kit](../deploy/compose/README.md), or the [Helm chart](../deploy/helm/seshi/README.md). See [Container images](server-deploy.md#container-images).
- **In Docker Sandboxes** (`sbx`), use the [Docker Sandboxes kit](../deploy/sandbox/README.md#the-published-kit).

## What the installer does

`install.sh` downloads the archive for your system and the release's `SHA256SUMS`. If the checksum doesn't match, it installs nothing. Otherwise it puts `seshi` in `~/.local/bin`, or in `$XDG_BIN_HOME` if you set it.

If that folder isn't on your `PATH`, the installer adds it to your shell's startup file and tells you which file it changed. It needs `curl` or `wget`, `tar`, and one of `sha256sum`, `shasum`, or `openssl`.

`install.ps1` does the same on Windows. It puts `seshi.exe` in `%LOCALAPPDATA%\Programs\seshi` and adds that folder to the front of your user `PATH`.

### Installer options

Pass options to `install.sh` after `sh -s --`:

```sh
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh -s -- \
  --version 0.63.0 --no-modify-path
```

Pass them to `install.ps1` through a script block:

```powershell
& ([scriptblock]::Create((irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1))) `
  -Version 0.63.0 -NoModifyPath
```

| `install.sh` | `install.ps1` | What it does |
| --- | --- | --- |
| `--version <X.Y.Z>` | `-Version` | Installs that release instead of the latest |
| `--dir <folder>` | `-InstallDir` | Installs into that folder |
| `--no-modify-path` | `-NoModifyPath` | Leaves your `PATH` alone |
| `--join <link>` | `-Join` | Joins a team with an [invite](sign-in.md#join-with-an-invite) after installing |
| `--base-url <url>` | `-BaseUrl` | Downloads from your own mirror of the releases |

<details>
<summary>Install from a mirror</summary>

The default base URL is `https://github.com/dosu-ai/seshi/releases`. Your mirror has to serve the same paths under its own: `/latest/download/<file>` for the latest release, and `/download/v<X.Y.Z>/<file>` for a specific one.

The mirror supplies both the archive and the checksums, so use one you trust. With `install.sh`, a `file:` mirror needs `curl`. A mirror on plain `http` can redirect only to `https`, and following that redirect needs `curl` too.

</details>

## npm

`@dosu/seshi` is a small Node launcher. npm installs the program for your platform beside it as an optional dependency.

```sh
npm i -g @dosu/seshi
npx @dosu/seshi --help    # Run it once, without installing
```

> [!WARNING]
> Install Seshi before you run `seshi capture install`. The hooks record where the program is, and npm can delete the copy that `npx` runs from its cache. Capture would then stop.

If `seshi` reports that the program for your platform is missing, npm skipped its optional dependencies. This happens with `--omit=optional`, or with a lockfile made on another platform. Reinstall with optional dependencies, or use the installer above.

The TypeScript libraries `@dosu/seshi-client` and `@dosu/seshi-model` are separate packages. See [Client libraries](client.md).

## Download and verify a release

Every release has a `SHA256SUMS` file that covers its other files. This downloads the Linux x64 archive, verifies it, and unpacks it:

```sh
curl -fsSLO https://github.com/dosu-ai/seshi/releases/latest/download/seshi-linux-x64.tar.gz
curl -fsSLO https://github.com/dosu-ai/seshi/releases/latest/download/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS
tar -xzf seshi-linux-x64.tar.gz
```

On macOS, use `shasum -a 256 --ignore-missing -c SHA256SUMS` for the third line. The archive holds `seshi` and its `LICENSE`. Move `seshi` to a folder on your `PATH`.

On Windows, print the checksum and compare it with the line for that file in `SHA256SUMS`:

```powershell
(Get-FileHash seshi-windows-x64.zip -Algorithm SHA256).Hash
```

### Server builds for LanceDB search

A server that keeps its [search index in the bucket](search.md#a-shared-index-lancedb) (`search.backend = "lance"`) needs LanceDB's native library, which the ordinary archives leave out. The Docker images include it. To run one of these servers on Linux without Docker, download a server build:

| Release archive | What it adds |
| --- | --- |
| `seshi-server-linux-x64.tar.gz`, `seshi-server-linux-arm64.tar.gz` | LanceDB. About 310 MB unpacked on x64 and 420 MB on arm64 |
| `seshi-server-sql-linux-x64.tar.gz`, `seshi-server-sql-linux-arm64.tar.gz` | LanceDB and DuckDB, for [SQL over that index](search.md#sql). About 710 MB unpacked on x64 |

Every other server, including one with SQLite search, runs on the ordinary archive.

## Upgrade

Run the same command you installed with. For npm, use `npm i -g @dosu/seshi@latest`. The install scripts can replace `seshi` while it is running. Your configuration, sign-in, and hooks stay as they are.

If you unpacked an archive yourself, replace the program with the new one.

## Install on many machines

To roll Seshi out with Jamf, Iru, Intune, or Workspace ONE, run the installer as root or SYSTEM into a folder that every user can read. Use `--dir /opt/seshi/bin --no-modify-path` on macOS and Linux, and `-InstallDir "$env:ProgramFiles\seshi" -NoModifyPath` on Windows. [Fleet deployment](fleet.md) has the remaining steps, and [the MDM scripts](../deploy/mdm/README.md) do them for you.

## Uninstalling

1. Remove the hooks first, while `seshi` is still there to do it. Otherwise your agents keep calling a program that is gone. Turns still waiting in the upload queue are not sent after this, so check `seshi capture status` if you want them.

   ```sh
   seshi capture uninstall --service
   ```

2. Remove your saved credentials:

   ```sh
   seshi logout --all
   ```

   This prints the ID of each upload token that is still valid. An admin can revoke it with `seshi tokens revoke <id>`.

3. Delete the program: `~/.local/bin/seshi`, `%LOCALAPPDATA%\Programs\seshi`, or `npm rm -g @dosu/seshi`.

4. Remove the lines under `# seshi` in your shell's startup file, or the folder from your Windows user `PATH`.

What is left is your settings and data:

| Folder | On Windows | What it holds |
| --- | --- | --- |
| `~/.config/seshi` | `%APPDATA%\seshi` | Your configuration |
| `~/.local/state/seshi` | `%LOCALAPPDATA%\seshi` | The upload queue and capture state |
| `~/.local/share/seshi/local` | `%LOCALAPPDATA%\seshi\local` | The sandbox that `seshi local` made |
| `~/.local/share/seshi/store` | `%LOCALAPPDATA%\seshi\store` | Sessions captured with `seshi setup --local` |

> [!CAUTION]
> `store` can hold the only copy of your captured sessions. On Windows it is inside the state folder, so don't delete `%LOCALAPPDATA%\seshi` as a whole unless you want those sessions gone.
