# CLI reference

The `seshi` binary contains the CLI, agent capture hooks, and HTTP server. Commands lazy-load only the code they require, keeping `seshi hook` startup time to a few milliseconds (enforced in CI by `bun run check:hook`).

- `seshi --help`: list available commands.
- `seshi <command> --help`: display command-specific usage and flags.
- `seshi --version`: print the installed release version.

Install via the install script, npm (`npm i -g @dosu/seshi`), or GitHub Releases ([Install Seshi](install.md)). From a repository checkout, build with `bun run build` (`dist/seshi`) or execute from source with `bun run seshi <command>`.

> [!NOTE]
> The compiled binary reads configuration exclusively from `SESHI_*` environment variables and TOML config files. Unlike `bun run`, it never loads `.env` or `bunfig.toml` from the current working directory, preventing untrusted repositories from executing code via `bunfig.toml` `preload` during `seshi hook`.

## Conventions

- **JSON output (`--json`):** Available on every command except `serve` and `hook`. Prints a single JSON document to stdout on success, or `{"error": {"code", "message"}}` to stderr on error.
- **Streams:** Human-readable status messages (`seshi: …`), warnings (`seshi: warning: …`), interactive prompts, and sign-in instructions are written to stderr so stdout remains clean for piping.
- **Color and themes:** Color usage follows Seshi's brand palette (mint/deep teal for success, lilac for search results and links, spark/yellow for warnings, red for errors) paired with text labels so status is never conveyed by color alone. Colors adapt to truecolor (`COLORTERM`), 256-color (`TERM`), or 16-color terminals without setting background colors. Output defaults to dark theme unless `SESHI_THEME=light|dark`, CLI `theme`, `COLORFGBG`, or an OSC 11 terminal query (100 ms timeout) indicates light mode. Color and glyphs are automatically disabled when stdout is not a TTY, when `NO_COLOR` is set, with `--no-color`, or with `--json`.
- **Terminal sanitization:** Untrusted text from transcripts, project names, token labels, or failure records has control characters replaced with `U+FFFD` in terminal output to prevent terminal escape injection. `--json` preserves escaped values.

### Exit codes

Exit codes are stable and safe for scripting:

| Code | Name | Description |
|---|---|---|
| `0` | `ok` | Command succeeded. |
| `1` | `failure` | Unclassified runtime error. |
| `2` | `usage` | Invalid command, flag, or argument. |
| `3` | `config` | Invalid configuration or incompatible store/server state. |
| `4` | `notFound` | Requested resource (source, file, or session) does not exist. |
| `5` | `auth` | Missing credentials or insufficient permissions. |
| `6` | `conflict` | Operation rejected due to concurrent or incompatible state (for example, moved checkpoint or duplicate `admin init`). |
| `7` | `unavailable` | Server, object store, or external API unreachable. |
| `8` | `attention` | Completed with warnings or failed checks requiring review (for example, stopped worker or failed `doctor` check). |
| `9` | `notImplemented` | Feature not available in this build or backend (for example, `seshi sql` on an unsupported backend). |

## Commands

### Setup, local sandbox, and authentication

| Command | Description |
|---|---|
| `setup --local [--yes] [--backfill <d> \| all \| --no-backfill] [--json]` | Preview (default) or enable local capture into `~/.local/share/seshi/store` or an existing serverless bucket (`seshi local capture` is a deprecated alias). Exits `6` if a team server is configured and `3` if the target bucket is unwritable. Prompts for optional history backfill on a TTY. |
| `init --serverless --url <url> [--owner <id>] [--key-from-env] [--admin] [--region] [--endpoint] [--account-id]` | Configure direct-to-bucket serverless mode ([Serverless setup](serverless.md#setting-it-up)). Verifies conditional write support (exits `3` if unsupported), initializes or verifies the layout marker (`seshi/layout/2`, mode `serverless`), saves bucket credentials as `bucket <url>` in `credentials.json` (mode `0600`) by default or the OS keychain if enabled (`--key-from-env` reads `AWS_*`, `S3_*`, or `R2_*`), and writes `[serverless]` and `[search]` to CLI config. `--admin` creates a starter `config/seshi.toml` if absent. |
| `local [up] [-d] [--port <n>] [--dir <path>] [--instance <name>] [--ephemeral\|--rm] [--seed sample\|mixed\|none] [--no-open] [--json]` | Start an isolated loopback development sandbox (`127.0.0.1:7300` by default; `--port 0` for an ephemeral port) running the HTTP API (`/v1/*`), OTLP ingest (`/otlp/v1/*`, 5s quiet period), SQLite search, and Explore UI over a `file://` store under `$XDG_DATA_HOME/seshi/local` (`%LOCALAPPDATA%\seshi\local` on Windows). Never touches `~/.config/seshi`, agent hooks, or the OS keychain. See [Local sandbox subcommands](#local-sandbox-subcommands). |
| `invite [<owner>] [--email <address>] [--expires <7d>] [--visibility org\|owner] [--server <url>]` | (Admin) Generate a single-use invite link and install command ([Joining with an invite](#joining-with-an-invite)). `--json` returns `{link, id, for, expires_at, commands: {sh, powershell}, warnings}`. |
| `join <invite link> [--browser\|--device] [--no-capture] [--backfill <d> \| all \| --no-backfill]` | Redeem an invite link, authenticate, run `capture install`, and offer optional history backfill ([Joining with an invite](#joining-with-an-invite)). |
| `login [--server <url>] [--key <key>\|-] [--token <token>\|-] [--user <name>] [--browser\|--device] [--visibility org\|owner]` | Authenticate with a server via IdP, org key, token, or `--proxy-auth` ([Signing in](#signing-in)). |
| `logout [--server <url>] [--all]` | Delete locally stored credentials for one or all servers. |
| `whoami [--server <url>]` | Verify active server credentials and identity, or show the active serverless owner and bucket. |

#### Local sandbox subcommands

| Subcommand | Description |
|---|---|
| `local down`, `status`, `open`, `logs [-f]` | Manage the sandbox lifecycle, open Explore UI, or follow server logs. |
| `local push <file\|dir>…`, `local seed` | Ingest local transcripts (alias `upload`) or generate deterministic multi-agent priced fixture sessions. |
| `local env [--otel] [--claude-code]`, `local exec -- <cmd>` | Print shell exports (`SESHI_SERVER`, `SESHI_TOKEN`, `OTEL_EXPORTER_OTLP_*`) or run a command wired to the sandbox. |
| `local reset [--seed …]`, `local rm` | Clear and optionally reseed sandbox data, or delete the sandbox directory. |
| `local <cmd>…` | Run `sessions`, `search`, `sql`, `doctor`, `explore`, `whoami`, `store`, `config`, `redact test`, `normalize`, or `mcp` against the sandbox (over HTTP while running, or in-process when stopped). |

For [Amp threads](amp.md), `seshi local exec -- bun scripts/import-amp.ts` syncs your unarchived
threads (or `--ids <file>` / `--stdin` for selected exports). `bun scripts/amp-to-atif.ts` converts
an export to ATIF without sending it.

### Capture, diagnostics, and exploration

| Command | Description |
|---|---|
| `capture install [<agent>…] [--dry-run] [--service] [--command <program>]` | Register hooks, status line, and `/session-capture` skill for supported agents (`claude-code`, `codex`, `cursor`, `pi`, `opencode`, and preview agents; defaults to all detected agents). Merges safely into existing configs ([Installing capture](capture.md#installing)). `--dry-run` lists files to be created or modified without writing. |
| `capture install claude-code --cloud [--server <url>] [--repo <folder>] [--dry-run]` | Commit `.claude/seshi-cloud.sh` and hooks in `.claude/settings.json` for Claude Code cloud sessions ([Claude Code cloud sessions](capture.md#claude-code-cloud-sessions)). Remove with `capture uninstall claude-code --cloud`. |
| `capture uninstall [<agent>…] [--service] [--command <program>] [--keep-command <program>…]` | Remove Seshi's hooks and restore any chained status line. |
| `capture status [--session [<id>]] [--agent <a>]` | Show capture status, active rules, upload queue, problems, configured agents (including ones whose hooks come from a plugin or managed settings and ran recently), and recent sessions. Exits `8` if action is required ([Uploads that wait](capture.md#uploads-that-wait)). |
| `capture pause [<duration>]`, `capture resume` | Temporarily pause capture (for example, `2h`) or resume. Running sessions stop uploading without retracting already-uploaded data; sessions started during a pause are skipped ([What is captured](capture.md#what-is-captured)). |
| `capture off\|on [--session [<id>]] [--agent <a>] \| --path <folder>` | Disable or re-enable capture for one session (`off` retracts uploaded data), a directory, or globally. |
| `capture resend --all \| --session [<id>] [--agent <a>]` | Re-upload previously uploaded sessions in full for re-normalization and re-review ([Manual uploads](capture.md#uploading-by-hand)). Exits `6` if a named session cannot be resent. |
| `upload <path>… \| --since <age\|time> \| --all [--agent <a>] [--in <folder>] [--limit <n>] [--private] [--dry-run]` | Manually upload transcript files or backfill recent/all local agent sessions through the same rules as hooks. `--since` takes an age (`7d`) or a time (a date, or an RFC 3339 timestamp with its offset). `--in` keeps only sessions whose every recorded folder, and every parent session's, is in that folder (a Claude Code session's is the one it started in), links followed, and lists no others it finds (a transcript named on the command line shows as skipped); it leaves out folders with a `..` after a name or below a broken link, and sessions that record no absolute folder ([Capture in CI](ci.md)). A session left for the background uploader stays limited to the folder until it is sent or a hook sees a new turn of it, and shows as `held by upload --in` if it turns out not to be in it. `--private` sets `owner` visibility. Exits `3` on config/review-key blockers, `5` on auth failures. |
| `doctor [--session [<id>]] [--agent <a>] [--since <duration>] [--deep] [--server <url>]` | Verify end-to-end capture across local transcripts, spool state, and stored traces (plus bucket checks in serverless mode). `--deep` verifies search indexing. Exits `8` if any check fails ([Checking a session](capture.md#checking-a-session)). |
| `doctor --config <file> [--set path=value]… [--server <url>]` | Run server health checks: search index readability, LanceDB write access, indexing lag, record count limits, and (with `--server`) live SQL workers. Exits `8` on failure. |
| `explore [--port <n>] [--no-open] [--server <url>] [--since <duration>] [--include-private]` | Launch a local read-only web UI on `127.0.0.1` (protected by a one-time URL token) to inspect sessions, pipeline diffs, timelines, and SQL-backed usage/cost Insights ([Exploring sessions](capture.md#exploring-sessions-in-a-browser)). |
| `hook <agent> <event>` | Internal hook entrypoint invoked by coding agents. Always exits `0` with no stdout. |
| `daemon [--keep-alive] [--once] [--idle <duration>]` | Background uploader and directory sweep process spawned automatically by hooks or managed as a system service (`--keep-alive`). |
| `statusline [--agent <a>] [--chain <file>]` | Render a single-line status indicator (`Session Capture ◉` / `⏸`) from local state with no network I/O. Add `--json --folder <path>…` for editor extensions. |

### Sessions, search, SQL, and MCP

| Command | Description |
|---|---|
| `sessions ls [--owner] [--limit N] [--after] [--all] [--subagents] [--include-private]` | List an owner's sessions ordered by most recent activity, including subagent counts (`--subagents` expands them). |
| `sessions recent [--owner] [--agent] [--repo] [--branch] [--harness] [--model] [--label k=v]… [--source] [--since 7d] [--until] [--limit N] [--after] [--include-private]` | List accessible sessions overlapping a time window (default 7 days) from the search index ([Listing and reading sessions](search.md#listing-and-reading-sessions)). |
| `sessions read <session> [--from N] [--to N] \| [--around N [--context N]] \| [--event N [--offset N]] [--full] [--roles r,…] [--max-chars N] [--head <h>] [--include-private]` | Print a session header and numbered events (`seq`). Tool results truncate at 200 chars unless `--full` is set. Accepts `<format> <id>`, `format/id`, or `owner/archive-id`. Exits `6` on `--head` mismatch. |
| `sessions show <format> <id> [--owner] [--trace] [--include-private]` | Show session metadata, model review decisions, and optionally (`--trace`) head trace records. |
| `sessions export <format> <id> [--format seshi\|letta\|otlp\|atif] [--hash] [-o <file\|dir>] [--include-private]` | Export a session trace in canonical or rendered format to stdout or a file. |
| `sessions rm <format> <id> [--owner] [--purge] [--yes]` | Tombstone a session and delete its traces. In serverless mode on versioned `s3://` buckets with admin permissions, `--purge` scrubs metadata and deletes all object versions and delete markers (exits `3` on `file://`, `gs://`, `az://`, or `r2://`). |
| `sessions visibility <format> <id> org\|owner [--owner]` | Change session visibility (`org` or `owner`). |
| `share [--session [<id>]] [--agent <a>]`, `share <format> <id> [--owner]` | Set a session (and its subagents) to `org` visibility ([Sharing a session](capture.md#sharing-a-session)). Exits `4` if not yet uploaded. |
| `unshare [--session [<id>]] [--agent <a>]`, `unshare <format> <id> [--owner]` | Revert a session to `owner`-only visibility. |
| `search <words…> [filters] [--include-private] [--json]` | Run full-text search across accessible sessions ([Search and SQL](search.md)). Use `--status`, `--rebuild [--wait]`, or `--scrub` to manage the index. |
| `sql "<statement>" [--include-private] [--json]`, `sql --schema` | Execute a read-only SQL `SELECT` query against session views ([SQL](search.md#sql)). Serverless `--include-private` requires `search.scope = "all"`. |
| `mcp [--server <url>] [--token <t> [--user <name>]] [--tools …] [--include-private]` | Run the read-only MCP server over stdio ([MCP server](agents.md)). |
| `normalize [--agent <format>] [<file> \| -]` | Convert a transcript to canonical, redacted JSONL records (`--json` includes extracted `llm_calls`). |

### Server, administration, and redaction

| Command | Description |
|---|---|
| `serve [--config] [--listen] [--roles api,worker] [--set path=value]…` | Start the HTTP API server and/or background worker ([Roles and background work](server.md#roles-and-background-work)). |
| `healthcheck [--url] [--config] [--json]` | Query `/healthz` on the configured listen address (designed for container health checks). |
| `config check\|show [--cli] [--origin] [--json]` | Validate configuration or inspect resolved values and their source ([Configuration](config.md)). |
| `admin init [--owner] [--force] [--rotate-org-key] [--secrets-to <url>] [--json]` | Bootstrap the initial admin token and org key ([Server authentication](server.md#setting-up-who-may-call-it)). `--json` outputs `{admin: {id, owner, token}, org_key: {id, token}, revoked}`. Passing `--secrets-to file:///path` or `aws-sm://<secret>` writes secrets there instead and returns `secrets_written` with no `token` fields. |
| `admin mode server\|serverless` | Update the bucket layout marker mode ([Switching modes](serverless.md#switching-modes)). |
| `admin layout --min-version <v> \| --clear-min-version` | Set or clear the minimum Seshi version required to write to the bucket (older clients exit `3` on writes and warn on reads). |
| `admin config pull [<dir>]`, `admin config push [<dir>] [--dry-run]` | Pull or push shared serverless bucket settings under `config/` with optimistic locking (`If-Match`, exits `6` on concurrent edits) ([Shared settings](serverless.md#shared-settings)). |
| `tokens ls\|create\|revoke` | (Admin, server mode only) List, mint, or revoke admin, service, device, and invite tokens. Exits `3` in serverless mode. |
| `workers status [--server <url>] [--json]` | Show worker state, job schedules, errors, backlogs, source health, and (with `--server`) live SQL workers. Exits `8` if issues exist; `3` in serverless mode. |
| `sync run <id> [--force]`, `sync assemble`, `sync prune` | One-shot worker jobs for cron deployments without a long-running worker process. |
| `sync search` | Run one indexing pass for cron on `search.backend = "lance"` (stops at its budget and reports `more: true` when work remains). Exits `3` while a worker heartbeat is fresh or on SQLite. |
| `sync status [<id>] [--days N] [--server <url>]`, `sync failed <id>`, `sync dropped <id>` | Inspect source checkpoints, health metrics, failed envelopes, and model-review drops. |
| `reprocess --source <id> [--since <time>] [--dry-run] [--run]` | Rewind a polled source checkpoint to re-ingest sessions. (Not applicable to `upload`; use `capture resend` on laptops instead.) |
| `redact test [<file> \| -] [--pack <file>]… [--config]` | Validate rule pack self-tests and inspect match counts on sample inputs without printing matched secrets ([Test and apply rules](redaction.md#trying-and-applying-rules)). |
| `redact backfill (--since <30d> \| --all) [--dry-run]` | Re-redact stored sessions and span records with the active rule set. Exits `8` on concurrent session updates. |
| `redact sweep [--owner <id>]… [--dry-run]` | Delete unreferenced trace objects older than one hour. Exits `1` if any session fails to sweep. |
| `review eval [--policy <id>] [--fixtures <path>]` | Evaluate a model review policy against labeled fixtures ([Model review](model-review.md)). Exits `8` on mismatches. |
| `review key set <provider> [--key -]` | Store a model review provider API key with the CLI credentials (`credentials.json` by default, or the OS keychain if enabled) for serverless mode ([Model review keys](serverless.md#model-review-keys)). |
| `store check [--owner <id>]… [--config] [--set path=value]…` | Read-only audit of all bucket objects against [`spec/layout.md`](../spec/layout.md) invariants ([Checking the bucket](server.md#checking-the-bucket)). Exits `8` if errors are found. |
| `managed install\|uninstall\|reconcile\|status` | MDM fleet deployment and compliance checks ([Fleet deployment (MDM)](fleet.md)). |

> [!IMPORTANT]
> Server administration commands (`serve`, `admin`, `workers`, `sync`, `reprocess`, `redact backfill`, `redact sweep`, `store check`, `review`) load config from `--config`, `SESHI_CONFIG`, `/etc/seshi/seshi.toml`, `SESHI_*`, and `--set`. Only `serve` loads `./seshi.toml` automatically; all other commands require passing `--config ./seshi.toml` explicitly so running a CLI command inside an untrusted repository cannot trigger unintended config loading.
>
> From an admin workstation, `workers status` and `sync status|failed|dropped` work over HTTP via `--server <url>` (or CLI config's `server`). `store check` and `admin mode|layout|config` fall back to the CLI config's `[serverless]` bucket when no server config is specified.

## Server mode vs. serverless mode

When your CLI config specifies `server`, session commands and the capture uploader communicate with the server over HTTP (`@dosu/seshi-client`) using credentials from `seshi login`.

When configured for serverless mode (`[serverless]`, or legacy `[local]`), commands run the ingestion pipeline in-process and read/write the bucket directly using credentials saved by `seshi init --serverless` ([Serverless mode](serverless.md)). Pass `--server <url>` on any command to target a server instead. See [CLI configuration](config.md#the-clis-config).

In serverless mode, access control follows these rules:

- **Default reads:** `sessions ls`, `show`, `export`, `search`, `explore`, and `doctor` display your own sessions plus all `org`-visibility sessions. `--owner bob` shows `bob`'s `org` sessions, and `--limit` counts only returned sessions.
- **Private sessions (`--include-private`):** Works directly on `sessions ls`, `read`, `show`, `export`, and `explore` when your bucket key has read permissions. For `search`, `sql`, and `sessions recent`, set `scope = "all"` under `[search]` in CLI config before passing `--include-private` (otherwise they exit `3`). `seshi mcp --include-private` starts under any scope and enforces the same rule per tool.
- **Writes and deletes:** You can write and delete your own sessions without signing in. Attempting to modify another owner's sessions (`--owner bob`) fails with exit `5` if your bucket credentials lack write access to `owners/bob/`.
- **Ownership basis:** Sessions are recorded with `owner_basis: "claimed"`.
- **Bucket checks:** Missing layout markers exit `3`; buckets whose `min_version` exceeds your CLI version reject writes (`3`) and warn on reads; buckets marked `server` mode print a warning.
- **Server-only commands:** `tokens`, `workers status`, and `sync run|assemble|status` exit `3` in serverless mode. `seshi login` refuses to run while `[serverless]` is configured.

## Signing in

Run `seshi login --server https://seshi.acme.com` to query the server's supported auth methods (`GET /v1/auth/config`), save `server` to your CLI config, and authenticate:

- **OIDC identity provider (Okta, Entra ID, Auth0, Keycloak, etc.):**
  - Uses device authorization flow by default (displays a URL and one-time code). Pass `--browser` for browser PKCE flow (redirect to `127.0.0.1`), which is selected automatically if the IdP lacks device flow.
  - `POST /v1/auth/exchange` swaps the ID token for a 1-hour session token (interactive CLI commands) and a 90-day device token (background uploads and reading your own sessions). Pass `--visibility owner` to make all uploads from this device private.
  - Refresh tokens renew session tokens automatically (`offline_access` is requested when advertised). If renewal fails, read/search commands fall back to the device token (your own sessions only) with a stderr notice, while `--owner` prompts for re-login. Destructive deletes (`sessions rm`) require a session token issued within the last 10 minutes and trigger a refresh automatically.
  - Discovery endpoints must use `https:` (or `http:` on `localhost`/`127.0.0.1`). Discovery documents naming any other scheme (such as `file:` or `smb:`) are refused, and Seshi opens only `http:` or `https:` pages.
- **GitHub (`[auth.github]`):** Uses GitHub's device flow (`github.com/login/device`; `--browser` is not supported) requesting only the `read:org` scope to verify organization membership. The GitHub token is re-verified on every session token renewal, revoking read/search access within an hour of leaving the organization.
- **Google (`[auth.oidc]`):** Standard OIDC flow using Google's installed-app client configuration. `--browser` requests offline access to obtain a refresh token.
- **Organization key (`--key -`):** Reads the shared org key from stdin (or prompts interactively without echo). The claimed username resolves on every command from: `SESHI_USER` -> CLI config `user` (`--user` saves it) -> `git config user.email` -> OS username (printable ASCII required).
- **Issued or static token (`--token -`):** Accepts an admin, service, device, or static token from stdin. Device tokens can read and search only their own owner's sessions.
- **Egress proxy auth (`--proxy-auth`):** Stores no secret and sends no `Authorization` header; relies on a network egress proxy (such as a Claude Code cloud environment) to inject authorization headers ([Claude Code cloud sessions](capture.md#claude-code-cloud-sessions)).

### Credential storage

By default, Seshi stores credentials in plaintext in `credentials.json` (mode `0600`) beside the CLI config. Set `keychain = true` in the CLI config or `SESHI_KEYCHAIN=true` to use the OS keychain via `Bun.secrets` (macOS Keychain, Windows Credential Manager, or Linux Secret Service) under the `seshi` service name, with `credentials.json` as fallback. On upgrade, Seshi tries once to move old keychain credentials to the file; macOS may prompt during the move. See [credential storage and recovery](config.md#credential-storage).

Keep `logins.json` in the same folder private as well: it can include an IdP's client secret alongside the auth mode, resolved identity, token endpoints, expiry times, and persistent machine ID (kept across logouts so signing in again replaces this machine's device token rather than adding one). Secrets are never passed via environment variables.

`seshi logout` removes local credentials (`--all` clears all servers) and prints the active device token ID so an admin can revoke it server-side with `seshi tokens revoke <id>` if needed. If `seshi logout` warns about leftover keychain entries, remove only the obsolete entries for that server under the `seshi` service.

### Joining with an invite

An admin generates an invite with `seshi invite alice` and sends the resulting one-line install command:

```sh
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh -s -- --join 'https://seshi.acme.com/join#seshi_…'
```

On Windows, use `install.ps1` with `-Join`. If `seshi` is already installed, run `seshi join '<link>'` directly.

`seshi join` redeems the invite (`POST /v1/auth/invites/redeem`), stores credentials, runs `seshi capture install`, and offers an opt-in backfill of the last 30 days of local sessions (pass `--backfill <duration>`, `--backfill all`, or `--no-backfill` to skip prompting; backfilled sessions default to `owner` visibility). Opening the link in a browser displays the same install command; the invite token resides in the URL fragment (`#`) and is never sent to the server over HTTP GET.

- **Single-use and expiration:** Invites expire after 7 days by default (`--expires`, max 30 days) and can only be redeemed once. `seshi join` rejects plain `http:` URLs except localhost.
- **Without an IdP:** The invite binds to the named owner and issues a non-expiring device token with org-wide read/search access (scoped strictly to that owner for uploads). Revoke with `seshi tokens revoke <id>` or `--owner`.
- **With an IdP:** The recipient completes IdP sign-in during `join`. An invite created without `<owner>` or `--email` accepts any IdP user; otherwise it enforces an exact match without consuming the invite on mismatch.

List invites and redemption history with `seshi tokens ls --kind invite --all`.

## Related guides

- [Search and SQL](search.md): full-text query syntax, filters, SQL views, and index administration.
- [Redaction](redaction.md#trying-and-applying-rules): testing custom rule packs, backfilling stored sessions, and sweeping orphaned traces.
