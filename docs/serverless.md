# Serverless mode

Your team can run Seshi without deploying a server. In serverless mode, each developer's CLI runs the full ingestion pipeline (normalization, redaction, filtering, and model review) locally and writes sessions directly to a shared object-storage bucket under `owners/<owner>/`. Reads and searches query the same bucket, which uses the identical [storage layout](../spec/layout.md) as server mode and remains the source of truth.

A single user with a personal bucket is a one-owner serverless deployment. Previously called local mode, it is now unified under serverless mode; existing CLI configurations with `[local]` continue to work ([Moving from local mode](#moving-from-local-mode)).

```
laptop: hook ─▶ spool ─▶ seshi daemon ─▶ normalize · redact · filter · review ─▶ owners/alice/…
laptop: hook ─▶ spool ─▶ seshi daemon ─▶ normalize · redact · filter · review ─▶ owners/bob/…
                                                                                      │
               the bucket (s3:// r2:// az:// gs:// …): seshi.json, config/, owners/ ◀─┘
```

## When to use it

Choose serverless mode when your team wants zero server infrastructure and trusts developer laptops. Choose a [server deployment](server.md) instead if you require any of the following:

- Datadog or S3 sources, or OTLP intake
- Corporate SSO sign-in through an identity provider (OIDC)
- Server-enforced redaction that laptops cannot bypass
- Strictly enforced owner-only sessions and cross-team sharing
- A single shared search index

You can migrate an existing bucket between server and serverless modes at any time ([Switching modes](#switching-modes)).

## The trust model

- **Laptops execute redaction and model review:** No server validates uploads during ingestion. Fix configuration issues retroactively with `seshi store check` (to identify broken sessions) and `seshi redact backfill` (to apply updated rules to stored sessions). Both commands require a key that can read every owner's folder; backfill also requires write access and uses `--config` pointing to a server config whose `[store]` targets the bucket.
- **Bucket permissions are the only roles:** Seshi has no built-in admin role in serverless mode. The CLI operates as its configured owner, reading, writing, and deleting its own sessions. For privileged operations (modifying another owner's sessions, updating the layout marker, or pushing shared settings), the CLI sends the request and lets the storage provider enforce access. A denied request exits with code `5` and identifies the required key type (for example: `this key can't change owners/bob/...: that takes a key that can write every owner's folder`).
- **Owner identities are claimed:** The owner ID comes from the CLI configuration and is not cryptographically verified by Seshi. Sessions record `owner_basis: "claimed"`. Issue per-person IAM keys (see below) to restrict each laptop to its own folder.
- **Owner-only visibility is client-enforced:** Read commands (`sessions ls`, `show`, `export`, `search`, `explore`, `doctor`) apply the same visibility filter as a server (your own sessions plus all `org` sessions). Direct bucket reads (`sessions ls`, `sessions read`) accept `--include-private` at any index scope, limited only by what the bucket key can read. For indexed queries, see [Search](#search). `default_visibility` remains `"org"`, and a repository's `.seshi/config.toml` with `visibility = "owner"` still narrows it.

## Setting it up

### Single user

Initialize a personal bucket (or local directory), install agent hooks, backfill recent sessions, and start searching:

```sh
seshi init --serverless --url file:///Users/alice/seshi    # Or s3://bucket/prefix, r2://, az://container/prefix, gs://bucket/prefix
seshi capture install
seshi upload --since 30d
seshi search flaky checkout test
```

Add the provider-specific flag required by your URL scheme:
- `s3://`: `--region` (and `--endpoint` for S3-compatible providers)
- `r2://`: `--account-id`
- `az://`: `--account-name` (Azure storage account name)

In an interactive terminal, `init` prompts for credentials: an access key for S3/R2, an account key or SAS token for `az://`, or the path to a service account JSON key file for `gs://`. Leave the prompt empty to fall back to `AWS_*` or `AZURE_STORAGE_*` environment variables, or Application Default Credentials for `gs://`. Pass `--key-from-env` to save credentials from the environment non-interactively (for `gs://`, reads the key file specified by `GOOGLE_APPLICATION_CREDENTIALS`).

### Team setup

First, an admin initializes the bucket once using a full-access key and publishes shared settings:

```sh
seshi init --serverless --url s3://acme-seshi/seshi --region us-east-1 --admin
seshi admin config pull              # Downloads config/ into ./seshi-config/
$EDITOR seshi-config/seshi.toml      # Configure redaction packs, review policies, search
seshi admin config push
```

`--admin` creates a starter `config/seshi.toml` if the bucket has none and prints the onboarding command (with bucket URL and flags pre-filled) to share with team members. `init` also writes the layout marker (`seshi.json`, schema `seshi/layout/2`, `mode = "serverless"`), which member keys lack permission to create.

> [!TIP]
> To avoid storing the admin key on a personal laptop, run `seshi admin` commands with `--config <file>` pointing to a server config whose `[store]` contains the admin key.

Next, issue each team member a scoped key ([Example AWS IAM policies](#example-aws-iam-policies)) and have them initialize their laptop:

```sh
seshi init --serverless --url s3://acme-seshi/seshi --region us-east-1 --owner alice
seshi capture install
seshi doctor
```

On each laptop, `seshi init --serverless` performs four steps:

1. Runs the [storage test](#the-storage-test) in the owner's folder and rejects stores that fail.
2. Verifies the bucket's layout marker (or creates it if absent, which requires an admin key).
3. Stores the bucket key as `bucket <url>` in `credentials.json` (plaintext, mode `0600`) by default, or in the OS keychain with file fallback if enabled ([Credential storage](config.md#credential-storage)).
4. Writes `[serverless]` and `[search]` to the CLI config and removes `server` and `[local]`. It inherits `[search] enabled` from the shared config's `search.enabled` and sets `scope = "mine"` if the key cannot list other owners' folders.

`init` does not run `seshi doctor` automatically, but prompts you to run it. Run `seshi whoami` to inspect the active mode, owner, and bucket URL.

## Owner names

Seshi resolves the owner ID from `--owner` (`serverless.owner`), then `user` in the CLI config, then the OS username, and lowercases the result. If the name cannot be used directly as a folder (does not begin with an alphanumeric character, contains characters outside letters, digits, and `. _ @ + -`, or exceeds 128 characters), Seshi converts it to a hashed ID: `h-` followed by 20 hex digits.

The resolved owner determines the folder `owners/<owner>/` referenced by per-person bucket policies. Run `seshi whoami` on a member's laptop before writing their IAM policy and use the exact owner name it prints.

## The storage test

Seshi depends on conditional writes to prevent data loss and race conditions. `seshi init --serverless` and `seshi doctor` run the storage test on demand, and the daemon repeats it daily.

The test writes a temporary object `owners/<owner>/.probe-<random>` (requiring no permissions outside the owner's folder) and deletes it upon completion:

1. Upload with `If-None-Match: *` to the new key: must succeed.
2. Repeat the same upload: must fail (`412`).
3. Upload with `If-Match` using a fabricated ETag: must fail.
4. Upload with `If-Match` using the real ETag: must succeed.
5. Delete with `If-Match` using a fabricated ETag: the object must remain.
6. Delete with the real ETag: the object must be deleted.

If steps 1–4 fail, `init` rejects the store and `doctor` fails, reporting the missing capability (for example, `this store ignores If-None-Match on upload`). If step 5 fails, Seshi disables the daemon's orphaned-trace sweep for the owner's folder and displays a warning in `doctor`. Test results are cached per bucket in the local state directory.

## Credentials

Each laptop uses bucket credentials resolved in the following priority order:

1. `[store].credentials` inside the local server config referenced by `serverless.config`, if present.
2. The key saved by `seshi init --serverless` (credential name `bucket <url>`).
3. Environment variables:
   - **S3 / R2:** `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` (or `S3_*`, and `R2_*` for `r2://`), matching server mode.
   - **Azure (`az://`):** `AZURE_STORAGE_KEY`, `AZURE_STORAGE_SAS_TOKEN`, `AZURE_STORAGE_CONNECTION_STRING`, then workload identity ([Azure Blob Storage](config-store.md#azure-blob-storage-az)).
   - **GCS (`gs://`):** Application Default Credentials (`gcloud auth application-default login`, [Google Cloud Storage](config-store.md#google-cloud-storage-gs)).
4. **AWS IAM roles (AWS `s3://` endpoints only):** ECS task role, EKS Pod Identity, or EC2 instance profile (IMDSv2) when no static keys are set ([Amazon S3](config-store.md#amazon-s3-s3)).

> [!NOTE]
> `init` saves a session token if one is set in your environment, but temporary credentials expire. For short-lived credentials, omit storing a key and supply credentials via environment variables.

### Provider support and per-person key scoping

| Store | Per-person keys | Notes |
| --- | --- | --- |
| AWS S3 (`s3://`) | Supported | IAM policies can restrict keys to `owners/<owner>/`. See [Example AWS IAM policies](#example-aws-iam-policies). |
| Cloudflare R2 (`r2://`) | Not supported | R2 API tokens are scoped to entire buckets, not prefixes. Only temporary credentials support prefix scoping, which requires a trusted minter. Use one shared read/write key for the team (owners claimed, not enforced), or one bucket per person (each laptop reads only its own bucket). Whether R2 honors `If-Match` on delete is untested; the storage test checks per bucket. |
| Azure Blob Storage (`az://`) | Untested | SAS tokens are scoped at most to a container, not a prefix. Azure role assignment conditions on blob paths may restrict access to `owners/<owner>/`, but this has not been tested with Seshi. Use a shared account key or container SAS (owners claimed, not enforced), or one container per person. Conditional writes and deletes pass the storage test. |
| Google Cloud Storage (`gs://`) | Untested | IAM Conditions matching `resource.name` starting with `projects/_/buckets/<bucket>/objects/<prefix>/owners/<owner>/` may restrict service accounts to their folder, though this is untested and bucket listing is granted per bucket. Use one shared service account (owners claimed, not enforced), or one bucket per person. Conditional writes and deletes use generation preconditions, which Google documents for both (`fake-gcs-server` honors them only on uploads). |
| MinIO, RustFS, and other S3-compatible stores (`s3://` with `--endpoint`) | Depends on store | Must pass the [storage test](#the-storage-test). |
| Backblaze B2, DigitalOcean Spaces, GCS S3 API (`s3://` with `--endpoint https://storage.googleapis.com`) | Unsupported | Lack conditional writes and cannot host a Seshi bucket (`init` rejects them). GCS's XML API supports `If-Match` and `If-None-Match` only on reads; use `gs://` for Google Cloud Storage. |
| Local directory (`file://`) | Not applicable | Single machine only. No credentials required. |

## Example AWS IAM policies

These policies were validated on a live AWS account in December 2026 using Seshi 0.55.0 and the [`deploy/tofu/aws/members`](../deploy/tofu/aws/members) module:

- **Member and admin verification:** An admin, an `org` member, and an `own` member each ran `seshi init --serverless`, `seshi doctor`, and `seshi upload` with their respective keys. S3 denied all cross-owner writes, overwrites, and deletes, and denied `own` reads outside the member's folder. Conditional writes and deletes (`If-None-Match` and `If-Match`) passed the storage test. This test covered IAM users matching owner names; it did not test [the tag variant](#owners-that-are-not-iam-user-names), IAM roles, or SSO. When a permission is missing, `init` and `doctor` report which request was denied and what key type is required.
- **Versioned purge verification:** A second live AWS test in December 2026 validated `seshi sessions rm --purge`. The admin key purged both a live session and a previously deleted session, leaving only the minimal redacted `metadata.json`. Both `org` and `own` keys exited with code `5`, and S3 denied direct requests to list or delete object versions.

> [!IMPORTANT]
> **Why `s3:ListBucket` lists `seshi.json`, `config/`, and owner folders:** S3 returns `404` for a missing object only when the key's `s3:ListBucket` grant covers that object's `s3:prefix` pattern; otherwise it returns `403`. When Seshi receives `403`, it lists that exact key: if empty, it treats the object as missing; if listing is also denied, it reports a permission refusal. If the listing fails another way, such as a timeout, the refusal stands (uploads still pause), and the message says the check failed and why. If `init` reports that a key cannot read its own folder, verify the `s3:ListBucket` statement first.

The examples below target bucket `acme-seshi` with prefix `seshi` (`s3://acme-seshi/seshi`); replace both with your own values. Because `${aws:username}` expands to the IAM user name, a single group policy works only when IAM user names match the lowercase owner names printed by `seshi whoami` (S3 keys are case-sensitive). For other naming schemes, IAM roles, or SSO, see [Owners that are not IAM user names](#owners-that-are-not-iam-user-names).

Every laptop requires:
- Read and list access to `seshi/seshi.json` (layout marker) and `seshi/config/*` (shared settings).
- Read, write, delete, and list access to its own `seshi/owners/<owner>/` prefix.
- Read and list access to other owners' folders only if members should read each other's sessions.

### Member: read all, write own folder

Recommended for most teams so members can search all `org`-visible sessions:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListSessionsAndSettings",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-seshi",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["seshi/owners/*", "seshi/config/*", "seshi/seshi.json"]
        }
      }
    },
    {
      "Sid": "ReadMarkerSettingsAndSessions",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": [
        "arn:aws:s3:::acme-seshi/seshi/seshi.json",
        "arn:aws:s3:::acme-seshi/seshi/config/*",
        "arn:aws:s3:::acme-seshi/seshi/owners/*"
      ]
    },
    {
      "Sid": "WriteOwnFolder",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-seshi/seshi/owners/${aws:username}/*"
    }
  ]
}
```

### Member: read and write own folder only

Restricts the key itself so other members' sessions are unreachable at the storage layer (not merely filtered by the CLI). Laptops using this policy require `[search] scope = "mine"` because other scopes list all owners' folders; `init` sets `"mine"` automatically when it cannot list `owners/`, and `doctor` identifies the key as `read-own`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListOwnFolderAndSettings",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-seshi",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["seshi/owners/${aws:username}/*", "seshi/config/*", "seshi/seshi.json"]
        }
      }
    },
    {
      "Sid": "ReadMarkerAndSettings",
      "Effect": "Allow",
      "Action": "s3:GetObject",
      "Resource": [
        "arn:aws:s3:::acme-seshi/seshi/seshi.json",
        "arn:aws:s3:::acme-seshi/seshi/config/*"
      ]
    },
    {
      "Sid": "ReadAndWriteOwnFolder",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-seshi/seshi/owners/${aws:username}/*"
    }
  ]
}
```

### Admin

Grants full access under the prefix for managing the layout marker (`seshi init --serverless --admin`, `seshi admin mode`, `seshi admin layout`), shared settings (`seshi admin config push`), all owner folders (`seshi sessions rm --owner`, `seshi sessions rm --owner <id> --purge`, `seshi redact backfill`), and integrity checks (`seshi store check`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ListThePrefix",
      "Effect": "Allow",
      "Action": ["s3:ListBucket", "s3:ListBucketVersions"],
      "Resource": "arn:aws:s3:::acme-seshi",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["seshi/*"]
        }
      }
    },
    {
      "Sid": "ReadAndWriteThePrefix",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"],
      "Resource": "arn:aws:s3:::acme-seshi/seshi/*"
    }
  ]
}
```

### Deleting sessions on a versioned bucket

The bucket module enables S3 versioning so members cannot permanently destroy historical data. Deletion works in two modes:

- **Standard delete (`seshi sessions rm <format> <id>`):** Writes a tombstone and deletes trace and span objects. On a versioned bucket, S3 inserts delete markers and retains earlier versions until a lifecycle rule (`noncurrent_version_days`) expires them. Member policies (`org` and `own`) do not grant `s3:ListBucketVersions` or `s3:DeleteObjectVersion`, so members cannot erase old versions.
- **Admin permanent erasure (`seshi sessions rm <format> <id> --owner <owner> --purge`):** Immediately erases a session (for example, after an accidental secret upload):
  - Validates the full version listing first.
  - Writes a minimal redacted `metadata.json` tombstone, also upgrading a prior `rm` tombstone or cleaning up folders that contain spans or review notes without live metadata.
  - Deletes every other object version and delete marker under the session folder (traces, spans, review notes, and any other objects), as well as `assembly/pending/<archive>`.
  - Verifies that a single latest minimal redacted tombstone remains. Keeping the minimal tombstone prevents laptops from re-uploading the session and keeps `seshi store check` clean.
  - On an unversioned `s3://` bucket, `--purge` deletes all other objects in the session folder and leaves the same minimal tombstone.

#### Fields preserved in a purge tombstone

The live `metadata.json` left by `--purge` contains only the fields required by `seshi/metadata/1`:

- `schema`: `"seshi/metadata/1"`
- `owner`: the owner ID (already visible in `owners/<owner>/`, allowing admins to identify whose session was purged)
- `archive_id`: the session's SHA-256 archive ID
- `session_id`: `redacted-<archive_id>` (non-identifying replacement for the original session ID; re-upload blocking checks `archive_id` and `status`)
- `format`: the format adapter name (for example, `claude-code`)
- `status`: `"redacted"`
- `traces`: `[]`
- `writer`: `{"kind": "admin", "principal": "redacted", "source_id": "purge"}` (no email, username, or credential ID)
- `owner_basis`: the prior owner basis (`verified`, `claimed`, or `service`)
- `visibility`: `"owner"`
- `created_at` and `updated_at`: the purge timestamp

`--purge` strips all optional fields (`claims`, `labels`, `project`, `branch`, `repo`, `provenance`, `parent_session_id`, `native_session_id`, `models`, `redaction`, and `applied`). It does not modify the change log: earlier entries under `owners/<owner>/changes/` retain the original `session_id`, writer, and content hashes, and contain no transcript text.

#### Store compatibility and error handling for `--purge`

- **Supported schemes:** `--purge` supports only `s3://` stores (AWS S3 and S3-compatible stores such as MinIO and RustFS via `--endpoint`). All other schemes exit with code `3` before performing any store I/O. S3-compatible endpoints that return `501 NotImplemented` for version listing also exit with code `3`.
- **Other providers:** Local `file://` stores have no versioning, so plain `seshi sessions rm` deletes traces without leaving old versions, but retains live `metadata.json` fields (`repo`, `labels`, `claims`) and is not equivalent to `--purge`. Google Cloud Storage (`gs://`) and Azure Blob Storage (`az://`) reject `--purge` because provider soft-delete or retention policies can preserve deleted versions; erase versions using the provider's console or CLI. Cloudflare R2 (`r2://`) rejects `--purge` by scheme before any store I/O, even with a custom endpoint.
- **Listing purged sessions:** After `--purge`, `seshi sessions ls` displays `owner/archive_id` because the original `session_id` was removed. Passing `owner/archive_id` to `seshi sessions read` resolves the tombstone and reports the session as redacted.
- **Permission and partial failures:** On AWS S3, running `--purge` with a key lacking `s3:ListBucketVersions` or `s3:DeleteObjectVersion` exits with code `5` and identifies the missing permission (on other S3-compatible stores, exit `5` reports that version listing or deletion was denied). If deletion fails midway, `--purge` reports what was erased and what remains (or that remaining versions are unknown if verification failed), confirms that readers already see the tombstone, and instructs you to re-run `--purge` with an admin key.

#### Concurrent uploads during `--purge`

> [!WARNING]
> Before purging, pause or disable capture on the owner's laptop if possible (`seshi capture pause` or `seshi capture off --session <id>`).

`--purge` writes the tombstone first so new uploads are refused, then sweeps and re-lists up to three times with a short delay. An in-flight upload that started before the tombstone landed can still complete after the final sweep, potentially writing a review note (`review/`) after `--purge` exits `0`, or finishing a trace write and cleaning it up with a standard delete (leaving a version behind a delete marker). If the final pass detects new versions, `--purge` exits with code `6` and instructs you to re-run it once uploads stop. Whenever uploads may have overlapped with a purge, re-run `--purge` after uploads stop even if the first run exited `0`.

### Owners that are not IAM user names

If IAM user names do not match `seshi whoami` (such as mixed-case names or email addresses), or if members authenticate through IAM roles or IAM Identity Center (`${aws:username}` is populated only for IAM users), tag each principal with `seshi-owner` set to the value printed by `seshi whoami` and replace `${aws:username}` with `${aws:PrincipalTag/seshi-owner}` in the policies above.

For example, the write statement for an `org` member becomes:

```json
{
  "Sid": "WriteOwnFolder",
  "Effect": "Allow",
  "Action": ["s3:PutObject", "s3:DeleteObject"],
  "Resource": "arn:aws:s3:::acme-seshi/seshi/owners/${aws:PrincipalTag/seshi-owner}/*"
}
```

> [!CAUTION]
> Anyone who can edit their own IAM tags can write to another member's folder. Restrict `iam:TagUser`, `iam:TagRole`, and role session tags to administrators only.

## Shared settings

The bucket stores team-wide settings in the server configuration format:

```
<prefix>/config/seshi.toml          # Loaded by every laptop
<prefix>/config/packs/<name>.toml   # Referenced redaction rule packs and auxiliary files
```

Paths inside `config/seshi.toml` (`redaction.packs`, review policy `prompt_file`) are relative to `config/` and cannot escape it. Any server config key may appear in the file, though laptops ignore server-only sections: `[store]`, `search.path`, `search.backend`, `[search.lance]` (laptops always maintain a local SQLite index, never a shared LanceDB index; see [Shared index](search.md#a-shared-index-lancedb)), `[[sources]]` (including OTLP intake), `[auth]`, `[server]`, and `[worker]`. Buckets switching between modes can keep these keys in place; `seshi doctor` lists which settings were ignored.

**Configuration precedence (lowest to highest):** built-in defaults → `config/seshi.toml` → local file named by `serverless.config` → `SESHI_*` environment variables → `--set`.

### Security rules for shared settings

Because every laptop evaluates `config/seshi.toml` locally, Seshi enforces stricter security constraints than on a server config. `seshi admin config push` rejects violations and laptops refuse to load non-compliant files:

- **Environment references only:** Secrets must use `{ env = "VAR_NAME" }` so each laptop provides its own key.
- **No literal secrets:** Literal secrets are forbidden in every section (even ignored sections) because any key with read access to `config/` can read the entire file.
- **No file-path secrets:** `{ file = "..." }` references are forbidden because they resolve to arbitrary paths on each laptop.
- **Restricted `base_url` with keys:** A review policy that specifies an API key may only target its provider's official endpoint (`https://api.anthropic.com`, `https://api.openai.com/v1`), preventing a compromised shared config from exfiltrating environment variables to an arbitrary server. Teams routing review calls through a proxy or self-hosted model server should define `review.policies` in each laptop's local `serverless.config` instead (which replaces the shared `review.policies` list). Policies without an API key may specify any endpoint.

### Updating shared settings

```sh
seshi admin config pull [<dir>]              # Default: ./seshi-config
seshi admin config push [<dir>] [--dry-run]
```

`pull` downloads `config/` and stores each file's ETag in `<dir>/.seshi-pulled.json`. `push` runs the same validation checks as `seshi serve` (config schema and every rule pack's inline tests), rejects literal secrets, and uploads changed files with `If-Match` against the pulled ETags. If another admin pushed changes concurrently, `push` exits with code `6`; re-pull, re-apply your edits, and push again. `push` does not delete files removed locally. Pushing requires a key with write access to `config/`.

### How laptops sync shared settings

Each laptop caches `config/` in its local state folder and polls the bucket at most once every 5 minutes (listing `config/`, comparing ETags, and downloading only modified files). The running uploader reopens the bucket on the same 5-minute interval, so pushed changes propagate to laptops within about 5 minutes.

- **Validation failures:** If a newly fetched copy fails validation, the laptop keeps using its last valid cached copy and `seshi doctor` reports the error. If no valid copy exists (initial sync fails or the cache is empty), uploads pause with status `bad shared settings`. Rejected configs are re-checked whenever the bucket's copy changes, Seshi is upgraded, or local settings (`serverless.config`, `SESHI_*`, `--set`) change.
- **Connectivity and permissions:** When the bucket is unreachable, laptops fall back to the cached copy; without a cache, write commands fail and uploads wait. If the laptop's key lacks read permission on `config/`, uploads pause with status `bucket refused`.

## Model review keys

A review policy in shared settings references its API key via an environment variable. On laptops where that environment variable is not set, store the key once with the [CLI credentials](config.md#credential-storage) (`credentials.json` by default, or the OS keychain if enabled):

```sh
seshi review key set anthropic            # Prompts interactively on a terminal
echo "$KEY" | seshi review key set anthropic --key -
```

A stored key automatically satisfies `{ env = "..." }` for every policy step of that provider whenever the environment variable is unset, restricted strictly to the provider's official endpoint (stored keys are never sent to a custom `base_url`).

When a laptop has no key for a configured review policy, behavior depends on `review.required` in the shared settings ([Review configuration](config-review.md)):

- **`true`:** Uploads pause locally and nothing is uploaded unreviewed. The status line displays `needs review key`, and `capture status`, `upload`, and `doctor` print instructions for setting a key.
- **`false` (default):** Sessions are stored with regex redaction only and recorded as `skipped` (identical to `on_failure = "skip"`). `seshi doctor` emits a warning.

## Search

Each laptop builds and queries its own local SQLite search index. Under `[search]` in the CLI config ([Serverless mode config](config-cli.md#serverless-mode)), configure `enabled` (defaults to the shared config's `search.enabled`) and `scope`:

| Scope | Indexed sessions |
| --- | --- |
| `"mine"` | Only your own sessions (required for keys that can read only their own folder) |
| `"visible"` (default) | Your sessions plus all `org`-visible sessions |
| `"all"` | Every session your bucket key can read |

### Searching private sessions and MCP tools

To search other owners' private sessions, set `scope = "all"` under `[search]` in the laptop's CLI `config.toml` and pass `--include-private` to `search`, `sql`, or `sessions recent`. Without `--include-private`, those commands return only your sessions and `org`-visible sessions.

- At `scope = "visible"`, passing `--include-private` exits with code `3` and identifies the setting to change.
- At `scope = "mine"`, passing `--include-private` exits with code `3` because the index contains only your sessions.
- `seshi mcp --include-private` starts at any scope: its `search` and `sql` tools enforce the same scope errors, `list_sessions` reads from the configured index, and `read_session` reads the bucket directly. Listing MCP tools and running `seshi sql --schema` skip index catch-up.

### Index catch-up and SQL queries

The daemon updates the index every `search.interval`. When you run `seshi search` or `seshi sql`, Seshi uses the existing index immediately if it caught up within twice `search.interval` and your owner's change feed contains no unread entries (requiring one listing, so recently uploaded sessions appear immediately). Otherwise, it catches up first and prints `Index caught up <time>.`

The index records the `scope` and `owner` it was built for; changing either clears and rebuilds the index so out-of-scope sessions are never retained. Results referencing sessions the bucket key cannot read are omitted. When search is disabled, `seshi search` exits with code `3` and prints instructions to enable it (disabling search does not delete the existing index file). See [Search](search.md).

`seshi sql` queries the same index inside a local worker process (`search.sql.workers`, default `1`), exposing the same sessions as `seshi search` with the standard time window (`--since`, `--until`, last 30 days by default; see [SQL](search.md#sql)). A shared config's `search.sql.members` setting applies only to servers and is ignored here.

> [!NOTE]
> Serverless mode does not provide a unified organization-wide change feed (`GET /v1/changes/all` is a server route). Maintaining a shared org-wide index at publish time would require every laptop to write outside `owners/<owner>/`, violating per-person key isolation ([Credentials](#credentials)). Readers with full-bucket read keys tail each owner's `changes/` prefix directly ([Reading the layout](../spec/layout.md#reading)).

## What a laptop writes and keeps

A laptop writes exclusively under `owners/<owner>/`: sessions, traces, its change feed, review records, stubs, the startup probe, and the storage test probe. Laptops never create the layout marker; opening a bucket without one exits with code `3` (`no seshi bucket at <url>: run seshi init --serverless`).

Drop and failure records (sessions dropped by model review or failed during pipeline execution) stay local on the laptop that ran the pipeline:
- List them with `seshi sync dropped upload` and `seshi sync failed upload`.
- Prune expired entries per `[records]` retention with `seshi sync prune`.
- All other `seshi sync` and `seshi workers` commands require a server.

Per-bucket serverless state is stored under `~/.local/state/seshi/serverless/<id>/` ([Files](uploads.md#files)), containing cached shared settings (`shared/`, `shared.json`), the storage test result, drop and failure records (`records/`), and daemon maintenance timestamps.

## The daemon

`seshi daemon` (started automatically by hooks or kept running with `seshi capture install --service`) processes uploads and runs periodic serverless maintenance:

| Job | Interval | Description |
| --- | --- | --- |
| Shared settings | Every 5 minutes | Reopens the bucket to check shared settings, minimum version, and mode |
| Search catch-up | `search.interval` | Updates the local search index (runs only when `[search] enabled = true`) |
| Owner folder sweep | Daily | Deletes unreferenced trace objects older than 1 hour (runs only when the storage test confirmed conditional deletes) |
| Record pruning | Every 6 hours | Prunes local drop and failure records according to `[records]` retention |
| Storage test | Daily | Re-verifies conditional write and delete behavior |

## The bucket's marker

`seshi.json` records the bucket's active mode and, optionally, the minimum Seshi version allowed to write to it. Every command that opens the bucket checks this marker:

- **No marker:** Exits with code `3` (`no seshi bucket at <url>: run seshi init --serverless`).
- **Below `min_version`:** Writes exit with code `3` (`this bucket needs seshi <min> or newer; you have <v>. Update seshi, then try again.`), reads proceed with a warning, and uploads pause with status `needs update`.
- **`mode = "server"`:** Emits a warning that laptops should upload through the server; no operations are blocked.

Manage the marker using a key with write access to `seshi.json`:

```sh
seshi admin layout --min-version 0.12.0     # Older CLIs may still read, but cannot write
seshi admin layout --clear-min-version
seshi admin mode server|serverless
```

Like `seshi admin config`, these commands target the CLI config's `[serverless]` bucket by default, or a server config's `[store]` when passed `--config <file>` and `--set`. Older Seshi releases predating serverless mode reject schema 2 markers and cannot write to a bucket with a minimum version set.

## Uploads that wait

In serverless mode, uploads can pause locally for four reasons, each surfaced as a status keyword:

- `needs review key`
- `needs update`
- `bad shared settings` (no valid copy of shared settings is available)
- `bucket refused` (the key cannot write its folder or read `config/`, the bucket denied a write during upload, the bucket lacks a layout marker, or the store failed the storage test)

See [Uploads that wait](uploads.md#when-every-upload-waits) for troubleshooting steps. `seshi doctor` includes a **Serverless bucket** section that verifies the layout marker, owner write access (via a probe write), the storage test, read access (`read-all` or `read-own`), shared settings, model review keys, search configuration, and any local settings that require a server.

## Switching modes

A bucket can switch between server and serverless modes. Run only one mode at a time, because neither mode actively blocks the other. A server pointed at a serverless-marked bucket still starts, logging a warning (also shown in `seshi workers status`) that laptops may be writing directly. A laptop pointed at a server-marked bucket warns on every command and in `seshi doctor`.

### Switch from serverless to server mode

1. Start the server pointing at the bucket ([Running the server](server.md#running-it)) and initialize server credentials (`seshi admin init`).
2. Update the bucket marker: `seshi admin mode server`.
3. On each laptop, remove the `[serverless]` section from the CLI config, then run `seshi login --server <url>` (`login` refuses to run while `[serverless]` is present).
4. Revoke or remove the laptops' bucket keys from your cloud account.

### Switch from server to serverless mode

1. Stop the server.
2. Update the bucket marker: `seshi admin mode serverless`.
3. On each laptop, run `seshi init --serverless --url <url>` with that member's bucket key.

Existing server tokens and sources remain stored in the bucket, unused, while the bucket runs in serverless mode.

## Moving from local mode

A CLI config containing `[local]` is automatically read as `[serverless]`: `local.config` points to a server config whose `[store]` defines the bucket, and `local.owner` maps to `serverless.owner`. Run `seshi config check --cli` to print the equivalent `[serverless]` configuration.

Key behavioral differences from legacy local mode:

- The CLI acts as its configured owner rather than the bucket's admin. `sessions --owner bob` returns only Bob's `org` sessions (pass `--include-private` for private sessions), and `seshi tokens` requires a server.
- New sessions record `owner_basis: "claimed"` instead of `"verified"`.
- The bucket must contain a layout marker (buckets created in local mode already include one).

Running `seshi init --serverless --url <url>` replaces `[local]` with `[serverless]` without a `config` path. If the server config previously referenced by `[local]` contained settings or credentials you still need, add `config = "<path>"` back under `[serverless]`.
