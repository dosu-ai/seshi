# Claude Code cloud sessions through the plugin

An organization enables seshi's Claude Code plugin in Claude's server-managed settings with
`DOSU_SESHI_CLOUD_SERVER` in their `env`. In a cloud session (`CLAUDE_CODE_REMOTE=true`), the
plugin's SessionStart cloud setup (`plugin/hooks/capture.sh`) installs seshi, signs it in with
`--proxy-auth` (the environment's proxy adds the token), and the plugin's own `seshi hook
claude-code <event>` hooks then capture the session, once: a repository whose committed cloud
hooks have signed in keeps it, and a session above several clones is judged by each.

## Sub-features

- `cloud-setup`: the setup installs the pinned release, signs in through the proxy, and logs to
  `~/.local/state/seshi/cloud-setup.log`.
- `cloud-capture`: the plugin's hooks upload the session as the token's owner.
- `cloud-off`: `/session-capture off` in the session retracts what was uploaded.
- `cloud-repo`: with a repository's `.claude/seshi-cloud.sh` signed in, only it uploads.
- `cloud-multi`: a session above several clones, one of them excluded, is not uploaded.

## How to get to it (user POV)

- An Owner pastes the managed-settings JSON from `docs/capture.md` and sets up the cloud
  environment's allowed domain and network secret; then any cloud session at claude.ai/code.
- In the session: `seshi capture status`, `cat ~/.local/state/seshi/cloud-setup.log`,
  `/session-capture off`.
- From an admin's machine: `seshi sessions ls --owner <the token's owner>`.

## Driving it with control-seshi

Preconditions:

- A server run: `$C up --server`, `$C doctor` says `ready`. `RUN` is its folder (the `folder`
  line of `$C doctor`), `PORT` its `port` in `$RUN/run.json`, `ADMIN` the `admin.token` in
  `$RUN/admin.json`.
- A device token for the proxy: `$C cli --name dev -- tokens create device --owner
  alice@acme.com --json` while signed in as the admin (`echo "$ADMIN" | $C cli --name admin --
  login --server http://127.0.0.1:$PORT --token -`); `DEV` is its `token`.
- A stand-in for the environment's proxy, which adds the token to every request:
  `TOKEN=$DEV bun -e 'Bun.serve({port: 7899, fetch(r) { const u = new URL(r.url); const h = new
  Headers(r.headers); h.set("authorization", "Bearer " + process.env.TOKEN); h.delete("host");
  return fetch("http://127.0.0.1:'"$PORT"'" + u.pathname + u.search, {method: r.method, headers: h,
  ...(r.method === "GET" ? {} : {body: r.body})}); }})' &`.
- A VM home with no seshi on its PATH: `VM=$RUN/vm; mkdir -p $VM/home $VM/app/.git` and
  `export HOME=$VM/home NPM_CONFIG_PREFIX=$VM/npm PATH=$VM/npm/bin:/usr/local/bin:/usr/bin:/bin
  CLAUDE_CODE_REMOTE=true DOSU_SESHI_CLOUD_SERVER=http://127.0.0.1:7899 CLAUDE_PROJECT_DIR=$VM/app
  CLAUDE_ENV_FILE=$VM/home/claude-env` in the shell that runs the hooks (not `$C cli`).
- A transcript: `bun .claude/skills/verify-seshi/scripts/transcript.ts
  "$VM/home/.claude/projects/-vm-app/cl-1.jsonl" cl-1 "$VM/app" --turns 4`; `P` is
  `{"session_id":"cl-1","transcript_path":"<that file>","cwd":"<$VM/app>"}`.

- **Setup.** Run `echo "$P" | sh integrations/claude-code/plugin/hooks/capture.sh`. Exit 0;
  `seshi --version` prints the release in the script's `DOSU_SESHI_CLOUD_VERSION` default; the
  log says `signed in to http://127.0.0.1:7899 with seshi <that release>`; `$CLAUDE_ENV_FILE`
  exports `SESHI_SESSION_ID='cl-1'`.
- **Capture.** Run `echo "$P" | seshi hook claude-code Stop`, wait ten seconds. As the admin,
  `$C cli --name ls -- sessions ls --owner alice@acme.com` lists `claude-code/cl-1`.
- **Off.** In the VM shell, `. "$CLAUDE_ENV_FILE"; seshi capture off --session "$SESHI_SESSION_ID"
  --agent claude-code` says what was uploaded is being retracted; `sessions ls` then shows
  `cl-1` as `deleted`.
- **A repository's hooks.** In a fresh VM home, write `$VM/app/.claude/seshi-cloud.sh` with
  `seshi capture install claude-code --cloud --server http://127.0.0.1:7899 --repo $VM/app` and
  run each event through it and through the plugin's hooks at once. Only the script's seshi
  uploads; the plugin's `seshi hook` logs `left to the repository's own cloud hooks` in
  `~/.local/state/seshi/capture.log`. Without the script's hooks (as under
  `allowManagedHooksOnly`), the plugin's hooks upload it.
- **Several repositories.** Add `exclude = ["github.com/acme/payments"]` to the run's
  `[capture]`, restart it, and start a session in a folder holding two clones (`git init`,
  `git remote add origin https://github.com/acme/payments.git`, and one for `acme/web`).
  `seshi capture status --session <id> --agent claude-code` says it also ran in the payments
  clone, which the org excludes, and nothing of it is stored.

## Gotchas

- Run the hooks in the VM shell, not through `$C cli`: the run's environment sets
  `SESHI_NO_UPLOADER=1` and its own `XDG_*` folders, which a cloud VM does not have.
- The setup installs from npm: with the release unpublished (a version bump not released yet),
  put a `seshi` that prints that release first on the PATH instead (a shim to
  `bun apps/seshi/src/main.ts`).
- An uploader started by a hook keeps running after the recipe; stop it (`pkill -f "seshi daemon"`)
  before `$C down`.
