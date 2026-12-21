# Sign in to a server

Signing in saves a credential on your machine. Capture uses it to upload your sessions, and commands such as `seshi search` use it to read them. Admins can also [invite teammates](#invite-a-teammate) from here.

If your team writes straight to a bucket, there is no server to sign in to. Run `seshi init --serverless` instead ([Serverless mode](serverless.md)).

## Sign in

1. Run this with your server's address:

   ```sh
   seshi login --server https://seshi.acme.com
   ```

   Seshi asks the server how it signs people in, then takes you through it. You usually get a web address and a short code to enter there. Seshi waits until you finish in the browser.

2. Check who you are signed in as:

   ```sh
   seshi whoami
   ```

   ```text
   alice@acme.com on https://seshi.acme.com
     credential  device (a token), kept in credentials.json (plaintext, mode 0600)
     role        member
     scopes      search, sessions:read, sessions:write
     owner       verified
   ```

Seshi saves the address in its [CLI config](config-cli.md), so later commands don't need `--server`. Next, [set up capture](capture.md#set-up-capture).

If `seshi login` says that your CLI config uses serverless mode, remove its `[serverless]` table first. A machine uses one or the other.

## Join with an invite

An admin can send you one command that installs Seshi, signs you in, and turns on capture. Run it as it was sent:

```sh
curl -fsSL https://github.com/dosu-ai/seshi/releases/latest/download/install.sh | sh -s -- --join 'https://seshi.acme.com/join#seshi_…'
```

If you already have Seshi, run `seshi join '<link>'`. Opening the link in a browser shows the same instructions.

`seshi join` does three things:

1. **It signs you in.** If your team signs in through an identity provider or GitHub, you do that now, with the account the invite is for.
2. **It installs hooks** for every coding agent it finds, as `seshi capture install` does.
3. **It offers to upload past sessions.** In a terminal, it asks about the last 30 days. Nothing old is uploaded unless you say yes, and those sessions are private to you and your server's admins.

| Option | What it does |
| --- | --- |
| `--no-capture` | Leaves your agents alone. Run `seshi capture install` when you are ready |
| `--backfill <30d\|all>` | Uploads sessions from that long ago, or all of them, without asking |
| `--no-backfill` | Doesn't ask about past sessions |
| `--browser`, `--device` | Picks how to sign in through an identity provider |

> [!NOTE]
> In Seshi 0.63.0, an invite doesn't work on a server that uses GitHub sign-in. The server answers `400 sign_in_needed`. Run `seshi login --server <address>` and then `seshi capture install` instead.

An invite works once. It expires 7 days after it was made, unless the admin chose another time. Until you use it, treat the link like a password.

## Ways to sign in

Your server's admin decides which of these it accepts.

| Your team uses | Run | What happens |
| --- | --- | --- |
| Okta, Entra ID, Google, or another OpenID Connect identity provider | `seshi login` | You enter a code in any browser |
| GitHub | `seshi login` | You enter a code at `github.com/login/device`. Seshi asks for `read:org` access, to check your membership |
| A shared organization key | `seshi login --user alice@acme.com` | Seshi asks for the key and doesn't show it as you type |
| A token an admin made for you | `seshi login --token -` | Seshi reads the token from standard input |

Add `--server` the first time.

### Identity provider

The code flow works on a machine with no browser. To sign in through a browser on this machine instead, add `--browser`. Seshi also does this by itself when your identity provider has no code flow. GitHub sign-in always uses a code.

To keep what this machine uploads private to you and your server's admins, add `--visibility owner`. Add it every time you sign in, because a plain `seshi login` goes back to your server's default. You can [share a session](capture-rules.md#share-a-session) later.

### Organization key

Everyone uses the same key, so your username is a claim that nobody checks. Anyone with the key can upload under your name, and read the sessions you kept private. Seshi takes your username from the first of these it finds:

1. `--user`, which it saves for next time
2. `SESHI_USER`, or `user` in the CLI config
3. `git config user.email`
4. Your username on this machine

To give the key without a prompt, pass `--key -` and send it on standard input. Don't put a key or token in the command itself, where your shell history keeps it.

```sh
seshi login --server https://seshi.acme.com --key - < ~/seshi-org-key
```

### Token from a network proxy

`seshi login --server <url> --proxy-auth` is for networks whose proxy adds the token to each request, as a [Claude Code cloud environment](claude-code-cloud.md#2-add-your-token-as-a-network-secret) can. Seshi stores no secret on the machine.

## How long a sign-in lasts

If you signed in through an identity provider or GitHub, Seshi keeps two credentials:

- **A session token,** which lasts an hour. Commands you run use it to read what your team has shared. Seshi renews it for you, and GitHub membership is checked again each time.
- **A device token,** which lasts 90 days. The uploader uses it, and it reads only your own sessions. Sign in again to replace it.

When the session token can't be renewed, reading commands say so and carry on with your own sessions only. Asking for a teammate's sessions with `--owner` fails. Run `seshi login` to see your team's again. If your identity provider gives no way to renew, Seshi says so when you sign in, and this happens after an hour.

When the device token runs out, [uploads wait](uploads.md#when-every-upload-waits) until you sign in. Nothing is lost while your agent's own session files are still on disk.

Deleting a session needs a session token from the last 10 minutes. Seshi renews yours if it is older.

An organization key works until an admin replaces it. A token from an admin works until its expiry date, if it has one.

## Where credentials are kept

| File | What it holds |
| --- | --- |
| `credentials.json` | Your tokens or key, in plain text. Only your user account can read it |
| `logins.json` | The server, your username and role, and when each token expires. It can also hold your identity provider's client secret |

Both are beside the CLI config, in `~/.config/seshi` (`%APPDATA%\seshi` on Windows). Keep both private, and leave them out of shared backups.

To use your system's keychain instead, set `keychain = true` in the CLI config or `SESHI_KEYCHAIN=true`, then sign in again. That is Keychain on macOS, Credential Manager on Windows, and Secret Service on Linux. If the keychain can't store a secret, Seshi falls back to the file.

On a CI runner or a machine nobody sits at, set `SESHI_KEYCHAIN=false`. Seshi then never touches the keychain, so nothing can wait on its prompt. [Where your credentials are kept](config-cli.md#where-your-credentials-are-kept) covers moving between the two.

Seshi doesn't sign in to a team server with a token from an environment variable. `SESHI_TOKEN` works only for a server on this machine, such as the [local sandbox](local-sandbox.md), and for `seshi mcp`.

## Sign out

```sh
seshi logout          # The server in your CLI config
seshi logout --all    # Every server
```

This deletes the credentials from your machine. It does not cancel tokens on the server. If Seshi prints the ID of a device token that is still valid, an admin can cancel it:

```sh
seshi tokens revoke <id>
```

> [!WARNING]
> If you signed in with a token, or joined with an invite on a server that has no identity provider, `seshi logout` doesn't print an ID, and the token may never expire. If the machine was lost or shared, ask an admin to find the token with `seshi tokens ls --owner <you>` and revoke it.

## Invite a teammate

You need an admin role. Give the username their sessions should be stored under:

```sh
seshi invite alice@acme.com
```

Seshi prints a command for macOS and Linux and one for Windows, each with a single-use link. Send your teammate the one they need, over a channel you would trust with a password.

| Option | What it does |
| --- | --- |
| `--email <address>` | Lets only that address use the invite. Needs an identity provider or GitHub sign-in |
| `--expires <7d>` | How long the invite works. The default is 7 days and the most is 30 |
| `--visibility <org\|owner>` | Who can read what they upload, by default. `owner` means them and admins. It lasts until they sign in again without it |
| `--json` | Prints the link, its ID, and both commands as JSON |

What the invite allows depends on how your server signs people in:

- **With an identity provider or GitHub,** your teammate signs in there as usual. If you name nobody, anyone who can sign in can use the invite. If you name someone and another person tries it, Seshi refuses them and the invite still works.
- **Without one,** you have to give a username. The invite gives its holder a token for that username that doesn't expire. It can also read and search every session shared with your team.

See who has joined, or take an invite back:

```sh
seshi tokens ls --kind invite --all
seshi tokens revoke <id>
```

When somebody leaves, first remove them from your identity provider or GitHub organization. Then revoke their tokens, as in [Remove someone](server-access.md#remove-someone). Their sessions stay. If your team shares an organization key, [replace that too](server-access.md#create-the-first-credentials), because they still have it.
