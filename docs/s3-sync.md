# Import from a bucket

If another tool already writes transcripts to a bucket, Seshi can import them. A Seshi server checks the bucket every five minutes and stores what is new. It reads Amazon S3 and services that work like it, Cloudflare R2, Azure Blob Storage, Google Cloud Storage, or a local folder.

## What it imports

- **One session for each object.** The object can be in any [format Seshi reads](formats.md), plain or compressed with gzip.
- **New lines in a growing log.** When a `.jsonl` log gets longer, Seshi reads only the new complete lines.
- **Changed files.** If an object is rewritten, Seshi replaces the stored session.

It doesn't follow deletions. If you delete an object from the bucket, its session stays in Seshi. If you delete the session in Seshi, it isn't imported again.

Your redaction rules, session filter, and [model review](model-review.md) apply as they do to uploads. Your organization's exclude list and tool-call redaction list don't, because they match repositories and these sessions don't name one. To keep something out, use `include` or `path`, or a bucket prefix without it.

## What you need

- A Seshi [server](server.md) with a worker. Serverless mode has no sources.
- Permission to list and read the bucket. On S3, that is `s3:ListBucket` and `s3:GetObject`. On Google Cloud, the **Storage Object Viewer** role is enough. Seshi never writes to the bucket.
- A bucket or prefix that isn't the one Seshi stores its own data in. Seshi refuses a config where they overlap.

## Set it up

1. Add the source to `seshi.toml`. The `id` is a name you choose:

   ```toml
   [[sources]]
   id = "evals"
   type = "s3"
   url = "s3://eval-runs/harness"
   credentials = { access_key_id = { env = "EVALS_KEY_ID" }, secret_access_key = { env = "EVALS_SECRET" } }
   include = ["**/*.jsonl", "**/*.json"]
   ```

2. Check the config, and try one import from the machine that runs the server:

   ```sh
   seshi config check --config seshi.toml
   seshi sync run evals --config seshi.toml
   ```

   ```text
   source evals: ok, 1 envelope(s) submitted (1 failed, 1 stored), checkpoint saved
   ```

3. [Reload the server](config.md#reloading). From then on, its worker polls the bucket.

By default, everyone in your organization can read the imported sessions. To keep them from other members, add `visibility = "owner"` to the source before the first import. Admins and service tokens with read access can still read them.

## Check that it works

```sh
seshi sync status evals --config seshi.toml
```

```text
evals                s3       polled every 300s; checkpoint 2026-12-21T21:43:43.767Z; 0 dropped, 1 failed; stored 1, failed 1
```

If anything failed, ask why:

```sh
seshi sync failed evals --config seshi.toml
```

```text
2026-12-21T21:43:43.757Z  notes  unknown_format: no format matches the object's start (set the source's format, or the object's x-amz-meta-seshi-format)
```

An admin who is signed in to the server can run both commands from any machine, without `--config`.

## Name sessions and people

Imported sessions belong to the source's service account, `svc:evals`, whoever ran them. To record the person, the project, or a session ID, take them from the object's key or from its metadata.

**From the key.** With this template, `alice@acme.com/run-1.jsonl` becomes session `run-1`, run by `alice@acme.com`:

```toml
path = "{email}/{session}.jsonl"
```

You can use `{session}`, `{format}`, `{project}`, `{branch}`, `{email}`, `{name}`, `{username}`, `{git_email}`, and `{git_name}`, each once. `*` matches anything up to the next `/`, and `**` crosses folders. Seshi skips a key that doesn't match the template.

**From object metadata.** Set `seshi-session`, `seshi-format`, `seshi-project`, `seshi-branch`, `seshi-email`, `seshi-name`, `seshi-username`, `seshi-git-email`, or `seshi-git-name`. On S3 the header is `x-amz-meta-seshi-session`, and on Google Cloud `x-goog-meta-seshi-session`. Metadata wins over the key. For [labels](http-api-upload.md#labels), set `seshi-labels` to a JSON object such as `{"team":"platform"}`. Azure doesn't allow hyphens in metadata names, so use the key there.

Without either, the session ID is the object's key under the prefix. Two objects that give the same session ID conflict, and Seshi imports only one.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `url` | Required | `s3://bucket/prefix`, `r2://`, `az://container/prefix`, `gs://`, or `file:///path` |
| `prefix` | None | A folder under the one in `url` |
| `credentials` | From the environment | Keys for this bucket. See [Sign in to the bucket](#sign-in-to-the-bucket) |
| `role` | None | S3 only. An IAM role to assume, as `{ arn = "…", external_id = … }` |
| `region`, `endpoint` | From the provider | Where the bucket is |
| `account_id` | None | Your Cloudflare account. R2 needs this or `endpoint` |
| `account_name` | `AZURE_STORAGE_ACCOUNT` | Your Azure storage account |
| `include` | Every key | Patterns for the keys to read, under the prefix |
| `path` | None | A template that takes the session's details from the key |
| `format` | `"auto"` | A [format name](formats.md), if Seshi can't detect it |
| `ordered_keys` | `false` | Set to `true` if new keys always sort last. Seshi then lists only from the newest key, so it doesn't notice changes to older objects |
| `interval` | `"5m"` | How often to check the bucket |

Every source also takes `enabled`, `visibility`, `filter`, and `labels`. See [Sources](config-sources.md).

### Sign in to the bucket

| Provider | `credentials` | If you leave it out |
| --- | --- | --- |
| Amazon S3 | `access_key_id`, `secret_access_key`, `session_token` | `S3_*` or `AWS_*` variables, then the ECS, EKS, or EC2 role. Seshi doesn't read `AWS_PROFILE` |
| Cloudflare R2 | `access_key_id`, `secret_access_key` | `R2_*`, then `S3_*` or `AWS_*` variables |
| Azure | `account_key` or `sas_token` | `AZURE_STORAGE_*` variables, then workload identity |
| Google Cloud | `service_account_key` | Application Default Credentials |

With `role`, the keys Seshi finds first must be allowed to call `sts:AssumeRole` on it. Seshi renews the temporary credentials itself. Without `credentials`, a source can end up with the same access as Seshi's own bucket, so give it its own read-only keys. The options for each provider are under [Amazon S3](config-store.md#amazon-s3-s3), [Azure](config-store.md#azure-blob-storage-az), and [Google Cloud](config-store.md#google-cloud-storage-gs).

## Troubleshooting

Seshi skips an object it can't store, and tries it again when the object's content changes. If you change only its metadata, Seshi may not notice, so [import it again](#import-objects-again). `seshi sync failed` shows one of these codes, never the object's content:

| Code | What to do |
| --- | --- |
| `unknown_format` | Set `format`, or the object's `seshi-format` metadata |
| `too_large` | The object, or what was added to it, is over [`limits.max_upload_bytes`](config-server.md#size-and-load-limits-limits). Raise the limit or split the file |
| `duplicate_session` | Two objects gave the same session ID. Change `path` or the metadata |
| `bad_labels` | The `seshi-labels` metadata isn't a JSON object of valid labels |
| `access_denied` | The bucket refused this object. Check the key's permissions |
| `unreadable` | The provider refused it for another reason, such as an archived storage class |
| `not_utf8`, `bad_gzip`, `unsupported_encoding` | The file is damaged, or compressed with something other than gzip |

If the whole check fails, for example because the bucket can't be listed, Seshi tries again later and loses nothing. Each run handles up to 200 changed objects and then starts the next one at once, so a large bucket takes several runs.

### Import objects again

After you fix `format`, `path`, or permissions, have Seshi read the objects again:

```sh
seshi reprocess --source evals --since 2026-11-01 --run --config seshi.toml
```

This covers objects modified since that date. Without `--since`, it covers every object. Sessions that come out the same aren't written again, and sessions you deleted in Seshi stay deleted.

If you changed `path` or how sessions are named, the objects get new session IDs. Then sessions you deleted come back, and the others are stored twice.
