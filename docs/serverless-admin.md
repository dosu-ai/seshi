# Manage a serverless bucket

This page is for the person who looks after a shared bucket in [serverless mode](serverless.md). It covers the settings every laptop follows, model review keys, updates, and deleting sessions.

You need a key that can write the whole bucket, such as one with the [admin policy](serverless-aws.md#admin). By default, the `seshi admin` commands work on the bucket your CLI uses. For another bucket, pass `--config <file>` with a server config whose `[store]` names it.

## Change shared settings

The bucket holds one config that every laptop follows. Use it for redaction rules, model review, exclude lists, and search.

1. Download it. This writes `./seshi-config/`, unless you name another folder.

   ```sh
   seshi admin config pull
   ```

2. Edit `seshi-config/seshi.toml`. Put files that it uses, such as [rule packs](redaction-rules.md), in the same folder, and refer to them by relative path.

3. Check it, then upload it.

   ```sh
   seshi admin config push --dry-run
   seshi admin config push
   ```

   ```text
   Pushed seshi.toml (update) to s3://acme-sessions/seshi/config/.
   Laptops pick it up within 5 minutes; seshi doctor shows the copy each one uses.
   ```

`push` runs the same checks as a server does at startup, including each rule pack's own tests. If someone else changed a file after your last pull, `push` stops with exit code `6`. Pull again, make your change again, and push.

`push` never deletes files from the bucket, even if you deleted them from your folder.

### What you can put in it

The file takes the same [settings](config.md#find-a-setting) as a server's config. These need a server, so laptops ignore them, and `push` and `seshi doctor` list the ones they find:

- `[[sources]]`, `[auth]`, `[server]`, `[worker]`, `[secrets]`, and `[store]`
- `search.path`, `search.backend`, `[search.lance]`, `search.sql.members`, and `search.sql.storage`

If a setting is in several places, the last of these wins: Seshi's default, the shared config, the file that `serverless.config` names on the laptop, `SESHI_*` variables, and `--set`.

### Keep secrets out of it

Everyone whose key can read `config/` can read the whole file. Both `push` and each laptop refuse a file that breaks these rules:

- **Name secrets, don't write them.** Use `{ env = "NAME" }`, so that each laptop supplies its own value. This applies to every section, even the ones laptops ignore.
- **Don't read secrets from files.** `{ file = "…" }` would name a path on someone else's laptop.
- **Send keys only to their provider.** A review policy with a key can use only its provider's default address, such as `https://api.anthropic.com` or `https://api.openai.com/v1`. Otherwise, someone who can edit this file could send everyone's keys to a server of their own.

To send reviews through your own gateway, set `review.policies` in the file that `serverless.config` names on each laptop. It replaces the shared list. A policy without a key can use any address.

### When laptops see a change

Each laptop looks for changes at most every 5 minutes, and keeps a copy.

| If | The laptop |
| --- | --- |
| The new config has an error | Keeps the last good copy, and `seshi doctor` shows the error. Without a good copy, uploads wait with `bad shared settings` |
| The new config has a setting that its Seshi is too old to know | Treats that as an error, so it keeps uploading under the old rules. Before you push a new setting, [require a version](#require-a-newer-version-of-seshi) that has it |
| It can't reach the bucket | Uses its copy. Without one, uploads wait |
| Its key can't read `config/` | Uploads wait with `bucket refused` |

## Set up model review keys

[Model review](model-review.md) runs on each laptop, so each laptop needs a key for the provider. A policy in the shared config names an environment variable. If that variable isn't set, Seshi uses a key saved on the laptop:

```sh
seshi review key set anthropic
```

It asks for the key. In a script, pipe it in with `--key -`. Seshi sends a saved key only to the provider's own address.

`review.required` in the shared config decides what happens on a laptop with no key:

| `review.required` | What happens |
| --- | --- |
| `false`, the default | Sessions are uploaded without review. Redaction rules still apply, and the session is recorded as `skipped` |
| `true` | Uploads wait with `needs review key` |

> [!IMPORTANT]
> If your organization relies on review to keep something out of the bucket, set `required = true`. With the default, one laptop without a key uploads unreviewed sessions, and only `seshi doctor` on that laptop warns about it.

## Require a newer version of Seshi

If a release fixes something that matters for everyone, such as redaction, you can stop older versions from writing to the bucket:

```sh
seshi admin layout --min-version 0.63.0
seshi admin layout --clear-min-version
```

Older versions can still read, with a warning. Their uploads wait with `needs update` until the person [updates Seshi](install.md).

The setting is stored in `seshi.json`, the bucket's marker, with the mode the bucket is in. Without that file, every command stops with exit code `3` and `no seshi bucket at <url>`. An admin can write it again with `seshi init --serverless --admin`.

## Fix sessions that are already stored

New rules apply only to new uploads. To apply them to what is already in the bucket, make a server config whose `[store]` points at the bucket and that has your new rules, then run:

```sh
seshi redact backfill --config seshi.toml --all --dry-run
seshi redact backfill --config seshi.toml --all
```

> [!WARNING]
> Redaction can't be undone. Push the new rules to the laptops first, and look through the dry run. See [Backfill stored sessions](redaction.md#apply-new-rules-to-stored-sessions).

To look for damaged sessions, run [`seshi store check`](server-jobs.md#check-the-bucket-for-damage).

## Delete a session

You can delete your own sessions. To delete someone else's, name the owner:

```sh
seshi sessions rm claude-code <session-id> --owner alice
```

This removes the session's text from the bucket and leaves a small record, so that the laptop can't upload it again. The record keeps details such as the repository, labels, and the owner's name.

### Delete sessions from a versioned bucket

If the bucket keeps old versions, `rm` hides the session but its text stays in those versions until a lifecycle rule removes them. The OpenTofu [`bucket`](../deploy/tofu/aws/bucket) module turns versioning on, and removes old versions after 30 days by default.

To erase a session at once, for example after someone pasted a secret:

1. Stop uploads of that session on the owner's laptop, with `seshi capture off --session <id>` or `seshi capture pause`.

2. Erase it, using an admin's key:

   ```sh
   seshi sessions rm claude-code <session-id> --owner alice --purge
   ```

3. If the session might still have been uploading, run the same command again once uploads have stopped.

`--purge` deletes every version of every file in the session's folder. It leaves one record with the owner, the format, and the time, but no session ID, repository, labels, or name. It also works on a session that you deleted earlier with plain `rm`, and on a bucket without versioning.

> [!CAUTION]
> `--purge` can't be undone. It doesn't change the owner's change feed. Earlier entries there keep the session's ID, who wrote it, and hashes of its content, but no text.

It works only in serverless mode, and only for `s3://` buckets. For the others:

| Store | What to do |
| --- | --- |
| Google Cloud Storage, Azure | Delete the session with `rm`, then remove old versions and soft-deleted files with the provider's own tools |
| Cloudflare R2, or a folder | Use `rm`. The small record keeps details such as the repository and labels |

| Exit code | What it means |
| --- | --- |
| `0` | Erased |
| `1` | Seshi couldn't confirm a deletion. Run it again |
| `3` | You are not in serverless mode, or the store doesn't support it |
| `5` | The key can't list or delete versions. On AWS, it needs `s3:ListBucketVersions` and `s3:DeleteObjectVersion` |
| `6` | New versions kept arriving. Stop uploads and run it again |
| `7` | The bucket failed. Run it again |

If it stops partway, it says what is left. Nobody can read the session by then, but its old versions stay until you run it again.

<details>
<summary>What the record of a purged session contains</summary>

| Field | Value |
| --- | --- |
| `schema` | `seshi/metadata/1` |
| `owner` | The owner, which is also the folder's name |
| `archive_id` | The session's folder name, a SHA-256 hash |
| `session_id` | `redacted-<archive_id>` instead of the real one |
| `format` | The agent's format, such as `claude-code` |
| `status` | `redacted` |
| `traces` | Empty |
| `writer` | `{"kind": "admin", "principal": "redacted", "source_id": "purge"}` |
| `owner_basis` | What it was before |
| `visibility` | `owner` |
| `created_at`, `updated_at` | When it was purged |

`seshi sessions ls` shows the session as `owner/archive_id`.

</details>
