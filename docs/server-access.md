# Sign-in and access

This page covers who can call your server, how they prove who they are, and which sessions they can read.

Every caller acts as an **owner**, such as `alice` or `alice@acme.com`. The server stores each session under its owner's folder, and a session is visible either to the whole organization or only to its owner.

## Create the first credentials

Run this once, on a machine that has the server's config and can reach the bucket:

```sh
seshi admin init --config seshi.toml
```

It prints an admin token and the org key, once each, then the commands to run next. Save both. If you have no config yet, `seshi admin init --store <url>` [writes one first](server.md#run-a-server).

| Flag | What it does |
| --- | --- |
| `--owner <id>` | The owner of the admin token. `admin` by default |
| `--force` | Makes another admin token, if you lost the first. The first one keeps working until you [revoke it](#tokens) |
| `--rotate-org-key` | Revokes the org key and makes a new one |
| `--secrets-to <url>` | Writes the tokens to a file or a secret manager instead of printing them |

Use `--secrets-to` where a platform keeps command output in its logs. It takes one of these:

- `file:///path` writes a file that only you can read.
- `aws-sm://<name or ARN>?region=<region>` writes to AWS Secrets Manager. The secret has to exist already, and you need `secretsmanager:GetSecretValue` and `secretsmanager:PutSecretValue` on it.

Either way, you get one JSON object with `admin_token`, `admin_id`, `admin_owner`, `org_key`, and `org_key_id`. Seshi checks that it can write there before it makes any token.

## Choose how people sign in

| | How it works | Is the owner verified? |
| --- | --- | --- |
| **Identity provider, Google, or GitHub** | Each person runs `seshi login` and signs in. [Set it up](#set-up-sign-in) | Yes |
| **Invites** | You run `seshi invite alice` and send Alice the link. It works once. Invites don't work yet on a server with GitHub sign-in (0.63.0) | Yes. The token works only for the owner you named |
| **Org key** | Everyone shares one key and states a username | No |

The org key is the quickest way to start. It is also the weakest, because anyone who has it can upload as anyone else.

> [!WARNING]
> While the org key works, `owner` visibility protects nothing. Anyone with the key can state another person's username and read that person's private sessions. Once everyone has signed in or used an invite, set `auth.org_key.enabled = false` and restart the server. `seshi config check` warns you about this only if `default_visibility` or a source is set to `owner`.

People join with the commands in [Signing in](sign-in.md) and [Joining with an invite](sign-in.md#join-with-an-invite). To set up many laptops at once, see [Fleet deployment](fleet.md#signing-in).

## Set up sign-in

Every kind of sign-in needs a key that signs session tokens. Make one with `openssl rand -hex 32` and set it in `[auth.session_keys]`:

```toml
[auth.session_keys]
k1 = { env = "SIGNING_KEY" }
```

To replace the key later, add a second one, name it in `auth.session_key_id`, and remove the old one after an hour.

Then add either `[auth.oidc]` or `[auth.github]`. You can't use both.

### Okta, Entra, and other identity providers

Register an app for the CLI with your provider. `seshi login` uses the device flow, or a browser that returns to `http://127.0.0.1` on a free port if the provider has no device flow.

```toml
[auth.oidc]
issuer = "https://acme.okta.com"
client_id = "0oa1seshicli"
owner_claim = "email"          # Owners are email addresses. "sub" by default; "oid" also works on Entra
admin_group = "seshi-admins"   # Members of this group are admins
```

If your provider doesn't send groups, list the admins' email addresses in `auth.admins` instead.

### Google Workspace

In the Google Cloud console, open **APIs & Services > Credentials** and create an OAuth client ID of type **TVs and Limited Input devices**. Google allows the device flow only for that type. With a **Desktop app** client, everyone has to pass `seshi login --browser` each time.

```toml
[auth.oidc]
issuer = "https://accounts.google.com"
client_id = "1234-abc.apps.googleusercontent.com"
client_secret = "GOCSPX-…"
hosted_domains = ["acme.com"]   # Required. Without it, any Google account could sign in
owner_claim = "email"

[auth]
admins = ["ops@acme.com"]       # Google doesn't send groups
```

Google requires a client secret for this type of app but doesn't treat it as confidential. The server sends it to the CLI at sign-in, so never put another app's secret here.

### GitHub

In your GitHub organization, open **Settings > Developer settings > OAuth Apps** and create an app. Any homepage and callback URL will do, because Seshi uses neither. Turn on **Enable Device Flow** and generate a client secret.

```toml
[auth.github]
client_id = "Ov23li…"
client_secret = { env = "GITHUB_CLIENT_SECRET" }   # Stays on the server
orgs = ["acme"]                                    # Active members can sign in
admin_team = "acme/seshi-admins"                   # Members of this team are admins
```

The secret is optional but recommended. With it, the server refuses GitHub tokens that were issued to another app.

- `seshi login` asks GitHub only for the `read:org` scope.
- If your organization restricts third-party apps, create the app in that organization, or approve it there.
- Set `owner = "id"` to use GitHub's numeric user ID as the owner. The default is the username, which can change.
- For GitHub Enterprise Server, set `url` to its address.

The server asks GitHub again at every sign-in and every hourly renewal. If GitHub is limiting requests, the renewal fails and tries again later. Nobody loses access because of it.

## Remove someone

Take away their sign-in first, then revoke their tokens:

```sh
seshi tokens revoke --owner alice
```

This keeps their sessions. It covers only the tokens stored under that exact owner ID, so check for these too:

- **An old ID.** If `auth.owner_aliases` maps an old ID to theirs, run the command again for the old one.
- **Admin and service tokens they know.** Find them with `seshi tokens ls`, and revoke each one with `seshi tokens revoke <id>`.
- **A static token.** Remove their entry from `[auth.tokens]` and restart the server.

What else you have to do depends on how they signed in.

| They signed in with | What to know |
| --- | --- |
| Identity provider, Google, or GitHub | Removing them there stops new sign-ins and renewals. Their laptop could still upload for up to 90 days, so revoke their tokens too. If they know the org key and it is on, which it is by default, rotate it, or turn it off and restart the server |
| An invite | Revoking their tokens is enough, unless they also know the org key |
| The org key | You can't take it back from one person. Rotate it with `--rotate-org-key` and send everyone else the new one |

Revoking takes effect at once on the server that handles it, and within 30 seconds on the others. A session token that is already out keeps working until it expires, at most an hour later.

## Who can read what

Each session is visible to `org` (everyone who can sign in) or `owner` (its owner and admins). The first of these that is set decides for a new session:

1. The `visibility` sent with the upload
2. The default of the credential, as set by `seshi login --visibility owner`
3. The `visibility` of the source it came from
4. `default_visibility` on the server, which is `org`

The owner or an admin can change it later with `seshi share` and `seshi unshare`.

| Who | Can read |
| --- | --- |
| Anyone | Every session of their own |
| A member who signed in, used an invite, or has the org key or a static token | Every `org` session too |
| An admin | Every session |
| A service token for reading | Every session, private ones included |
| A laptop's uploader | Only its owner's sessions |

A session you can't read looks as if it doesn't exist (`404`). Asking for another owner's list, change feed, or search without permission returns `403`.

[SQL](sql.md) needs its own permission. Admins have it. A [service token](sql.md#who-can-run-sql) can have it too. Members can have it on a server that [uses LanceDB](sql-lancedb.md#let-members-run-sql).

## Tokens

An admin makes and revokes tokens with `seshi tokens`. A script that reads sessions needs a service token:

```sh
seshi tokens create service --service reports
seshi tokens ls
seshi tokens revoke <id>
```

A service token either reads or writes. By default it reads and searches every session. With `--scope sessions:write` it uploads for a [source](server-jobs.md#sources) in your config, so `--service` has to be that source's ID. It writes as `svc:<id>`, with the source's visibility, filter, and labels, and can read back only what it wrote.

| Credential | Who holds it | What it can do | Lasts |
| --- | --- | --- | --- |
| Org key | Everyone, with a stated username | Upload, read, and search. No deletes | Until you rotate it |
| Session token | The CLI, after sign-in | Read and search your own sessions and every `org` session, and delete your own. An admin's can do everything | 1 hour, renewed by itself |
| Device token | The uploader on one laptop | Upload, and read or share its owner's sessions | 90 days, or until you sign in again on that laptop |
| Device token from an invite, without an identity provider | The CLI and uploader | Upload, read, and search. No deletes | Until revoked |
| Admin token | An admin | Everything | Until revoked, unless you set `--expires` |
| Service token | A script or an exporter | Read or write, as above | Until revoked, unless you set `--expires` |
| Static token | Whoever you give it to | Upload and delete one owner's sessions, and read and search those and every `org` session | Until you remove it from the config and restart the server |
| Invite | A new member | Sign in once | 7 days, at most 30 |

Deleting with a session token needs one that is less than 10 minutes old. The CLI renews it for you.

**Static tokens** are for one person or for development. You set them in the config as `owner = token`, with at least 16 characters:

```toml
[auth.tokens]
alice = { env = "ALICE_TOKEN" }
```

The bucket holds only a hash of each token that Seshi makes. It never holds session tokens or static tokens.

## Find out who wrote a session

Each session and each entry in the change feed records who wrote it, with which credential, and through which source. It also records how Seshi knows the owner:

| `owner_basis` | Meaning |
| --- | --- |
| `verified` | The person signed in, or an admin named them |
| `claimed` | They stated a username with the org key, or wrote to the bucket in serverless mode |
| `service` | A service token or a source |

Someone with the org key can't add to, replace, delete, or change the visibility of a session whose owner was verified.

If someone's owner ID changes, map the old one to the new one in `[auth.owner_aliases]`, as in `alice-old = "alice@acme.com"`. Their earlier sessions then show up under the new ID.
