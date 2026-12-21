---
name: setup
description: Set up seshi (session capture for coding agents) on this machine or for a team, step by step. Use when the user runs /seshi:setup, or asks to install, set up, configure, try out, or join a team's seshi, or to deploy a seshi server or serverless bucket.
---
# Agent-guided setup

These are instructions for a coding agent that is setting up Seshi for a person. They cover a trial, one person's machine, a whole team, and joining a team that already has Seshi.

Follow the steps in order. The person makes every decision. Say in one sentence what each command does before you run it.

## Rules for every step

1. **Keep secrets out of the conversation.** Your transcript can be uploaded by Seshi itself, so a secret you print is a secret you share. Follow [Handle secrets](#handle-secrets).
2. **Show changes before you make them.** Run the preview that each step gives, show the person which files will change, and wait for a clear yes.
3. **Check each result.** Add `--json` to get one JSON document on standard output. Errors go to standard error as `{"error": {"code", "message"}}`. Only `serve`, `hook`, `explore`, `mcp`, `local exec`, and `local logs` don't take it.
4. **Stop on an error.** If a command exits with anything but `0` or `8`, show the person the message and ask what to do. `8` means that the command ran and found something to look at.
5. **Ask once.** Put your questions in one message, and don't ask what a read-only command can tell you.

| Exit code | Meaning |
| --- | --- |
| `2` | You used a wrong option |
| `3` | The configuration is invalid, or doesn't allow this |
| `4` | Not found |
| `5` | Not signed in, or not allowed |
| `6` | It already exists, or something else changed it |
| `7` | The server or bucket can't be reached |

### Handle secrets

Organization keys, admin tokens, bucket keys, session signing keys, client secrets, and invite links are all secrets.

- **Never print one.** Don't run `cat`, `echo`, or `grep` on a file that holds one. To check that a file has something in it, use `test -s <file>`.
- **Never put one in a command.** `seshi` reads a key or token from standard input with `--key -` and `--token -`.
- **Never ask the person to paste one here.** Ask them to run that command in their own terminal, or to save the secret in a file that only they can read.

Make a new secret without showing it:

```sh
( umask 077; mkdir -p secrets; set -C; openssl rand -hex 32 > secrets/seshi-session-key )
```

Pass one from a JSON file to a command:

```sh
jq -r '.org_key.token // error("no org key in this file")' secrets/admin-init.json \
  | seshi login --server <url> --key -
```

If `jq` isn't installed, use Python:

```sh
python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["org_key"]["token"])' secrets/admin-init.json \
  | seshi login --server <url> --key -
```

## 1. See what is already there

```sh
seshi --version
seshi whoami --json
seshi capture status --json
```

| What you see | What to do |
| --- | --- |
| `seshi: command not found` | Ask to install it, as below |
| `whoami` exits with `5` and says `not signed in: run seshi login --server <url>` | Nothing is set up yet. Go to [step 2](#2-ask-what-the-person-wants) |
| `whoami` exits with `5` and says anything else | This machine is already set up, and needs a new sign-in or key. Ask the person before you change anything |
| `whoami` exits with `0` | Seshi is already set up. Tell the person what `where` and `identity.owner` say, run [step 5](#5-check-that-it-works), and ask what they want to change |

To install Seshi on macOS or Linux:

```sh
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://github.com/dosu-ai/seshi/releases/latest/download/install.ps1 | iex
```

`npm i -g @dosu/seshi` works on all of them. The installer adds Seshi to the `PATH` of new shells only. In this one, use the full path it prints, such as `~/.local/bin/seshi`.

## 2. Ask what the person wants

Run `seshi capture install --dry-run --json` first. Its `agents[].agent` lists the coding agents on this machine, so you can ask which ones to capture. Exit code `4` means that it found none.

Then ask what they want to do:

| They want to | Go to |
| --- | --- |
| See how Seshi works, with sample data | [Try it in a sandbox](#3a-try-it-in-a-sandbox) |
| Capture their own sessions, for themselves | [One person](#3b-one-person) |
| Set it up for a team | Ask the questions below |
| Join a team that has it | [Join a team](#3e-join-a-team) |

For a team, also ask:

1. **A server, or straight to a bucket?** Recommend a server. It keeps the bucket's keys off laptops, lets people sign in with the company's identity provider, and redacts again on the server. Without one, each laptop holds a bucket key and writes to the bucket directly, which suits a small team that trusts each other.
2. **Where should sessions be stored?** Amazon S3, Cloudflare R2, Azure Blob Storage, Google Cloud Storage, or an S3-compatible store that supports conditional writes, such as MinIO. Backblaze B2, DigitalOcean Spaces, and Wasabi don't say whether they do, so test one before you pick it. For Google Cloud, use `gs://`, because its S3-compatible address doesn't support them.
3. **For a server, where will it run?** Docker Compose, Kubernetes, or another place that runs containers.
4. **For a server, how will people sign in?** An identity provider such as Okta, Entra ID, or Google, a GitHub organization, or one shared key.

## 3a. Try it in a sandbox

```sh
seshi local up -d --no-open --json
```

Give the person the `url` from the output. It opens a page with a sample session, and works only on this machine. Then show them a search:

```sh
seshi local sessions ls
seshi local search "pool timeout"
```

The sandbox keeps everything in `~/.local/share/seshi/local` and changes nothing else. If port 7300 is taken, this exits with `3` and the message says that it cannot listen there. Add `--port 0` to use a free port.

If they want to capture their own sessions next, go to [One person](#3b-one-person). To remove the sandbox, run `seshi local down --rm`.

## 3b. One person

Pick the first row that fits:

| Situation | Use |
| --- | --- |
| They want sessions in a bucket | [In a bucket](#in-a-bucket) |
| They chose only some of their agents, or this is Claude Code with Seshi's plugin | [On this machine, with some agents](#on-this-machine-with-some-agents) |
| Anything else | [On this machine, with every agent](#on-this-machine-with-every-agent) |

### On this machine, with every agent

1. Preview it. Show the person `destination.url` and every path under `agents[].files`:

   ```sh
   seshi setup --local --json
   ```

2. Ask if they also want to upload past sessions. If so, add `--backfill 30d` for up to 200 sessions from the last 30 days, or `--backfill all` for everything. Without it, `--json` uploads none.

3. After they agree:

   ```sh
   seshi setup --local --yes --json
   ```

This installs the hooks too, so go to [step 5](#5-check-that-it-works). Exit code `6` means that this machine already uses a server.

### On this machine, with some agents

```sh
seshi init --serverless --url "file://$HOME/.local/share/seshi/store" --owner <name> --json
```

Go to [step 4](#4-install-the-hooks).

### In a bucket

Ask for a name to store sessions under, such as their email or username. If you leave out `--owner`, Seshi uses their system username.

```sh
seshi init --serverless --url s3://<bucket>/<prefix> --region <region> --owner <name> --json
```

| Store | Use instead |
| --- | --- |
| Cloudflare R2 | `--url r2://<bucket>/<prefix> --account-id <id>` |
| Azure Blob Storage | `--url az://<container>/<prefix> --account-name <name>` |
| Google Cloud Storage | `--url gs://<bucket>/<prefix>` |
| MinIO and other S3-compatible stores | `--url s3://<bucket>/<prefix> --endpoint <url>` |

When you run this, Seshi can't ask for a key. It uses the credentials already in the environment: `AWS_*`, `S3_*`, `R2_*`, or `AZURE_STORAGE_*` variables, a cloud role, or `gcloud auth application-default login`. It doesn't support `AWS_PROFILE`.

If there are none, ask the person to run the same command in their own terminal, without `--json`. It asks for the key there and saves it.

Exit code `3` can mean that the store doesn't support the conditional writes Seshi needs. The message says so. Go to [step 4](#4-install-the-hooks).

## 3c. A team without a server

1. Set up the bucket, with credentials that can write all of it:

   ```sh
   seshi init --serverless --url s3://<bucket>/<prefix> --region <region> --owner <name> --admin --json
   ```

2. Download the team's settings and go through `seshi-config/seshi.toml` with the person. They can add redaction rules, model review, and search settings ([Shared settings](https://github.com/dosu-ai/seshi/blob/main/docs/serverless-admin.md#change-shared-settings)). Write a key as `{ env = "NAME" }`, never as its value.

   ```sh
   seshi admin config pull seshi-config
   seshi admin config push seshi-config --dry-run
   ```

3. After they agree, run the `push` again without `--dry-run`.

4. Tell the person that each teammate needs a bucket key of their own. On AWS, a policy can limit each key to its owner's folder ([Example AWS IAM policies](https://github.com/dosu-ai/seshi/blob/main/docs/serverless.md#example-aws-iam-policies)). R2, Azure, and Google Cloud can't limit a key to a folder.

5. Give the person this to send to teammates:

   ```sh
   seshi init --serverless --url s3://<bucket>/<prefix> --region <region> --owner <their-name>
   seshi capture install
   seshi doctor
   ```

Go to [step 4](#4-install-the-hooks) for this machine.

## 3d. A team with a server

### Write the config

Work in the folder you deploy from. If it is a Git repository, add `secrets/` and `.env` to `.gitignore` before you create them.

- **Docker Compose:** use the [Docker Compose kit](https://github.com/dosu-ai/seshi/blob/main/deploy/compose/README.md). Copy `.env.example` to `.env`, run `chmod 600 .env`, and set the `SESHI_*` variables there.
- **Kubernetes:** use the [Helm chart](https://github.com/dosu-ai/seshi/blob/main/deploy/helm/seshi/README.md) and put the config in its values.
- **Anywhere else:** start from [`seshi.example.toml`](https://github.com/dosu-ai/seshi/blob/main/seshi.example.toml) and save it as `seshi.toml`.

Set where sessions go. In a cloud, prefer the machine's own role to a stored bucket key:

```toml
[store]
url = "s3://<bucket>/<prefix>"
region = "<region>"
```

For an identity provider, ask the person to register a native app with the device flow turned on. Then ask them for the issuer URL, the client ID, and who should be an admin:

```toml
[auth]
admins = ["<admin-email>"]

[auth.oidc]
issuer = "https://<idp>"
client_id = "<client-id>"
owner_claim = "email"

[auth.session_keys]
k1 = { file = "/absolute/path/to/seshi-session-key" }
```

[Set up sign-in](https://github.com/dosu-ai/seshi/blob/main/docs/server-access.md#set-up-sign-in) covers Google, GitHub, and admin groups. If the team shares one key instead, leave out `[auth.oidc]` and `[auth.session_keys]`.

Make the session key with the command in [Handle secrets](#handle-secrets). The path has to work inside the container, which runs as user `1000` and has to be able to read the file. For Docker Compose, add the key to `.env` instead, without printing it:

```sh
grep -q '^SESHI_AUTH__SESSION_KEYS__K1=' .env || \
  printf 'SESHI_AUTH__SESSION_KEYS__K1=%s\n' "$(openssl rand -hex 32)" >> .env
```

Replacing a session key that is already in use signs everyone out, so ask first.

Check the config. Exit code `3` means that the server won't start with it, and the output says why:

```sh
seshi config check --config seshi.toml --json
docker compose run --rm seshi config check --json    # Docker Compose
```

### Start the server

| Where | How |
| --- | --- |
| Docker Compose | `docker compose up -d --wait` |
| Kubernetes | Install the chart as its README says |
| Anywhere else | Run the `ghcr.io/dosu-ai/seshi` image, or `seshi serve --config seshi.toml`, behind HTTPS |

Laptops need an `https://` address. For Docker Compose, the kit's `compose.tls.yaml` adds HTTPS when you set `KIT_SITE_ADDRESS`. Check that the server answers:

```sh
seshi healthcheck --url https://<server>/healthz --json
```

### Create the first credentials

**On Kubernetes,** the chart usually does this. It saves an admin token and the organization key in a Secret whose name ends in `-initial-admin`, unless you set `bootstrap.secretName`. Find it by name, without reading it:

```sh
kubectl -n <namespace> get secrets -o name | grep initial-admin
```

Run `seshi admin init` yourself only if there is no such Secret.

**Anywhere else,** `seshi admin init` prints both, once. Send them to a file, and never to your output:

```sh
test -s secrets/admin-init.json && echo "already saved" || ( umask 077; mkdir -p secrets; set -C
  if seshi admin init --config seshi.toml --json > secrets/admin-init.json.new
  then mv secrets/admin-init.json.new secrets/admin-init.json
  else code=$?; rm -f secrets/admin-init.json.new; exit $code; fi )
```

For Docker Compose, replace the `seshi admin init …` command in that script with `docker compose exec -T seshi seshi admin init --json`. On Kubernetes, use `kubectl -n <namespace> exec deploy/<name> -- seshi admin init --json --set store.url=<the chart's store.url>`.

Exit code `6` means that the server already has credentials. Stop and ask the person if they have them. Two options replace lost ones. Both need a clear yes, and a new file name in the script, so that you don't lose what is in the old file:

- `--force` makes another admin token. The lost one keeps working, so find it with `seshi tokens ls --kind admin` and revoke it.
- `--rotate-org-key` replaces the shared key. Everyone who uses it then has to sign in again.

Ask the person to copy both secrets into a password manager.

### Sign in this machine

- **With an identity provider or GitHub:** follow [With an identity provider](#with-an-identity-provider).
- **With a shared key, or before sign-in is set up:** use the admin token from the file:

  ```sh
  jq -r '.admin.token // error("no admin token in this file")' secrets/admin-init.json \
    | seshi login --server https://<server> --token - --json
  ```

- **On Kubernetes:** use the one in the Secret:

  ```sh
  kubectl -n <namespace> get secret <name>-initial-admin -o jsonpath='{.data.admin-token}' \
    | base64 -d | seshi login --server https://<server> --token - --json
  ```

Then check the server's setup. A result other than `ok` says what to fix:

```sh
seshi doctor --config seshi.toml --json
```

### Invite the team

An invite link is a secret. Ask the person to run `seshi invite <username>` in their own terminal and send the result. It works once, and lasts 7 days unless they add `--expires` with up to `30d`.

With an identity provider, `seshi invite --email <address>` limits the invite to that person. With no name at all, anyone who can sign in can use it.

If the person wants you to make the links, save each one to a file that you don't read:

```sh
f=~/seshi-invite-<username>.txt
test -e "$f" && echo "already saved" || ( umask 077; set -C; seshi invite <username> > "$f" || { rm -f "$f"; exit 1; } )
```

See who has joined with `seshi tokens ls --kind invite --all --json`. Once everyone has signed in, suggest that the admin turn off the shared key with `auth.org_key.enabled = false`. While it works, anyone who has it can read other people's private sessions.

Go to [step 4](#4-install-the-hooks) for this machine.

## 3e. Join a team

Ask if they have an invite link. Tell them to answer yes or no, and not to paste it. If they don't have one, ask for the server's address or the bucket's URL.

### With an invite

1. Tell the person what the command in the invite does. It installs Seshi, signs them in, changes the settings of every coding agent it finds, and asks before it uploads past sessions.
2. Ask them to run it in their own terminal. If they want to see the changes to their agents first, they can run `seshi join --no-capture '<link>'`, and you can go on to [step 4](#4-install-the-hooks).
3. When they are done, check it with `seshi whoami --json` and `seshi capture status --json`. If their agents show `"installed": true`, go to [step 5](#5-check-that-it-works).

### With an identity provider

This waits for the person, so run it in the background and send its output to a file:

```sh
seshi login --server https://<server> > seshi-login.log 2>&1 &
```

Read the file until it shows `To sign in, open <address> and enter the code <code>`. Give both to the person. They aren't secret, and work only for this sign-in. Wait for the command to exit with `0`.

If the file shows an address to open but no code, the provider needs a browser on this machine. The person has 5 minutes to finish there.

### With a shared key

Ask the person to run this in their own terminal, where it asks for the key:

```sh
seshi login --server https://<server> --user <email>
```

Or ask them to save the key in a file that only they can read. Then run:

```sh
seshi login --server https://<server> --key - --user <email> --json < ~/seshi-org-key
```

Offer to delete the file afterward. Seshi keeps its own copy.

### With a bucket

Follow [In a bucket](#in-a-bucket), with the URL and the name that their admin gave them.

Check any of these with `seshi whoami --json`, then go to step 4.

## 4. Install the hooks

1. Preview the changes, naming the agents the person chose:

   ```sh
   seshi capture install <agent> <agent> --dry-run --json
   ```

2. Show them each `agents[].files[].path` with its `summary`, and wait for a yes.

3. Install:

   ```sh
   seshi capture install <agent> <agent> --json
   ```

- **Always name the agents.** Without names, Seshi installs hooks in every agent it finds.
- **Leave out an agent that already has hooks.** `seshi capture status --json` shows `"hooks_elsewhere": true` for it. A plugin or the company's settings provide them.
- **In Claude Code with Seshi's plugin,** leave out `claude-code`. If that leaves no agents, skip the install. Offer to add the status line to `~/.claude/settings.json`: `"statusLine": {"type": "command", "command": "seshi statusline"}`.
- **Pass on each agent's `notes`.** Amp, OpenCode, and pi have to be restarted before they capture.
- **Offer `--service`** if the person wants uploads to continue when no agent is running. It adds a service that starts when they log in.

Then offer to let their agent search past sessions. This changes the agent's settings, so ask first:

```sh
claude mcp add --scope user seshi -- seshi mcp    # Claude Code
codex mcp add seshi -- seshi mcp                  # Codex
```

For other agents, see [MCP server](https://github.com/dosu-ai/seshi/blob/main/docs/agents.md).

## 5. Check that it works

```sh
seshi capture status --json
seshi doctor --json
```

`problems` in the first one should be empty. `doctor` can say that it found no sessions. That is expected, because this session started before the hooks were installed.

Ask the person to open a **new** session in their agent and finish one turn. Then run `seshi doctor --json` again. Exit code `0` with that session listed means that capture works. With `8`, show them the failed check and its hint.

## 6. Finish

Tell the person:

- Where their sessions go, and who can read them.
- How to turn capture off for a session: `/session-capture off`, or `$session-capture off` in Codex. This also deletes what that session uploaded.
- What is left for them to do, such as inviting teammates or setting up HTTPS.

If `secrets/admin-init.json` exists, ask if both secrets are in their password manager. After they say yes, offer to delete the file.

Then suggest what to do next:

1. **Look at captured sessions and costs.** Offer to run `seshi explore --no-open` in the background and give them the address it prints.
2. **Ask their agent about past sessions,** in a new session: "Use seshi MCP to identify repetitive human feedback and agent friction in my sessions."
3. **Keep working.** New sessions show `Session Capture ◉` in the status line. `seshi doctor` checks capture at any time.
