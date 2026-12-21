# S3 bucket sync

Evaluation harnesses, ATIF exporters, and hook uploaders in cloud sandboxes frequently write transcripts to object storage. Seshi's built-in `s3` source polls a bucket or local directory automatically whenever a worker is running.

## Configuration

Add an `s3` source to `seshi.toml` (or place one file per bucket in `seshi.d/`):

```toml
[[sources]]
id = "evals"
type = "s3"
url = "s3://eval-runs/harness"            # also supports r2://, az://container/prefix, gs://bucket/prefix, or file:///path
credentials = { access_key_id = { env = "EVALS_KEY_ID" }, secret_access_key = { env = "EVALS_SECRET" } }
# role = { arn = "arn:aws:iam::123456789012:role/seshi-read", external_id = { env = "EVALS_EXTERNAL_ID" } }
include = ["**/*.jsonl", "**/*.json"]
path = "{email}/{session}.jsonl"          # optional: extract session metadata from object keys
interval = "5m"
```

Apply new or updated sources without restarting by sending `SIGHUP` to the server or calling `POST /v1/admin/reload` ([config.md](config.md#reloading)). Active sources continue polling and all checkpoints are preserved.

Use `seshi sync status evals` to inspect checkpoint state, counts, and health, or `seshi sync run evals` to trigger a single poll manually or from cron ([cli.md](cli.md)). For all available fields, see [config.md](config-sources.md).

## How syncing works

Each poll lists the configured prefix and compares every object's ETag and byte size against the manifest stored in the source checkpoint. Unchanged objects are never re-read.

- **New objects:** Read in full.
  - **Format resolution:** Uses the source's `format`, falling back to the object's `x-amz-meta-seshi-format` metadata, then `{format}` from `path`, and finally auto-detection on the start of the file (`format = "auto"`, the default).
  - **Session ID resolution:** Uses `x-amz-meta-seshi-session`, falling back to `{session}` from `path`, and finally the object key relative to the prefix.
- **Appended JSONL logs:** For append-only logs that grew (such as Claude Code, Codex, and other JSONL formats), the poller reads only the new tail using an HTTP `Range` request and uploads it as a chunk. Before appending, it verifies that up to 4 KiB immediately preceding the offset remain unchanged. Only complete lines are sent; a trailing partial line waits for the next poll.
- **Rewritten, shrunk, whole-document, or gzip objects:** Rewritten or shrunk files, single-document formats (such as ATIF or OpenCode), and gzip-compressed objects are read in full and uploaded with `replace`. Because the poller is the session's original writer, the pipeline extends the session if the object begins with the stored content and replaces it otherwise.
- **Deletions:** Deleting an object from the bucket never modifies or deletes the corresponding Seshi session; the key is removed from the manifest on the next full listing. To remove a session, delete it in Seshi. The poller will not re-ingest a deleted session even if its source object changes.
- **Large buckets:** Each run processes at most 200 changed objects, then yields immediately to the next run, which resumes listing after the last processed key. By default, every run lists the entire prefix. When keys sort chronologically, set `ordered_keys = true` to list only after the key immediately preceding the newest one (keeping the newest object watched as it grows).

## Ownership, metadata, and labels

- **Ownership and claims:** Every synced session belongs to the source's service account (`svc:<id>`) with `owner_basis: service` and uses the source's `visibility`. User attributes extracted from `path` or object metadata (`{email}`, `{username}`, `{name}`, `{git_email}`, `{git_name}`, or `x-amz-meta-seshi-email`, `x-amz-meta-seshi-git-email`, etc., using `-` in place of `_`) are recorded as metadata claims, never as session owners. `{project}` and `{branch}` (or `x-amz-meta-seshi-project` and `x-amz-meta-seshi-branch`) populate the session's project and branch fields.
- **Labels:** Set per-session [labels](http-api-upload.md#labels) on individual objects using `x-amz-meta-seshi-labels` with a JSON object of string values (for example, `{"team":"platform"}`). Object labels follow standard upload label limits; if a key collides with the source's configured `labels`, the source's label takes precedence.
- **Provenance and idempotency:** Session metadata records the source location (`s3://bucket/key`) and the ETag read. Each upload's idempotency key combines the location and ETag (plus byte offset for chunks), so crashes mid-run do not create duplicate writes. Full-object uploads also include the manifest epoch, which `seshi reprocess` increments so intentionally re-read objects are re-normalized instead of returning cached responses.

## Credentials and cloud providers

> [!IMPORTANT]
> A source cannot point at Seshi's own storage bucket and prefix, or at its own local storage directory.

| Provider | URL scheme | Permissions and credential fallback |
|---|---|---|
| **Amazon S3** | `s3://bucket/prefix` | Requires `s3:ListBucket` on the prefix and `s3:GetObject`. With `role` (S3 only), the configured keys, `AWS_*` environment, or host role must have `sts:AssumeRole` on the target role; temporary credentials renew automatically before expiration. Without `credentials`, falls back to `AWS_*` / `S3_*` environment variables, then ECS task role, EKS Pod Identity, or EC2 instance profile ([config.md](config-store.md#amazon-s3-s3)). |
| **Cloudflare R2** | `r2://bucket/prefix` | Uses explicit `credentials` or falls back to `R2_*` / `S3_*` environment variables. |
| **Azure Blob Storage** | `az://container/prefix` | Accepts `account_name`, `endpoint`, and `credentials.account_key` or `sas_token` (read and list permissions). Falls back to `AZURE_STORAGE_*` environment variables or workload identity ([config.md](config-store.md#azure-blob-storage-az)). |
| **Google Cloud Storage** | `gs://bucket/prefix` | Accepts `credentials.service_account_key` or falls back to Application Default Credentials (`GOOGLE_APPLICATION_CREDENTIALS`, `gcloud` login, or GKE Workload Identity) ([config.md](config-store.md#google-cloud-storage-gs)). The **Storage Object Viewer** role is sufficient. |
| **Local filesystem** | `file:///path` | Reads directly from a local directory on the same machine. |

## Failures and error handling

Objects that cannot be stored are recorded under `sources/<id>/failed/` with their location and error code (never their content) and skipped until the object changes or `seshi reprocess` clears them (for example, after fixing `format` or `path`). Inspect recorded failures with `seshi sync failed evals`.

| Failure code | Meaning |
|---|---|
| `unknown_format` | Auto-detection could not identify a supported transcript format. |
| `too_large` | Object exceeds `limits.max_upload_bytes` (checked before reading, and after unzipping up to the limit for gzip objects). |
| `not_utf8` | Object content is not valid UTF-8. |
| `bad_gzip` | Gzip decompression failed. |
| `unsupported_encoding` | Object has a `Content-Encoding` other than `gzip`. |
| `access_denied` | Bucket returned `403` for that specific object. |
| `unreadable` | Another permanent `4xx` error for that object (such as an archived storage class). |
| `duplicate_session` | Two object keys mapped to the same session ID. |
| `bad_labels` | `x-amz-meta-seshi-labels` is not a valid JSON object of labels within configured limits. |
| *Pipeline codes* | Standard ingestion pipeline rejection codes. |

Transient errors (list failures, throttling, `5xx` responses, and network errors) fail the entire run without advancing the checkpoint, and the worker retries with backoff. Sessions dropped by the session filter are only counted; they are re-sent in full if the source object grows.

## Reprocessing

To re-read and re-normalize objects modified since a given timestamp, run:

```sh
seshi reprocess --source evals --since 2026-11-01 --run
```

- Objects whose normalized records do not change return `unchanged`; objects that the normalizer now parses differently replace the stored session.
- Omitting `--since` deletes the manifest and re-reads every object in the prefix.
- When `ordered_keys = true`, rewinding with `--since` still lists from the start of the prefix because object keys do not encode modification timestamps.
