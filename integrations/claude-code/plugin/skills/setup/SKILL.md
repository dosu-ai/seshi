---
name: setup
description: Set up seshi (session capture for coding agents) on this machine or for a team, step by step. Use when the user runs /seshi:setup, or asks to install, set up, configure, try out, or join a team's seshi, or to deploy a seshi server or serverless bucket.
---
# Agent-guided setup

Runbook for coding agents (Claude Code, Codex, Grok Build, and others) configuring Seshi on behalf of a developer, covering local sandboxes, solo capture, team deployments, and joining an existing team.

Follow the steps in order. The developer makes every decision; ask concise questions, explain each action in one sentence, run commands, and inspect structured JSON output.

## Ground rules

1. **Never expose secrets in model context.** Org keys, admin tokens, bucket credentials, session-signing keys, IdP client secrets, and invite links (including `seshi-invite-*.txt` files) must never appear in stdout, tool output, or command arguments, because transcripts may later be uploaded by Seshi.
   - Never run `cat`, `echo`, or `grep` on secret files, and never pass secrets as flags (`--key <value>`, `--token <value>`). Use stdin flags (`--key -`, `--token -`).
   - Write generated secrets directly to mode-`0600` files using `( umask 077; set -C; … )` (`set -C` prevents clobbering existing secrets). Write to a `.new` temp file and rename only on success; use `test -s <file>` to verify non-empty files without reading them.
   - Pipe secrets directly from files into commands without printing them:

     ```sh
     # Using jq (errors instead of piping "null" if the key is missing)
     jq -r '.org_key.token // error("no org key in this file")' secrets/admin-init.json \
       | seshi login --server <url> --key -

     # Without jq
     python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["org_key"]["token"])' secrets/admin-init.json \
       | seshi login --server <url> --key -
     ```

   - Generate random secrets without displaying them:

     ```sh
     # Standalone secret file
     ( umask 077; set -C; openssl rand -hex 32 > secrets/seshi-session-key )

     # Append to .env only if not already set (grep -q prints nothing)
     grep -q '^SESHI_AUTH__SESSION_KEYS__K1=' .env || \
       printf 'SESHI_AUTH__SESSION_KEYS__K1=%s\n' "$(openssl rand -hex 32)" >> .env
     ```

     Replacing an existing session key signs out all users. Always confirm before rotating.
   - When only the developer possesses a secret (cloud bucket keys, admin-provided org keys, invite links), instruct them to run that command in their own terminal or save the secret to a local file you can pipe from. Never ask them to paste secrets into chat.

2. **Keep the developer in the loop for interactive sign-in.** For IdP device authorization flow, display the verification URL and short code from the log, wait for the developer to authorize in their browser, and verify completion.
3. **Preview changes outside the workspace.** Before running `seshi capture install` or `seshi setup --local --yes`, run a dry run (`--dry-run --json` or `seshi setup --local --json`), display which files will change, and wait for explicit approval.
4. **Parse `--json` and exit codes.** Every command except `serve` and `hook` accepts `--json`, outputting a single JSON document to stdout or `{"error": {"code", "message"}}` to stderr.
   - `0` ok · `2` usage · `3` invalid config/store · `4` not found · `5` auth error · `6` conflict · `7` unreachable · `8` attention required.
   - On any exit code other than `0` or `8`, surface the error message to the developer and stop.
5. **Batch questions and inspect first.** Never ask for information you can detect by running a read-only command.

> [!TIP]
> Long-running commands (`seshi local`, `seshi login` while waiting, `seshi serve`) should be launched in the background with output redirected to a log file (for example, a background Bash tool call or `nohup … > log 2>&1 &`). Read the log file for URLs or device codes and stop the process when finished.

## 1. Inspect the current environment

Run read-only diagnostics first:

```sh
seshi --version                   # verify installation
seshi whoami --json               # check active server or serverless config (exit 5 if unconfigured)
seshi capture status --json       # list configured agents and pending issues
```

If `seshi` is not installed, ask permission before running the installer:

```sh
# macOS / Linux
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh

# Windows PowerShell
# irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1 | iex

# Alternative: npm
# npm i -g @dosu/seshi
```

The Unix installer places `seshi` in `~/.local/bin` and updates shell profiles for new shells; invoke `~/.local/bin/seshi` in the current shell if `PATH` has not refreshed.

If `seshi whoami --json` already reports an active server or bucket, summarize the current configuration, run `seshi doctor --json` ([Step 5](#5-check-it-works)), and ask whether the developer wants to modify anything before starting over.

## 2. Gather requirements

Ask the relevant questions together in one message:

1. **Setup goal:**
   - **Evaluate in a sandbox** (isolated local instance with sample data; modifies nothing outside local data dir) -> go to [3a](#3a-just-trying-it).
   - **Individual developer** (capture personal sessions to a local folder or personal bucket) -> go to [3b](#3b-just-me).
   - **Team administrator** -> ask questions 2–4 below.
   - **Joining an existing team** -> ask if the admin sent an invite link (`--join` command or `/join#seshi_…` URL) and instruct them to reply *yes* or *no* without pasting the link. If no invite link, ask for the server URL or bucket URL. Go to [3e](#3e-joining-a-team).
2. **Team architecture (admins only):** Recommend a server and summarize the trade-off:
   - **Server (recommended):** Centralizes bucket credentials, enables IdP authentication, enforces server-side redaction, provides a shared search index, and supports OTLP, Datadog, and S3 sources.
   - **Serverless:** No server to host; each laptop writes directly to its own prefix in a shared bucket using its own bucket credentials. Best for small, high-trust teams.
3. **Storage backend:** Local directory (`file://`, single machine), AWS S3 (`s3://`), Cloudflare R2 (`r2://`), Azure Blob Storage (`az://`), Google Cloud Storage (`gs://`), or an S3-compatible store with conditional writes such as MinIO (`s3://` with `--endpoint`). Backblaze B2, DigitalOcean Spaces, and GCS's S3-interop API lack conditional writes and are unsupported.
4. **Hosting and authentication (server admins only):**
   - **Hosting:** Docker Compose (`deploy/compose/`), Kubernetes (`oci://ghcr.io/dosu-ai/charts/seshi`), another container runtime (`ghcr.io/dosu-ai/seshi`), or running locally to test.
   - **Authentication:** OIDC IdP (Okta, Entra ID, Google, Auth0, Keycloak), GitHub org, or shared org key.

Also run `seshi capture install --dry-run --json` to list detected agents (`agents[].agent`) and confirm which ones to enable (default: all detected).

## 3a. Just trying it

Start the isolated local sandbox in the background and log output to a file:

```sh
seshi local --no-open --json
```

Read the first JSON line from the log to extract `url` (loopback URL on `127.0.0.1` with a one-time token) and `sample` (redacted record counts and triggered rules). Share the URL with the developer, then demonstrate CLI queries against the sandbox:

```sh
seshi local sessions ls
seshi local search "pool timeout"
seshi setup --local --json        # preview real local capture without modifying files
```

Nothing outside `~/.local/share/seshi/local` is touched. If the developer wants to enable real capture, show the `destination` and `agents` from the preview and, with approval, run `seshi setup --local --yes --json`.

> [!NOTE]
> `seshi setup --local` enables all detected agents at once. If the developer selected only a subset of agents, or if you are running inside Claude Code with the Seshi plugin already installed (which already provides Claude Code hooks), use `seshi init --serverless` from [3b](#3b-just-me) instead to avoid duplicate hooks.

Proceed to [Step 5](#5-check-it-works). To remove the sandbox later, run `seshi local down` followed by `seshi local rm --yes`.

## 3b. Just me

### Option A: Local directory (all detected agents)

```sh
seshi setup --local --json        # preview changes
seshi setup --local --yes --json  # after approval: creates ~/.local/share/seshi/store and installs hooks
```

With `--json`, no historical sessions are uploaded automatically. Ask whether the developer wants to backfill the last 30 days (`--backfill 30d`) or all historical sessions (`--backfill all`), noting that backfilled sessions are stored as `owner`-only.

### Option B: Local directory (selected agents or Claude Code plugin)

Initialize the local store without auto-installing hooks, then install specific agents in [Step 4](#4-wire-in-the-agents):

```sh
seshi init --serverless --url "file://$HOME/.local/share/seshi/store" --owner <name> --json
```

### Option C: Personal object storage bucket

```sh
seshi init --serverless --url s3://<bucket>/<prefix> --region <region> --owner <name> --json
# Other backends:
#   r2://<bucket>/<prefix> --account-id <id>
#   az://<container>/<prefix> --account-name <name>
#   gs://<bucket>/<prefix>
#   s3://<bucket>/<prefix> --endpoint <url>   # MinIO and compatible stores
```

Ask for `<name>` (email or username; lowercased automatically) because non-interactive `init` does not guess owner names.

When run without a TTY, `seshi init` relies on ambient cloud credentials (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, `S3_*`, ECS/EKS Pod Identity/EC2 IAM roles on AWS, `R2_*`, `AZURE_STORAGE_*`, or `gcloud auth application-default login` for `gs://`; `AWS_PROFILE` is not supported yet). If the developer prefers storing a static key in the CLI credential store (`credentials.json`, mode `0600` by default, or the OS keychain if enabled), ask them to run the `seshi init` command directly in their own terminal so it prompts securely. `init` runs a conditional-write storage test and exits `3` if the store is unsupported.

Proceed to [Step 4](#4-wire-in-the-agents).

## 3c. A team, serverless

As the admin (using credentials that can write across the bucket):

```sh
seshi init --serverless --url s3://<bucket>/<prefix> --region <region> --owner <name> --admin --json
seshi admin config pull seshi-config
```

Offer to review `seshi-config/seshi.toml` (redaction packs, model review, search; see [Configuration](https://github.com/dosu-ai/seshi/blob/main/docs/config.md)). Store model review keys as `{ env = "NAME" }`, never literal values. Preview and apply with:

```sh
seshi admin config push seshi-config --dry-run
seshi admin config push seshi-config
```

Each team member needs their own bucket credentials scoped to their `owners/<name>/` prefix where supported (see [Example AWS IAM policies](https://github.com/dosu-ai/seshi/blob/main/docs/serverless.md#example-aws-iam-policies); R2, Azure, and GCS do not support per-prefix credential scoping).

Prepare an onboarding snippet for the admin to share with teammates:

```sh
seshi init --serverless --url s3://<bucket>/<prefix> --region <region> --owner <their-name>
seshi capture install
seshi doctor
```

Proceed to [Step 4](#4-wire-in-the-agents) for the admin's own machine.

## 3d. A team, with a server

Work inside the deployment directory (either the Docker Compose kit directory or a dedicated folder). Create a restricted secrets directory and add it to `.gitignore` if inside a git repository:

```sh
( umask 077; mkdir -p secrets )
```

### 1. Write configuration

- **Docker Compose kit:** Copy `deploy/compose/.env.example` to `.env` (`chmod 600 .env`) and configure `SESHI_*` variables.
- **Standalone / Kubernetes:** Create `seshi.toml` starting from `seshi.example.toml`. Reference all secrets via `{ env = "NAME" }` or `{ file = "/path" }`. Prefer cloud workload identity (ECS task role, EKS Pod Identity, GKE Workload Identity, AKS workload identity) over static bucket keys:

```toml
[store]
url = "s3://<bucket>/<prefix>"
region = "<region>"
```

**OIDC IdP sign-in:** Have the developer register a public native OIDC client with Device Authorization Grant enabled (no client secret) and provide the issuer URL and client ID. Ask which claim identifies owners (`email` matches org-key usernames; `oid` for Entra ID; `sub` default) and who should have admin privileges (`admins` email list or `oidc.admin_group`):

```toml
[auth]
admins = ["<admin-email>"]          # or configure oidc.admin_group

[auth.oidc]
issuer = "https://<idp>"
client_id = "<client-id>"
owner_claim = "email"

[auth.session_keys]
k1 = { file = "/absolute/path/to/secrets/seshi-session-key" }
```

Generate the session-signing key without exposing it (`( umask 077; set -C; openssl rand -hex 32 > secrets/seshi-session-key )`). Ensure `{ file = … }` paths are valid inside the container (the container runs as UID `1000` and needs read permission). For the Docker Compose kit, append `SESHI_AUTH__SESSION_KEYS__K1` to `.env` using the guarded `printf` from the ground rules. Omit `[auth.oidc]` if using org-key authentication only.

Validate the configuration:

```sh
seshi config check --config seshi.toml --json
# Docker kit: docker compose run --rm seshi config check --json
```

### 2. Initialize admin token and org key

`seshi admin init` outputs the initial admin token and org key once. Capture output straight to a restricted file without printing it to stdout:

```sh
test -s secrets/admin-init.json && echo "already saved" || ( umask 077; set -C
  if seshi admin init --config seshi.toml --json > secrets/admin-init.json.new
  then mv secrets/admin-init.json.new secrets/admin-init.json
  else rm -f secrets/admin-init.json.new; exit 1; fi )
```

If only the deployed runtime has bucket credentials (for example, workload identity or Docker Compose), run `admin init` inside the container instead:

- **Docker Compose:** `docker compose exec -T seshi seshi admin init --json`
- **Kubernetes:** `kubectl exec -i <server-pod> -- seshi admin init --json`

Instruct the developer to save both secrets from `secrets/admin-init.json` into a password manager and delete the file. Exit code `6` indicates `admin init` was already run previously; only pass `--force` (creates a new admin token) or `--rotate-org-key` (replaces the org key, requiring every member to sign in again) with explicit developer approval, saving output to a new filename.

### 3. Start and verify the server

- **Docker Compose:** `docker compose up -d --wait` (add `compose.tls.yaml` with `KIT_SITE_ADDRESS` for automatic HTTPS via Caddy).
- **Kubernetes:** Follow the Helm chart README.
- **Standalone:** Run the container image or `seshi serve --config seshi.toml` behind TLS.

Verify health and server checks:

```sh
seshi healthcheck --url https://<server>/healthz --json
seshi doctor --config seshi.toml --json
```

### 4. Sign in the admin workstation

- **With an IdP:** Follow the "without an invite" IdP flow in [3e](#3e-joining-a-team).
- **Without an IdP:** Pipe the admin token from `secrets/admin-init.json`:

```sh
jq -r '.admin.token // error("no admin token in this file")' secrets/admin-init.json \
  | seshi login --server https://<server> --token - --json
```

### 5. Invite team members

Generate single-use invite links (default 7-day expiry, max 30 days) without exposing them in model context. Either ask the developer to run `seshi invite` directly in their terminal, or redirect output to a mode-`0600` file:

```sh
f=~/seshi-invite-<username>.txt
test -s "$f" && echo "already saved" || ( umask 077; set -C
  if seshi invite <username> > "$f.new"
  then mv "$f.new" "$f" || { echo "invite saved to $f.new"; exit 1; }
  else rm -f "$f.new"; exit 1; fi )
```

With an IdP, use `seshi invite --email <address>` (or omit arguments to allow any IdP member). Track redemptions with `seshi tokens ls --kind invite --all`. Once all members have joined, the admin can disable org-key auth by setting `auth.org_key.enabled = false` ([Configuration](https://github.com/dosu-ai/seshi/blob/main/docs/config.md)).

Proceed to [Step 4](#4-wire-in-the-agents).

## 3e. Joining a team

### With an invite link (recommended)

1. Inform the developer that the invite command installs `seshi`, signs them in, modifies agent settings via `seshi capture install`, and prompts before uploading past sessions. (If `seshi` is already installed and they want to preview hook changes first, they can run `seshi join --no-capture '<link>'`.)
2. Ask them to run the command directly in their own terminal; never paste the link into chat. Optional flags: `--no-backfill` (skip history prompt) or `--backfill all` (upload all past sessions without prompting).
3. Once complete, verify with `seshi whoami --json` and `seshi capture status --json`. If agents are already registered, skip to offering the status line and MCP in [Step 4](#4-wire-in-the-agents), then proceed to [Step 5](#5-check-it-works).

### Server with IdP (without an invite)

Run `seshi login --server https://<server>` in the background logging to a file (or ask the developer to run it in their terminal). Read `To sign in, open <URL> and enter the code <CODE>` from the log, display both to the developer, and wait for exit `0`. Use `--browser` if the IdP does not support device flow.

### Server with org key (without an invite)

Ask the developer to either run `seshi login --server <url>` in their own terminal or save the org key to a restricted file (for example, `~/seshi-org-key`) and pipe it:

```sh
seshi login --server https://<server> --key - --user <email> --json < ~/seshi-org-key
```

Offer to delete `~/seshi-org-key` afterward since Seshi stores the key in `credentials.json` (mode `0600`) by default, or in the OS keychain if enabled.

### Serverless bucket

Run `seshi init --serverless --url <url> … --owner <name>` as described in [3b](#3b-just-me).

Verify with `seshi whoami --json`, then proceed to [Step 4](#4-wire-in-the-agents).

## 4. Wire in the agents

Preview hook changes first:

```sh
seshi capture install --dry-run --json
```

Show the developer each file that will be created or modified (`agents[].files[].path` and `summary`) and any skipped agents. After approval, install explicitly named agents:

```sh
seshi capture install <agents…> --json
```

- Always pass explicit agent names (omitting names installs every detected agent).
- Omit any agent that `seshi capture status --json` lists with `hooks_elsewhere: true`. A plugin or managed settings already provides its Seshi hooks.
- Add `--service` to keep the background uploader running between sessions (launchd, systemd user unit, or Windows Task Scheduler).
- **Claude Code plugin:** If you are running inside Claude Code with the Seshi plugin installed, the plugin already provides hooks and `/session-capture`. Omit `claude-code` from `capture install` (skip `install` if no other agents are selected) and offer to add `"statusLine": {"type": "command", "command": "seshi statusline"}` to `~/.claude/settings.json`.
- Remind the developer to restart pi and OpenCode after installation; note the optional Grok Build status bar extension.

Offer to configure the read-only MCP server ([MCP server](https://github.com/dosu-ai/seshi/blob/main/docs/agents.md)):

- **Claude Code:** `claude mcp add --scope user seshi -- seshi mcp`
- **Codex:** `codex mcp add seshi -- seshi mcp`
- **Other clients:** `{"command": "seshi", "args": ["mcp"]}`

## 5. Check it works

Run end-to-end verification:

```sh
seshi capture status --json
seshi doctor --json
```

Immediately after setup, `doctor` may report zero captured sessions. This is expected because the current session started before hooks were registered. Ask the developer to open a new agent session, run a single turn, and re-run `seshi doctor --session --json` (or `seshi doctor --json`). In serverless mode, `doctor` also verifies the bucket marker, conditional writes, read permissions, and shared settings.

## 6. Summarize setup and next steps

If past sessions were backfilled, run a quick CLI query (`seshi search <term> --limit 3` or `seshi sessions recent --limit 5`) and summarize a sample result. (A newly registered MCP server activates in the next session.)

Provide a concise summary covering:

- Where sessions are stored and who can read them.
- How to disable and retract capture for any active session (`/session-capture off`, or `$session-capture off` in Codex).
- Any remaining manual tasks (onboarding teammates, moving `secrets/admin-init.json` to a password manager and deleting it, configuring TLS).

Conclude with these next steps in order:

1. **Explore captured sessions and cost insights:** Run `seshi explore` (offer to start it in the background and provide the local URL).
2. **Query sessions from your agent:** Start a new session with `seshi mcp` enabled and ask: *"Use seshi MCP to identify repetitive human feedback and agent friction in my sessions."*
3. **Continue working:** New sessions display `Session Capture ◉` in the status line and upload automatically; run `seshi doctor` anytime to verify capture health.
