# Configuration

`seshi serve` builds its configuration from four layers. Higher layers override lower layers:

1. **CLI flags:** `--listen`, `--roles`, and `--set path=value` for any setting.
2. **Environment variables:** `SESHI_*` variables. The compiled `seshi` binary never reads `.env` files, so export variables in your environment or use a TOML file. (When running from a source checkout, `bun start` loads `.env` via Bun, and `docker compose` passes `.env` into the container.)
3. **TOML file:** Checked in order: `--config <file>`, `SESHI_CONFIG`, `./seshi.toml` (`seshi serve` only), and `/etc/seshi/seshi.toml`. Files specified by `--config` or `SESHI_CONFIG` must exist; fallback paths are loaded only when present. If no file is found, Seshi uses environment variables and defaults. Drop-in files in an adjacent `seshi.d/` directory are appended automatically ([Drop-ins (`seshi.d/`)](#drop-ins-seshid)).
4. **Defaults:** Built-in values documented in [Settings](#settings).

> [!IMPORTANT]
> **Only `seshi serve` auto-loads `./seshi.toml`.** All other commands (`config check`, `admin`, `workers`, `sync`, `reprocess`, `review`, `search`, `redact`) ignore `./seshi.toml` unless you pass `--config` or set `SESHI_CONFIG`. This prevents an untrusted repository checkout from using `{ env = … }` or `{ file = … }` references to exfiltrate local secrets to an attacker's bucket. When `./seshi.toml` is present, these commands print a hint to pass `--config ./seshi.toml`.

The schema is strict: any unknown key in a TOML file or `SESHI_*` environment variable prevents startup, and all validation errors are reported together with the origin of each value. Live settings take effect on [reload](#reloading) without restarting; all other settings require a restart.

By default, configuration is operator-managed on disk: nothing in `seshi.toml` can be modified through the API, and a server does not read settings from the bucket unless you opt into [`server.runtime_config = "store"`](#runtime-config-in-the-bucket-serverruntime_config--store). (In serverless mode, laptops read shared settings in the same TOML format from `config/` in the bucket; see [serverless.md](serverless.md#shared-settings).)

Use [`seshi.example.toml`](../seshi.example.toml) as a commented starting point and `spec/config.schema.json` for editor validation (with Taplo or Even Better TOML, add `#:schema ./spec/config.schema.json` at the top of your file).

## Validating and inspecting configuration

```sh
seshi config check --config seshi.toml   # Validate schema, resolve secret references, and print warnings
seshi config show                        # Print effective configuration with secrets masked
seshi config show --origin               # Include the source of each value: flag, env, file, or default
seshi config show --json [--origin]
```

- `seshi config check` exits `0` if `seshi serve` can start with the configuration and `3` (`config`) otherwise. It runs every startup check (such as token length and callable authentication), warns about risky or ineffective settings (a literal secret in a group- or world-readable file, `owner` visibility without an IdP, or an unused `server.public_url`), and lists every provider that a review policy sends data to.
- `seshi config show` does not resolve secret references, so you can run it on machines where referenced environment variables or files are absent.
- A credential written into a URL or a repository is masked: `https://user:token@host/path` prints as `https://***@host/path`. A credential anywhere else, such as in a URL's query, prints as you wrote it.
- Both commands accept `--config`, `--set`, and `--cli` (to inspect the CLI configuration).

## Reloading

A running `seshi serve` process reloads its configuration without restarting when triggered by any of the following:

- Sending `SIGHUP` (`kill -HUP <pid>` or `docker kill --signal HUP <container>`).
- Calling `POST /v1/admin/reload` (requires `sources:admin`), which returns the reload outcome.
- Modifying the config file, a `seshi.d/` drop-in, a rule pack, or a review policy's `prompt_file` when `server.watch_config = true` (disabled by default; debounced 1 second after the last change).

All triggers execute the same serialized reload workflow:

1. **Atomic validation:** Seshi loads and validates the file, drop-ins, `SESHI_*` variables, startup flags, secret references, redaction rule packs (including their test strings), and review policies (including reading every `prompt_file`) before mutating running state. An unreadable prompt file fails the reload just as it fails startup. On any error, the running configuration remains active, the error is logged, the API returns `422 reload_rejected`, and `GET /v1/admin/reload` records the failure.
2. **Source reconciliation by `id`:** Added sources start polling; removed sources stop (aborting and awaiting any in-flight run); modified sources (including secret value changes) restart; unchanged sources continue uninterrupted. Checkpoints stored in the bucket are never reset by a reload; removing and re-adding a source resumes from its last checkpoint. Use `seshi sync rewind` to rewind a source intentionally.
3. **Review prompt tracking:** Changing a policy's `prompt_file` creates a new policy version even when `[review]` itself did not change. Its `policy_hash` (recorded with each review decision) updates, `GET /v1/admin/reload` reports a new `review_set` (whereas `config_hash` covers the file path rather than file contents), and new writes use the updated prompt while in-flight writes finish with the policy they started under.
4. **Atomic rule-pack swap:** New writes use the updated redaction rules while in-flight writes finish with their starting rules. `GET /v1/redaction/rules` serves the new packs with a new `ETag` immediately. Previously stored sessions remain unchanged until you run `seshi redact backfill`.
5. **Live vs. restart-required settings:**
   - **Live (applied immediately):** `[[sources]]`, `[redaction]`, `[review]`, `[filter]`, `default_visibility`, `[records]`, `[capture]`.
   - **Restart-required:** `[server]`, `[store]`, `[auth]`, `[limits]`, `[search]`, `[worker]`, `[secrets]`. If a reload changes any restart-required setting, all live settings still apply while the unchanged restart-required keys are listed in `restart_required` and logged as warnings until the next restart.

`GET /v1/admin/reload` returns the current `generation` (starting at `1` and incrementing on each effective reload), a `config_hash` (with secrets hashed), `rule_set`, `review_set`, load timestamp, `restart_required`, and the last reload's trigger, outcome, errors, and added/removed/changed sources. Automation writing configuration files can poll this endpoint to confirm changes took effect.

### Drop-ins (`seshi.d/`)

Any `*.toml` file placed in a `seshi.d/` directory alongside the main config file (for example, `/etc/seshi/seshi.d/` for `/etc/seshi/seshi.toml`) is loaded after the main file in filename order.

- **Allowed keys:** Drop-ins may define only `[[sources]]`, `redaction.packs`, `capture.exclude`, and `capture.redact_tool_calls`. Entries are appended after the main file's entries; any other key causes a validation error. Source IDs must remain unique across all files.
- **Safe atomic writes:** Files starting with `.` and files not ending in `.toml` are ignored, allowing external tools (such as an admin UI managing connected buckets or capture lists) to write a temporary file and atomically rename it into place before reloading.
- `seshi config show --origin` identifies the specific drop-in file for each value.

## Runtime config in the bucket (`server.runtime_config = "store"`)

By default (`server.runtime_config = "file"`), local files, environment variables, and flags define the entire configuration, and reloads affect only the process that receives them. In this mode, admin config write endpoints return `409 runtime_config_off`.

When running multiple server instances against one bucket (Cloud Run, Kubernetes, Azure Container Apps) without shared disk, set `server.runtime_config = "store"` so runtime-mutable settings can live in the bucket and propagate to every instance.

| Category | Storage location | Updated by |
|---|---|---|
| Process settings (`[server]`, `[store]`, `[search]`, `[worker]`, `[limits]`) | Files, env, flags only | Deployment |
| Identity and trust (`[auth]`, `[secrets]`) | Files, env, flags only | Deployment |
| Data policy (`default_visibility`, `[filter]`, `[redaction]`, `[review]`, `[records]`, `[capture]`) | Files, or `config/seshi.toml` and referenced files (`config/packs/…`) | `PATCH /v1/admin/config`, `PUT /v1/admin/config/files/…`, `seshi admin config push` |
| Sources | Files, or `runtime/sources/<id>.json` (one object per source) | `PUT` and `DELETE /v1/admin/sources/<id>` |
| Review keys | `{ env = … }` / `{ file = … }` in files, or `runtime/review-keys/<name>.json` referenced via `{ stored = "<name>" }` | Deployment, or `PUT` and `DELETE /v1/admin/review/keys/<name>` |

`config/` is the same prefix that serverless laptops read shared settings from. Server-only sources and sealed secrets live under `runtime/`, which laptops never read.

### Precedence, validation, and propagation

- **Files override the bucket:** The bucket is the lowest precedence layer: `config/seshi.toml` < `seshi.toml` < `seshi.d/` drop-ins < `SESHI_*` env < flags. `seshi config show --origin` displays each value's layer.
  - Any setting specified in files is **locked**: the API rejects edits to it (`409 locked`) and lists locked keys in `GET /v1/admin/config`.
  - List settings (`redaction.packs`, `capture.exclude`, `capture.redact_tool_calls`) append bucket entries after file entries, preventing runtime removal of deploy-time entries.
  - Sources defined in files cannot be modified or deleted through the API, and any stored source with a colliding ID is ignored with a warning. Unsupported sections in `config/seshi.toml` are also ignored on servers with a warning.
- **Pre-write validation and concurrency:** Before writing to the bucket, the server merges the candidate under the file layers and validates the schema, cross-section rules, review policies, and redaction packs (packs under `config/packs/` are compiled and self-tested on write even before they are referenced). Invalid candidates fail with `422` and detailed `error.problems`. Writes enforce caller preconditions (`If-Match` against the read `ETag`, returning `412` on concurrent change, or `If-None-Match: *` for create-only) so invalid configurations never reach the bucket.
- **Cross-instance propagation:**
  - The instance handling the write applies it immediately. Other instances poll the bucket every `server.config_poll` (`10s`), listing `config/` and `runtime/sources/` and fetching only changed objects.
  - Before serving a request, an instance whose last poll is older than two intervals refreshes first (up to a 2-second timeout) to avoid applying stale rules after CPU throttling. Receiving an OTLP token for an unknown source also triggers an immediate refresh before rejecting the request.
  - If a bucket version fails to load, the instance keeps its last valid configuration and reports the error.
  - Each instance publishes its active version to `runtime/instances/<process>.json`. `GET /v1/admin/config` shows the bucket version and each live instance's status (pass `?wait=30s` to wait for convergence in scripts or tests). Writes do not block for laptops, which poll rules independently.
- **Startup requirement:** A server with `runtime_config = "store"` refuses to start if it cannot read the bucket's runtime configuration, preventing it from running without organization rules.

### Sealed secrets and review keys

- **Source secrets:** Source secret fields (`api_key`, `credentials.*`) submitted as plaintext values are sealed with AES-256-GCM using a key from [`[secrets]`](#secrets), authenticated with the source ID and field name. Sealed values are never returned; reads return `{ set, fingerprint, key_id, updated_at }` (the fingerprint is computed when the value is set and remains stable across reseals). Omitting a secret or echoing back the metadata view on `PUT` retains the existing sealed secret as long as the source keeps its `type`.
  - `{ env = "NAME" }` and `{ file = … }` references are **rejected** in bucket-stored sources (and any stored source containing one is skipped), preventing an admin token from redirecting server environment variables or files (including sealing keys) to an external endpoint. Sources requiring env or file references belong in `seshi.toml`.
  - **Key rotation:** Add a new key to `secrets.keys`, point `secrets.key_id` to it, deploy, call `POST /v1/admin/secrets/reseal`, and then remove the old key.
  - If a stored source's sealing key is missing, only that source is skipped (with the reason in `GET /v1/admin/sources/{id}` `note`), without stopping the server or blocking other sources.
- **Review keys:** Runtime review policies reference stored provider keys with `api_key = { stored = "<name>" }`, created via `PUT /v1/admin/review/keys/<name>` (`{ "value": "…" }`; requires `sources:admin`). Review keys are sealed bound to their name, never returned (`GET /v1/admin/review/keys` returns fingerprints and referencing policies), resealed alongside source secrets, and cannot be deleted while referenced by any policy (`409 in_use`). `{ stored = "<name>" }` is accepted only on review policy `api_key` fields when `runtime_config = "store"`. A policy referencing a nonexistent key is rejected with `422`, so store the key first.
  - Unlike source secrets, a review key whose sealing key is missing **rejects the bucket config version** (keeping the last good version active and naming the missing key) so sessions are never stored unreviewed. Always reseal before removing an old key from `secrets.keys`.
  - Serverless laptops reading `config/seshi.toml` do not access stored keys; they fall back to their local provider key (`seshi review key set <provider>`).

### Why files are the default

On a single host, file-based configuration provides a single writable source of truth that integrates directly with `seshi config check`, `seshi config show --origin`, version control, and configuration management without risking state loss across restarts. Bucket-backed runtime config is opt-in specifically for multi-instance deployments that share only object storage.

## Environment variable mapping

Map any TOML setting to an environment variable by prefixing `SESHI_`, uppercasing the path, and joining nesting levels with `__`:

| TOML path | Environment variable |
|---|---|
| `[store] url` | `SESHI_STORE__URL` |
| `[auth.oidc] issuer` | `SESHI_AUTH__OIDC__ISSUER` |
| `[auth.tokens] alice` | `SESHI_AUTH__TOKENS__ALICE` |
| `[[sources]] id = "datadog-prod"`, `api_key` | `SESHI_SOURCES__DATADOG_PROD__API_KEY` |

**Parsing rules:**

- **Types:** Values are parsed according to the target field's type: numbers, `true`/`false`, durations (`30d`), sizes (`32MiB`), and lists as comma-separated values (`SESHI_SERVER__ROLES=api,worker`) or JSON arrays.
- **Empty values:** An empty environment variable is treated as unset.
- **User-defined maps (`[auth.tokens]`, `[auth.owner_aliases]`, `[auth.session_keys]`):** Environment keys match existing file keys normalized to uppercase with non-alphanumeric characters replaced by `_` (for example, `alice.smith@acme.com` matches `ALICE_SMITH_ACME_COM`), or create a new lowercased key if none matches.
- **Sources:** `[[sources]]` entries must be declared in TOML; environment variables can override individual fields by source ID (uppercased, `-` replaced by `_`).
- **Secret file references:** Provide file-backed secrets from the environment using `__FILE`, such as `SESHI_AUTH__SESSION_KEYS__K1__FILE=/run/secrets/session-key`.
- **Strict validation:** Unknown `SESHI_*` variables prevent startup, except for variables referenced as secret values (`{ env = "SESHI_DD_KEY" }` or the target of a `…__ENV` variable), `SESHI_CONFIG`, and CLI-specific variables (`SESHI_USER`, `SESHI_THEME`, `SESHI_SERVER`), which the server ignores (and the CLI ignores server variables).

## Secret references

Every secret field accepts a literal string, `{ env = "NAME" }`, or `{ file = "/path" }`, allowing you to commit `seshi.toml` without embedding credentials:

```toml
[store.credentials]
access_key_id = { env = "AWS_ACCESS_KEY_ID" }
secret_access_key = { file = "/run/secrets/bucket-key" }
```

References are resolved at startup; a missing variable or unreadable file aborts startup and identifies the setting. Trailing newlines are stripped from secret files. The server logs a warning if a config file containing literal secrets is readable by group or others. `seshi config show` prints `<secret: env NAME>`, `<secret: file /path>`, or `<secret>` for these settings, never their values. Protect both the config file and the process environment with the same care as bucket credentials.

## Durations and sizes

- **Durations:** `<n><unit>` where `<unit>` is `ms`, `s`, `m`, `h`, `d`, or `w` (for example, `"30d"`), or an integer number of milliseconds.
- **Sizes:** `<n><unit>` where `<unit>` is `B`, `KB`, `MB`, `GB`, `KiB`, `MiB`, or `GiB` (for example, `"32MiB"`), or an integer number of bytes.

## Settings

### `[server]`

| Key | Default | Description |
|---|---|---|
| `listen` | `":7200"` | Listen address: `host:port`, `:port` (all interfaces), or `port`; use `[::1]:7200` for IPv6. CLI flag: `--listen`. |
| `public_url` | none | External URL clients use to reach the server. Accepted for compatibility but unused (sign-in talks to the IdP directly); `seshi config check` warns if set. |
| `roles` | `["api", "worker"]` | Roles enabled in this process (`--roles`). `api` serves the HTTP API; `worker` runs background jobs (pollers, retention, heartbeat). Run exactly one worker; worker-only instances serve `/healthz` and `/readyz` only. |
| `instance_id` | hostname | Stable identifier for this instance used in source health shards and `heartbeat.json` (`host`). Letters, digits, `_`, and `-`, up to 64 characters. |
| `runtime_config` | `"file"` | Location for runtime-mutable settings: `"file"` (files only) or `"store"` (bucket-backed; see [Runtime config in the bucket](#runtime-config-in-the-bucket-serverruntime_config--store)). |
| `config_poll` | `"10s"` | Poll interval for reading bucket runtime config when `runtime_config = "store"`. |
| `shutdown_grace` | `"5s"` | Time given to in-flight HTTP requests on `SIGTERM` or `SIGINT` before closing connections (max `10m`). Stopping jobs and closing the index takes up to `10s` more, so set Kubernetes `terminationGracePeriodSeconds` higher than both combined. A second signal exits immediately ([server.md](server.md#deploying)). |
| `watch_config` | `false` | Automatically reload 1 second after changes to the config file, `seshi.d/` drop-ins, rule packs, or review `prompt_file`s ([Reloading](#reloading)). Disabled by default to avoid applying partial editor saves; prefer `SIGHUP` or `POST /v1/admin/reload`. |

### `[store]`

| Key | Default | Description |
|---|---|---|
| `url` | **required** | Bucket URL: `s3://bucket/prefix`, `r2://bucket/prefix`, `az://container/prefix`, `gs://bucket/prefix`, or `file:///path`. |
| `credentials` | none | Provider-specific secret fields. For `s3://`/`r2://`: `access_key_id`, `secret_access_key`, `session_token`. For `az://`: `account_key` or `sas_token`. For `gs://`: `service_account_key`. Credentials for a mismatched scheme are rejected. See provider subsections below for automatic fallback chains. |
| `region` | none | AWS region for `s3://`. Falls back to `AWS_REGION`. |
| `endpoint` | none | Custom endpoint URL. For S3-compatible stores (MinIO, Backblaze, Wasabi), falls back to `S3_ENDPOINT`. For `az://`, overrides `https://<account>.blob.core.windows.net` (sovereign clouds, private endpoints, or Azurite `http://127.0.0.1:10000/devstoreaccount1`). For `gs://`, overrides `https://storage.googleapis.com` (private endpoints) and falls back to `STORAGE_EMULATOR_HOST`. |
| `account_id` | none | Cloudflare account ID for `r2://`. Falls back to `R2_ACCOUNT_ID`. |
| `account_name` | none | Azure storage account name for `az://`. Falls back to `AZURE_STORAGE_ACCOUNT`, then `AccountName` in `AZURE_STORAGE_CONNECTION_STRING`. |
| `deployment_id` | generated | Deployment identifier recorded in `seshi.json` on first use. If configured, startup fails if the bucket's marker contains a different ID. When omitted, the first server generates one and subsequent servers accept it. |
| `org` | none | Organization name recorded in `seshi.json` on first use. Startup fails if the bucket's marker names a different organization. |

#### Amazon S3 (`s3://`)

`s3://<bucket>/<prefix>` stores sessions in Amazon S3 or an S3-compatible service (with `endpoint`). The bucket must already exist. Seshi resolves credentials in AWS SDK order (first match wins):

1. `store.credentials` in config.
2. `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` (with optional `S3_SESSION_TOKEN`), then `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (with optional `AWS_SESSION_TOKEN`). Both halves of a pair must be set together; a half-set pair fails fast rather than falling through to an IAM role, and session tokens are never mixed across prefixes.

Steps 3 and 4 apply **only on AWS endpoints** (no `endpoint`, or a host under `amazonaws.com`, such as a VPC endpoint) so IAM role credentials are never sent to third-party S3-compatible services:

3. **Container credentials:** ECS task role via `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, or EKS Pod Identity via `AWS_CONTAINER_CREDENTIALS_FULL_URI` and `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`.
4. **EC2 instance metadata (IMDSv2):** Instance profile role with a 1-second timeout (retrying transient `429`/`5xx` answers once). Set `AWS_EC2_METADATA_DISABLED=true` to disable or `AWS_EC2_METADATA_SERVICE_ENDPOINT` to override. Always set `store.region` (or `AWS_REGION`) explicitly on EC2 because EC2 hosts do not export `AWS_REGION` by default (`seshi` otherwise defaults to `us-east-1`). When running in a container or pod on EC2, set the instance's metadata hop limit (`HttpPutResponseHopLimit`) to `2` or higher so IMDSv2 responds, and allow egress to `169.254.169.254/32` on TCP `80` if you enforce egress rules.

Role credentials are renewed automatically 5 minutes before expiration (and keep serving cached keys if a renewal fails before the old keys expire). Grant the role `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/<prefix>/*`, plus `s3:ListBucket` on the bucket. Run `seshi doctor --config seshi.toml` to verify bucket reachability, the resolved credential source, and the configured region.

> [!NOTE]
> **SQL workers with ambient roles:** On a LanceDB index without `[search.sql.storage]`, the parent process forwards short-lived credentials for its own IAM role to SQL workers (which covers everything that role can access, not just the index). For read-only isolation and `[search.sql] members = true`, set `[search.sql.storage] role = { arn = "..." }` to a separate read-only IAM role.

> [!NOTE]
> **Unsupported AWS auth methods:** Shared profiles (`AWS_PROFILE` in `~/.aws/config`) and EKS IRSA (`AWS_WEB_IDENTITY_TOKEN_FILE`) are not supported yet; provide static keys, use EKS Pod Identity, or use an EC2 instance profile instead. If either variable is set without static keys, Seshi refuses to start rather than silently falling back to an instance role.

When a bucket uses SSE-KMS or SSE-C encryption, S3's ETag is not the object's MD5, so Seshi verifies each written object by reading it back (adding one `GET` and one KMS request per write). Enable **S3 Bucket Keys** to reduce KMS costs. Standard SSE-S3 (`AES256`) does not require read-back verification.

```toml
[store]
url = "s3://acme-seshi/prod"
region = "us-east-2"   # No credentials block needed when using an ECS task role, EKS Pod Identity, or EC2 instance profile
```

**Minimal IAM identity policy for storing sessions (EC2 instance profile, ECS task role, or EKS Pod Identity role):**

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::acme-seshi",
      "Condition": {
        "StringLike": { "s3:prefix": ["prod", "prod/*"] }
      }
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::acme-seshi/prod/*"
    }
  ]
}
```

Add these actions when using optional features:
- **Shared LanceDB search (`search.backend = "lance"`):** `s3:AbortMultipartUpload` and `s3:ListMultipartUploadParts` on the prefix, plus `s3:GetBucketLocation` on the bucket.
- **SSE-KMS bucket encryption:** `kms:Decrypt` and `kms:GenerateDataKey` on the KMS key ARN.
- **Purging object versions (`seshi sessions rm --purge` on versioned buckets):** `s3:ListBucketVersions` on the bucket and `s3:DeleteObjectVersion` on the prefix.

#### Azure Blob Storage (`az://`)

`az://<container>/<prefix>` stores sessions in an Azure Blob Storage container using the Blob REST API (`2023-11-03`) directly, supporting full conditional writes. The container must already exist. Credential resolution order (first match wins):

1. `store.credentials.account_key` or `store.credentials.sas_token`.
2. `AZURE_STORAGE_KEY`, then `AZURE_STORAGE_SAS_TOKEN`.
3. `AZURE_STORAGE_CONNECTION_STRING` (`AccountKey` or `SharedAccessSignature`, plus `AccountName` and `BlobEndpoint`/`EndpointSuffix` if `account_name`/`endpoint` are unset). Connection strings for a different account than `account_name` are ignored; `UseDevelopmentStorage=true` targets Azurite on its default port.
4. **AKS Workload Identity:** `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, and `AZURE_TENANT_ID` (plus `AZURE_AUTHORITY_HOST` for sovereign clouds). Seshi exchanges the federated token for a Storage token and renews it before expiration. Grant the managed identity **Storage Blob Data Contributor** on the container.

```toml
[store]
url = "az://sessions/seshi"
account_name = "acmeseshi"
credentials = { sas_token = { env = "SESHI_SAS" } }   # Or account_key; omit for workload identity
```

A SAS token requires read, add, create, write, delete, and list permissions on the container (`sp=racwdl`) and must remain valid for the lifetime of the server process (Seshi does not renew SAS tokens). Because Azure ETags are not body MD5s, Seshi verifies every written trace with a read-back GET.

#### Google Cloud Storage (`gs://`)

`gs://<bucket>/<prefix>` stores sessions in a Cloud Storage bucket using the GCS JSON API and `ifGenerationMatch` preconditions. The bucket must already exist.

> [!IMPORTANT]
> Do not point an `s3://` store at `https://storage.googleapis.com`. GCS's S3-compatible XML API supports `If-Match` and `If-None-Match` on reads only and cannot enforce Seshi's conditional write semantics.

Credential resolution order (first match wins):

1. `store.credentials.service_account_key`: JSON contents of a service account key, typically `{ file = "/var/run/secrets/gcp/key.json" }`.
2. `STORAGE_EMULATOR_HOST`: Connects unauthenticated to a local emulator such as `fake-gcs-server`.
3. **Application Default Credentials (ADC):** `GOOGLE_APPLICATION_CREDENTIALS` (service account key or `gcloud` user credentials), then `gcloud`'s `application_default_credentials.json` (`gcloud auth application-default login`), then the GCP metadata server (GKE Workload Identity, Compute Engine, or Cloud Run; override host with `GCE_METADATA_HOST`). Seshi renews tokens automatically before expiration.

Grant the service account **Storage Object User** (`roles/storage.objectUser`) on the bucket; Seshi never reads bucket-level metadata. Workload Identity Federation (`external_account` credentials) and service account impersonation are not supported yet for `[store]`.

```toml
[store]
url = "gs://acme-seshi/prod"
# credentials = { service_account_key = { file = "/run/secrets/seshi-gcs.json" } }   # Omit to use ADC
```

Seshi uses the object's GCS generation as its ETag and verifies every written trace with a read-back GET.

> [!NOTE]
> Traces are always persisted in Seshi's canonical format (`seshi/trace/1`) and rendered to Letta, OTLP, or ATIF on demand via `GET …/trace?render=`.

### `[auth]`

| Key | Default | Description |
|---|---|---|
| `tokens` | `{}` | Static token map (`owner = token`, secrets of `16+` characters; placeholder values like `replace-with-…` from `.env.example` are rejected). Each token grants full permissions for its owner under `owners/<owner>/`. Intended for single-user setups and development. |
| `org_key.enabled` | `true` | Enables the shared org key created by `seshi admin init`. Members upload as the lowercased username in `X-Seshi-User` and read org-wide, without delete privileges. Set to `false` once everyone signs in via an IdP or invites (`seshi invite`). |
| `oidc.issuer` | none | OIDC IdP issuer URL (keys fetched from discovery document). Requires at least one key in `session_keys`. |
| `oidc.client_id` | none | OIDC public client ID registered for the CLI. |
| `oidc.client_secret` | none | Optional client secret for IdPs that require one from installed apps (such as Google's "Desktop app" or "TVs and Limited Input devices" clients). Returned to the CLI via `GET /v1/auth/config`, so never place a confidential secret here. |
| `oidc.hosted_domains` | `[]` | Allowed Google Workspace domains checked against the ID token's `hd` claim (rejects personal Google accounts). **Required** when `oidc.issuer` is `https://accounts.google.com`. |
| `oidc.audience` | `client_id` | Expected ID token `aud` claim specific to this deployment. |
| `oidc.owner_claim` | `"sub"` | ID token claim used as owner ID: `sub`, `oid` (Microsoft Entra), or `email` (lowercased, matching typical org-key usernames; rejects unverified emails). |
| `oidc.admin_group` | none | IdP group name whose members receive admin privileges. |
| `oidc.groups_claim` | `"groups"` | ID token claim containing group memberships. |
| `github.client_id` | none | Client ID of a GitHub OAuth app with **Enable Device Flow** enabled. Configure either `oidc` or `github`, not both. Requires `session_keys`. |
| `github.client_secret` | none | Secret for the GitHub OAuth app (kept strictly on the server). Verifies tokens were issued specifically to this app. Recommended. |
| `github.orgs` | none | Required when using `github`. GitHub organizations whose active members may sign in (pending invitations do not qualify; removed members lose access at their next hourly renewal). |
| `github.admin_team` | none | `org/team-slug` whose members receive admin privileges. |
| `github.owner` | `"login"` | Owner ID source: `"login"` (lowercased GitHub username) or `"id"` (numeric user ID, resilient to renames; with `"login"`, use `owner_aliases` after a rename). |
| `github.url` | `"https://github.com"` | Base URL for GitHub Enterprise Server (API accessed at `<url>/api/v3`). |
| `admins` | `[]` | List of admin email addresses for IdPs without group claims (such as Google). Unverified emails are ignored; with GitHub, checks the user's verified public email. |
| `owner_aliases` | `{}` | Map of `old = "new"` owner IDs applied on reads so sessions stored under an old owner ID are read and listed under the new ID. |
| `session_keys` | `{}` | Map of signing keys (`id = secret`, `32+` characters each) for 1-hour session tokens. Keep retired keys in the map until previously signed tokens expire. |
| `session_key_id` | none | Active signing key ID in `session_keys`; required when more than one key is configured. |

Seshi no longer uses a shared HS256 secret: session tokens are signed using `session_keys`, and all other tokens are stored hashed in the bucket under `tokens/<id>.json`. If you do not configure static tokens, run `seshi admin init` once to generate the first admin token and org key. `seshi serve` logs a warning if no valid credential exists yet.

### `[secrets]`

| Key | Default | Description |
|---|---|---|
| `keys` | `{}` | Map of sealing keys (`id = secret`, `32+` characters each, e.g., `openssl rand -hex 32`) used to encrypt bucket-stored source secrets and review keys when `runtime_config = "store"`. Supply via `{ env = … }` or `{ file = … }` from a secret manager. Retain old keys until `POST /v1/admin/secrets/reseal` completes. |
| `key_id` | the sole key | Key ID in `keys` used to seal new secrets; required when more than one key is configured. |

Without a sealing key, bucket-stored sources that include secrets are rejected (`422 sealing`), while secret-free sources (such as `otlp`) can still be stored.

### `default_visibility`

Set to `"org"` (default) or `"owner"`. Determines a new session's visibility when neither the upload's `visibility`, the credential's default visibility, nor the source's `visibility` sets one. Members read their own sessions and all `org` sessions; admins and service readers read everything.

> [!WARNING]
> Anyone holding the shared org key can specify any username in `X-Seshi-User`, so `owner` visibility does not provide privacy while `auth.org_key.enabled = true`. `seshi config check` warns until you disable the org key.

### `[filter]`

Controls the session filter (formerly called worthiness). The filter evaluates a session's **first trace only**; once a session has a stored trace, all subsequent chunks and continuation tails are stored without filtering. Filtered uploads return `200 { "status": "filtered" }`, store nothing, and increment the source's health counters.

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | Set to `false` to store every session that produces a valid trace. |
| `min_chars` | `500` | Minimum characters of text, tool arguments, and tool results (excluding the meta record). |
| `require_user` | `true` | Require at least one `user` record. |
| `require_reply` | `true` | Require at least one `assistant` or `tool` record. |

Individual sources can override any key in `[sources.filter]`; direct uploads use `[filter]`. Because the current trace format structurally requires both a user turn and a reply, setting `require_user = false` or `require_reply = false` has no effect yet (`seshi config check` warns when disabled).

### `[limits]`

| Key | Default | Description |
|---|---|---|
| `max_records` | `50000` | Maximum records per trace. Uploads exceeding this are automatically split into multiple continuation traces (with specific exceptions below). |
| `max_records_bytes` | `"32MiB"` | Maximum serialized JSON bytes per trace's records. Uploads exceeding this are split into continuation traces; only a single record larger than this cap is rejected (plus the exceptions below). |
| `max_upload_bytes` | `"256MiB"` | Maximum raw transcript size per upload (before request gzip). Decoded request bodies exceeding `2 × max_upload_bytes + 1 MiB` are rejected with `413`. |
| `max_otlp_bytes` | `"64MiB"` | Maximum compressed or uncompressed wire size of a `POST /otlp/v1/traces` body. Rejected before reading if `Content-Length` exceeds the cap, or at the first overflowing chunk. |
| `max_otlp_inflated_bytes` | `"256MiB"` | Maximum decompressed size of a gzipped OTLP body. Inflation aborts immediately if exceeded. |
| `max_concurrent_ingest` | `8` | Maximum concurrent uploads (`POST /v1/sessions`) and OTLP requests per instance. Excess requests receive `429 ingest_busy` with `Retry-After` before the body is read. Set to `0` for unlimited. |
| `max_ingest_bytes` | `"512MiB"` | Maximum total in-flight ingest body bytes held simultaneously per instance (measured inflated for gzip). Excess requests receive `429 ingest_busy` at entry or during body reads. At least one request is always admitted when idle, and the oldest in-flight request is always allowed to grow. Set to `0` for unlimited. |
| `max_tool_chars` | `1048576` | Maximum characters (code points) kept per tool result and per tool call's arguments during normalization for log formats read through `@letta-ai/trajectory` (all agent logs and ATIF; OTLP spans are stored as sent). Tool call arguments are never truncated below 20,000 characters because redaction inspects them to decide which results to withhold. Search still applies `search.max_chars`, while model review evaluates long results across `max_input_chars` windows. Results exceeding the cap retain their head and tail separated by `… [truncated, N more chars]` with original `size` preserved. Applies to sessions stored after changing the setting (`0` for unlimited; otherwise at least `1024`). |

**Limit behavior:**

- **Transcript and record caps:** Exceeding `max_upload_bytes` returns `422 too_large`. Exceeding `max_records` or `max_records_bytes` splits the upload into a trace plus continuations automatically, except for five write shapes that are rejected with `422 too_large` instead of split: a single record larger than `max_records_bytes`, a fork's first write, a write over a stub's shipped state, a `replace` past a dropped prefix, a write whose first trace would contain no reply, or a single LLM call whose records together exceed the caps. If a multi-trace write fails midway due to a bucket error, completed traces remain stored and resending writes the remainder.
- **OTLP caps:** Exceeding either OTLP cap returns `413` naming the exceeded setting and stores nothing. Configure exporters to send small batches ([otlp.md](otlp.md#batch-size)).
- **Backpressure (`429 ingest_busy`):** `max_concurrent_ingest` and `max_ingest_bytes` bound memory usage during concurrent backfills (such as many laptops running `seshi upload --since 30d`). Rejected requests consume negligible server resources and return a randomized `Retry-After` of 1–4 seconds to spread retries. The Seshi uploader pauses its current pass on `429`, and `seshi upload` retries for up to 30 minutes before failing.

### `[records]`

Controls retention for operational metadata pruned every 6 hours by the worker's `retention` job:

| Key | Default | Description |
|---|---|---|
| `dropped_retention` | `"30d"` | Retention duration for drop records. |
| `failed_retention` | `"30d"` | Retention duration for failure records. |
| `health_retention` | `"90d"` | Retention duration for daily source health counters. |

### `[redaction]`

- **`packs`** (default `[]`): Ordered list of rule-pack file paths applied on top of the built-in pack (which always runs).
  - `.toml` files are full rule packs (`id`, `rules`, `sensitive_files`, `secret_commands`, `disable`).
  - `.json` files are plain rule files (`patterns`, `sensitive_files`, `secret_commands`), loaded together as the `legacy` pack.

All custom regex patterns execute under RE2 ([redaction.md](redaction.md)). Startup, `seshi config check`, and reloads reject unreadable packs, invalid RE2 syntax, duplicate rule IDs, disabling nonexistent built-in rules, or rules that fail their test strings, and report the offending file. Reloading applies updated packs to future writes immediately; run `seshi redact backfill` to re-redact previously stored sessions.

### `[review]`

Configures model review via `[[review.policies]]` (empty by default, disabling review). Each policy defines a two-step review: a **decision** model classifies each envelope as `allow`, `redact`, or `drop`, and when `redact` is chosen, a **redactor** LLM identifies spans to remove ([model-review.md](model-review.md)).

Minimal policy (everything else uses defaults):

```toml
[[review.policies]]
id = "default"
decision = { api_key = { env = "ANTHROPIC_API_KEY" } }
```

The first policy whose scope matches an envelope reviews it.

#### Policy fields

| Key | Default | Description |
|---|---|---|
| `id` | **required** | Policy identifier recorded with every review decision. |
| `sources` | `[]` (all) | Source IDs this policy applies to (`"upload"` for hooks and direct uploads). |
| `agents` | `[]` (all) | Agent formats this policy applies to. |
| `repos` | `[]` (all) | Glob patterns matching session `project`. Sessions without a project match only policies with an empty `repos` list. |
| `on_failure` | `"drop"` | Behavior after retries are exhausted: `"drop"` (writes a `review_failed` drop record) or `"skip"` (stores with regex redaction only, recorded as `skipped`). |
| `retries` | `3` | Retry attempts with backoff on failed calls or malformed responses (max `10`). |
| `max_input_chars` | `100000` (`40000` for `typesafe` unless `long_context = true`, `400000` for `openrouter-decisions` with `langchain/raven-1`) | Maximum record text per model call; longer envelopes are split on turn boundaries. |
| `drop_when` | `[]` (four built-in cases) | Plain-language drop criteria injected into the decision prompt alongside redactor `categories` ([model-review.md](model-review.md)). Cannot be combined with a custom decision `prompt` or `prompt_file`. |
| `decision`, `redactor` | none | Step configurations (see below). |

#### Step fields (`decision` and `redactor`)

| Key | Default | Description |
|---|---|---|
| `provider` | `"anthropic"` (redactor inherits decision's) | `"anthropic"`, `"openai-compatible"`, or (for `decision` only) `"typesafe"`, `"openai-decisions"`, `"gemini-decisions"`, or `"openrouter-decisions"` ([model-review.md](model-review.md)). `"bedrock"` and `"vertex"` are not built yet; use an OpenAI-compatible gateway instead. |
| `model` | `claude-haiku-5-5` (`anthropic`), `jev-latest` (`typesafe`), `gpt-6-luna` (`openai-decisions`), `gemini-decision-2` (`gemini-decisions`), `langchain/raven-1` (`openrouter-decisions`) | Model identifier. Required for `openai-compatible`. |
| `api_key` | none | Secret. Required for `anthropic`, `typesafe`, `openai-decisions`, `gemini-decisions`, `openrouter-decisions`, and `openai-compatible` without a custom `base_url`. |
| `base_url` | `https://api.anthropic.com`, `https://api.openai.com/v1`, `https://generativelanguage.googleapis.com/v1beta`, `https://openrouter.ai/api/v1` | Custom proxy, OpenAI-compatible server, or local model URL. For `openai-compatible` and `openai-decisions`, include `/v1` (`/v1beta` for `gemini-decisions`, `/api/v1` for `openrouter-decisions`); Seshi appends only `/chat/completions` or `/decisions`. |
| `prompt`, `prompt_file` | built-in prompt | Custom inline prompt or file path (re-read on every [reload](#reloading)). Specify at most one. |
| `max_tokens` | `4096` (`decision`), `16000` (`redactor`) | Output token cap including reasoning tokens. Not used by decision models, which produce no text output. |
| `effort` | model default | `anthropic` only: `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`. |
| `max_input_tokens` | `100000` | `anthropic` only (min `10000`): maximum input tokens per call including prompt and schema (keeps Haiku prompts within the 100k rate tier). Large requests are measured via Anthropic's free token-counting endpoint and split further if needed; an unsplittable field fails as `too_long`. |
| `timeout` | `"60s"` (`"10s"` for decision models; `"30s"` for `typesafe` with `long_context = true`) | Per-call timeout. |
| `long_context` | `false` | `decision` step with `typesafe` only: sends Jev's long-context header (262k tokens), keeping chunk size at `100000` characters. When `false`, Jev uses its faster 32k limit with `40000`-character chunks. |
| `thresholds` | `typesafe`: `{ drop = 0.85, redact = 0.5 }`; `openai-decisions`: `{ drop = 0.91, redact = 0.9 }`; `gemini-decisions`: `{ drop = 0.75, redact = 0.5 }`; `openrouter-decisions`: `{ drop = 0.7, redact = 0.5 }` | `decision` step with decision models only. Drops when drop score `>= drop`; otherwise redacts when flag or drop score `>= redact`; otherwise allows. Values in `(0, 1]` with `redact <= drop`; setting `drop` below the default `redact` lowers `redact` to match. |

The `redactor` step also accepts `categories` (`name`, `description`, `examples`) defining what to redact and the replacement marker (`[redacted:<name>]`). Built-in categories are `secret`, `personal`, and `customer-data`.

**Inheritance and validation:**

- If `redactor` omits `provider` (or specifies the same provider as `decision`), it inherits `provider`, `model`, `base_url`, `effort`, `timeout`, and `max_input_tokens` from `decision`, plus `api_key` unless `redactor` defines its own `base_url` (preventing keys from being sent to a different endpoint). Specifying a different provider inherits nothing.
- Startup fails if any configured policy lacks a required key or names an unsupported provider. `seshi config check` prints every provider and endpoint receiving envelopes, and `seshi review eval` benchmarks policies against labeled fixtures before rollout.

#### Serverless review key enforcement (`review.required`)

`review.required` (default `false`) applies only in serverless mode ([serverless.md](serverless.md#model-review-keys)), where laptops run review using local provider keys. Servers always validate keys at startup and ignore this setting.

- When a laptop cannot find a policy's key (environment variable unset and no key saved via `seshi review key set <provider>`):
  - `true`: Blocks uploads until a key is set and displays `needs review key` in status.
  - `false`: Uploads with regex redaction only (recorded as `skipped`) and prints a warning in `seshi doctor`.
- A step with an `api_key` and a plain `http://` `base_url` on another host sends the key and session records unencrypted. `seshi config check` and `seshi serve` (at startup and on each config reload) warn about it; nothing is refused. `localhost`, `*.localhost`, `127.0.0.0/8` and `::1` do not warn.
- In a bucket's shared `config/seshi.toml`, a policy with a key may not specify a custom `base_url` outside its provider's official endpoint, preventing shared config from redirecting laptop keys. Configure custom gateways in each laptop's local `serverless.config` instead ([serverless.md](serverless.md#shared-settings)).

### `[[sources]]`

Configures external ingestion sources beyond direct uploads. Every source requires a unique `id` (lowercase letters and digits separated by single `-`; `"upload"` is reserved) and `type`, and supports `enabled` (default `true`), `visibility`, `[sources.filter]` overrides, and `labels` (up to 32 key/value strings following [Labels](#labels) rules, overriding labels in ingested data). Each source writes as service account `svc:<id>`.

The worker polls `datadog`, `cursor-cloud`, `devin-cloud`, `claude-compliance`, and `s3` sources on their configured `interval` (`seshi sync status` lists active pollers); `otlp` sources are push-only. Unparseable items are logged under `sources/<id>/failed/` and inspected with `seshi sync failed <id>`.

| `type` | Fields and defaults | Guide |
|---|---|---|
| `otlp` | `quiet_period` (`"10m"`): publishes sessions after spans stay quiet for this duration. Receives pushes at `POST /otlp/v1/traces` and `POST /otlp/v1/logs` authenticated with a service token for this source. | [otlp.md](otlp.md) |
| `datadog` | `site` (`"datadoghq.com"`), `api_url` (overrides `https://api.<site>`; `https` or localhost `http`), `api_key`, `app_key` (secrets), `ml_app`, `tags` (`key:value`, all must match), `interval` (`"5m"`), `overlap` (`"10m"`), `lag` (`"2m"`), `backfill` (`"7d"`), `page_size` (`500`, max `5000`), `quiet_period` (`"10m"`). | [datadog.md](datadog.md) |
| `cursor-cloud` | `api_key` (secret), `api_url` (overrides `https://api.cursor.com`; `https` or localhost `http`), `interval` (`"5m"`), `lookback` (`"25h"`), `max_streams` (`20`, max `60`), `usage` (`true`). | [cursor-cloud.md](cursor-cloud.md) |
| `devin-cloud` | `token` (secret: a member's personal access token), `org_id` (the Devin organization to read), `api_url` (overrides `https://api.devin.ai`; `https` or localhost `http`), `interval` (`"5m"`), `lookback` (`"25h"`, first poll only), `max_sessions` (`20`, max `200`), `full_output` (`false`; `true` downloads full command output and edited files through a call outside Devin's published API). | [devin-cloud.md](devin-cloud.md) |
| `claude-compliance` | `api_key` (secret: Compliance Access Key), `api_url` (overrides `https://api.anthropic.com`), `interval` (`"5m"`), `lookback` (`"30d"`), `product_surfaces` (`[]` = all), `organization_ids` (`[]` = all), `user_ids` (`[]` = all, max `10`), `max_sessions` (`50`, max `1000`). | [claude-compliance.md](claude-compliance.md) |
| `s3` | `url`, `prefix`, `credentials` or `role` (`arn`, `external_id`), `region`, `endpoint`, `account_id`, `account_name`, `include` globs, `format` (`"auto"`), `ordered_keys` (`false`), `interval` (`"5m"`), `path`. | [s3-sync.md](s3-sync.md) |

An `s3` source cannot point at Seshi's own store bucket and prefix (or directory). Sources can also be defined in `seshi.d/` drop-ins and updated live via [reload](#reloading) without resetting checkpoints.

**`s3` source details:**

- **Supported schemes:** `s3://`, `r2://`, `az://` (uses `account_name`, `endpoint`, `credentials.account_key`/`sas_token`, Azure env vars, or workload identity), `gs://` (uses `endpoint`, `credentials.service_account_key`, or ADC; `role` is `s3://` only), and `file:///path`.
- **Path matching:** `include` (Bun glob syntax) and `path` match keys relative to the URL prefix plus `prefix`. Both treat prefixes as directories (`prefix = "runs"` lists `runs/`; use `include` for partial filename prefixes like `"runs/2026-"`).
- **Path templates:** `path` accepts templates such as `"{username}/{session}.jsonl"` supporting `{session}` (defaults to object key), `{format}`, `{project}`, `{branch}`, and identity metadata claims `{email}`, `{name}`, `{username}`, `{git_email}`, `{git_name}` (recorded in metadata, never changing owner). `*` matches within one segment, `**` across segments; non-matching keys are skipped. Object metadata headers `x-amz-meta-seshi-<field>` (`-` for `_`) override path template extractions.

### `[search]`

| Key | Default | Description |
|---|---|---|
| `enabled` | `true` | Enables `GET /v1/search`, `seshi search`, and background indexing. When `false`, search returns `404 search_disabled` and no indexer runs. |
| `backend` | `"sqlite"` | `"sqlite"`: per-instance SQLite FTS5 index (Bun's built-in SQLite). `"lance"`: single shared index in object storage written by the worker and read by all API instances ([search.md](search.md#a-shared-index-lancedb)); requires the server build (`ghcr.io/dosu-ai/seshi` or `seshi-server-linux-*`). Ignored on serverless laptops (always SQLite). |
| `path` | user cache directory | Local SQLite index file path (unused with `backend = "lance"`): `$XDG_CACHE_HOME/seshi/search/<deployment>.sqlite` (or `~/.cache/…`) on Linux, `~/Library/Caches/…` on macOS, `%LOCALAPPDATA%\seshi\cache\…` on Windows, `/data/.cache/…` in containers. Set `":memory:"` for an ephemeral in-memory index. Safe to delete (triggers rebuild). |
| `interval` | `"15s"` | Pause after catching up before polling change feeds again. Schedules indexing without guaranteeing end-to-end latency behind large uploads. |
| `ready_wait` | `"30s"` | Maximum time search, session listing, or `GET /v1/changes/all` requests wait during an initial index build before returning `503 index_building` (max `1m`; at most 16 concurrent waiters before immediate refusal; `0` refuses immediately; [search.md](search.md#how-the-index-works)). |
| `events` | all roles | Trace event roles to index: `user`, `assistant`, `tool_call`, `tool_result`, `system`, `observation`, `reasoning`. Changing this triggers an index rebuild. |
| `max_chars.<role>` | `8192` (`tool_result`, `observation`); `32768` (others) | Maximum indexed characters per role (`256` to `32768`). Text beyond this cap is not searchable, though traces retain full stored text (tool results are stored whole up to `limits.max_tool_chars`, with original `size` preserved; [search.md](search.md#how-much-of-each-record-is-indexed)). Indexing all roles at 8 KiB is ~2.4x larger than prompts/answers/tool calls alone. Changing a cap triggers a rebuild. |

#### `[search.lance]`

Applies when `search.backend = "lance"`. See [search.md](search.md#a-shared-index-lancedb) for operational details.

| Key | Default | Description |
|---|---|---|
| `uri` | `search/<deployment>/` in store bucket | Store URL (`s3://`, `r2://`, `az://`, `gs://`, `file:///path`) for the shared index. When omitted, uses `[store]`'s bucket and credentials (passed as LanceDB options, never in the URL). Accepts its own `credentials`, `region`, `endpoint`, `account_id`, and `account_name` when pointing at another bucket (or inherits `[store]` if pointing at the same bucket without credentials). `gs://` requires Google Cloud Storage directly (no emulator support). |
| `read_consistency` | `"5s"` | How long API instances cache table versions before checking for newer commits (`0` checks on every search). Controls refresh cadence; visibility past `scan_rows` also depends on compaction. |
| `optimize` | `"1h"` | Maximum interval between full table compactions, index updates, and cleanup of old versions (retaining versions active in the last 15 minutes for in-flight readers). Runs only after commits. |
| `optimize_commits` | `64` | Triggers early compaction of modified tables after this many Lance table version increments since the last compaction (a page of new/replaced sessions adds 2 versions to `events`, continuations add 1). Does not reset the `optimize` timer. |
| `optimize_rows` | `10000` | Triggers early optimization of `events` alone (without pruning old versions or resetting `optimize`) once its full-text index has this many unindexed rows. Checked at pass end and between pages; between pages, waits `3 × last_compaction_duration` before starting another. |
| `batch_bytes` | `"32MiB"` | Target byte budget per worker commit (event text weighted 3x for indexed prefixes plus metadata estimates). Commits mid-page to bound worker memory (typically up to 1.25x target, or 1 oversized session / up to 8 sessions after short ones). `0` commits one full page (up to 500 entries) at a time. |
| `scan_rows` | `optimize_rows - 1` | Maximum unindexed `events` rows scanned at query time. When unset, scans tails below `optimize_rows` for fresh results and switches to fast index-only search (`partial: true`) once compaction is due or running. Set `0` to disable count-based scanning. See `scan_rows` behavior below. |
| `scrub` | `"24h"` | Maximum interval between full table rewrites that purge deleted, retracted, and redacted text from bucket files. Request an immediate scrub on the next pass with `seshi search --scrub`. |
| `max_scored_rows` | `10000` | Maximum records scored by a relevance search. Beyond this, `total` is a lower bound (`capped: true`, `"at least N"` in CLI). |
| `max_recent_rows` | `100000` | Maximum records read by a `sort=recent` search before narrowing to the last day, week, or month. |
| `prefix` | `true` | Populates and indexes `text_prefix` for `word*` prefix queries. Setting `false` reduces compaction time, scrub memory, and storage; `word*` queries return `400 bad_query` while negated prefixes (`-word*`) still work. Changing this rebuilds the index alongside the live generation; toggle it only after all API servers and workers run a release supporting this setting. |
| `index_cache` | `"512MiB"` | Shared LanceDB `Session` index cache cap (min `16MiB`), bounding LanceDB's 6 GiB default on API and worker processes. |
| `metadata_cache` | `"128MiB"` | Shared LanceDB `Session` metadata cache cap (min `4MiB`), bounding LanceDB's 1 GiB default on API and worker processes. |

**`scan_rows` behavior:**

- **Explicit values:** Compares directly against the unindexed tail regardless of `optimize_rows`. Setting `20000` restores the previous default cutoff and missing-index bound; setting it below `optimize_rows - 1` can leave small uploads unsearchable until the hourly `optimize`.
- **Fallback scans:** Unindexed rows are still scanned while a scalar filter index lags behind the FTS index, or when row counts cannot be read. When `scan_rows` is unset, queries also scan up to `20000` rows outside a skipped prefix index while the whole-word index is current.
- **Missing FTS index and pagination:** If an FTS index is missing, queries scan up to `scan_rows` (or `20000` when unset) and return `503` above that. Scan decisions are per-page, so cursors may shift if scan mode changes between pages.

#### `[search.sql]`

Configures read-only SQL queries (`POST /v1/sql`, `seshi sql`). See [search.md](search.md#sql).

| Key | Default | Description |
|---|---|---|
| `workers` | `2` (`1` on serverless laptops) | Number of `seshi sql-worker` processes. Started lazily on the first SQL query with SQLite, or sequentially at startup with LanceDB. |
| `timeout` | `"15s"` | Per-statement execution limit. On SQLite, kills and replaces the worker at timeout; on DuckDB, interrupts the query and kills the worker 5 seconds later if still running (`sql_timeout`). |
| `memory` | `"1GiB"` | In-engine memory limit per statement (SQLite `hard_heap_limit` on Linux, ignored by macOS system SQLite; DuckDB `memory_limit` with no disk spill). Exceeding returns `sql_memory`. |
| `threads` | `2` | DuckDB execution threads per worker (`backend = "lance"`; SQLite uses 1). |
| `worker_memory` | `"2GiB"` (or `queries_per_worker × memory + 512MiB` on LanceDB if higher) | Process RSS watchdog cap enforced on all platforms. Exceeding kills and replaces the worker (`sql_memory`); on LanceDB with concurrent queries per worker, interrupts the oldest statement first and kills the worker if still over cap 2 seconds later. |
| `queries_per_worker` | `1` | Concurrent statements per DuckDB worker on LanceDB (`1` to `16`; always `1` on SQLite). Total concurrent queries = `workers × queries_per_worker`; ensure host memory accommodates worst-case `workers × queries_per_worker × memory`. A worker crash fails all statements running on that worker ([search.md](search.md#several-statements-per-worker)). |
| `per_caller` | `2` | Maximum running or queued statements per caller (member, admin, service token, or each `as` owner for a service token). Excess requests return `429 sql_busy`. Override for high-concurrency clients (such as dashboards) in `callers` rather than globally. |
| `callers` | none | Per-caller `per_caller` overrides keyed by canonical owner ID (e.g., `"svc:dashboards" = 8`, lowercase for service tokens; current owner ID, not aliases, for users). Invalid owner IDs are rejected. Shared queue capacity = `max(8, 2 × max(per_caller, callers…))`. |
| `max_rows` | `1000` | Maximum rows returned per query (`1` to `1000`; callers may request fewer). Responses are also capped at `1 MB`, setting `truncated = true`. `seshi mcp`'s `sql` tool requests `200` by default ([agents.md](agents.md#sql)). |
| `extensions` | `duckdb/` beside binary | Absolute path to DuckDB extensions (`<folder>/<duckdb version>/<platform>/lance.duckdb_extension`) in the `seshi-server-sql` build ([search.md](search.md#sql-on-a-lancedb-index)). Missing extension returns `501 sql_unavailable`. |
| `storage` | none | Read-only credential for the LanceDB index passed exclusively to SQL workers (`backend = "lance"` only): keyless delegation (`impersonate_service_account` for `gs://` via IAM Credentials API, or `role = { arn = "…" }` for `s3://` via STS) or static keys (`service_account_key` for `gs://`, `access_key_id` + `secret_access_key` for `s3://`/`r2://`, `sas_token`/`account_key` for `az://`), scoped strictly to read and list on the index prefix ([search.md](search.md#sql-on-a-lancedb-index)). Required for `members = true`; without it, workers inherit the writable index credential and startup logs a warning. |
| `members` | `false` | Grants IdP-authenticated members the `sql` scope over their own and `org` sessions ([search.md](search.md#members-sql-on-lancedb)). Requires `backend = "lance"`, a bucket-backed index (not a local directory), and `search.sql.storage`; the `-sql` API server verifies at startup that the credential cannot write to the index. Rejected on SQLite (SQLite lacks a credential boundary behind the statement check). Never granted to org-key users; evaluated per request (no re-login needed). Ignored by serverless laptops. |

### `[worker]` and `[capture]`

| Key | Default | Description |
|---|---|---|
| `worker.heartbeat_interval` | `"1m"` | Interval for writing `worker/heartbeat.json`. Heartbeats older than 3 intervals are reported as `stopped`. |
| `worker.assembly_interval` | `"30s"` | Interval for checking quiet OTLP and Datadog span sessions ready to publish. |
| `worker.more_delay` | `"1s"` | Pause before re-running a job that stopped with remaining work (backfills, search catch-up, span assembly). Set `0` to re-run immediately. Never exceeds the job's interval. |
| `capture.allow_retract` | `true` | Allows uploading machines to retract sessions using their per-session secret (`X-Seshi-Retract`). When `false`, retractions return `403 retract_disabled` and only admins or a fresh owner sign-in can delete. |
| `capture.exclude` | `[]` | Organization-wide exclude list of repositories and directories never stored from any source ([below](#the-orgs-exclude-list-capture-exclude)). |
| `capture.redact_tool_calls` | `[]` | Organization-wide list of repositories and directories stored with all tool call inputs and outputs replaced by `[redacted:tool-call]` ([below](#the-orgs-tool-call-redaction-list-capture-redact_tool_calls)). |

### The org's exclude list (`[capture] exclude`)

Define one central exclude list on the server to prevent sessions from specified repositories or directories from entering Seshi across all sources and laptops without editing files on individual machines.

```toml
# /etc/seshi/seshi.toml
[capture]
exclude = ["acme/payroll", "github.com/acme/hr-*", "~/clients/**"]
```

```toml
# /etc/seshi/seshi.d/50-adx.toml (drop-in managed by external automation)
[capture]
exclude = ["acme/legal"]
```

- **Entry syntax:** Uses the same matching rules as CLI `capture.exclude` ([The CLI's config](#the-clis-config)): repositories (`owner/name`, `host/owner/name`, or remote URLs, case-insensitive) and directories (starting with `/`, `~`, a drive letter, or `\\server`), supporting `*` (single segment) and `**` (any depth). Blank entries and `#` comments are skipped. Directory patterns apply on laptops only; the server never matches directory paths.
- **Merging and env:** Entries from the main config and all `seshi.d/` drop-ins (in filename order) merge into one list. Equivalent environment variable: `SESHI_CAPTURE__EXCLUDE` (comma-separated).
- **Live reload and validation:** Updates apply immediately on reload (`POST /v1/admin/reload`, `SIGHUP`, or `watch_config`). Unmatchable entries (URLs containing credentials, repo names with spaces, or control characters) fail validation in both reloads and `seshi config check` (leaving the active list intact) with credentials masked in the error (`capture.exclude[2]: "https://***@github.com/acme/x" names a credential…`). CLI `capture.exclude` enforces the same validation. Two kinds of entry load even though they may hold a credential: a URL whose password contains a `/`, and a repository with only a user in front (`name@github.com/acme/x`). `seshi config check` warns about both in the server's lists.
- **Laptop enforcement:** Laptops fetch the list from `GET /v1/capture/rules` ([server.md](server.md#api)) and union it with their local `capture.exclude` (local config can only add exclusions). Every member's laptop can read the list, so the server masks any credential in an entry before sending it. Laptops hold uploads for a server until they have fetched that server's list ([capture.md](capture.md#the-orgs-exclude-list-on-a-laptop)).
- **Source enforcement:** Server pollers skip excluded repositories (for example, Cursor Cloud agents in excluded repos are never read; [cursor-cloud.md](cursor-cloud.md#the-orgs-exclude-list)). Adding an entry applies prospectively without deleting stored sessions; removing an entry does not retroactively upload previously skipped sessions.
- **Ingest backstop:** Any upload or source whose `repo` matches the list is rejected with `403 excluded` ([server.md](server.md#post-v1sessions)) and counted as `excluded` in source health, catching outdated laptops or older Seshi versions.

### The org's tool-call redaction list (`[capture] redact_tool_calls`)

A middle ground between full capture and exclusion: sessions in listed repositories or directories are captured, but every string in every tool call's input and output is replaced by `[redacted:tool-call]`. User prompts, assistant text and reasoning, tool names, tool call IDs, ordering, and success/failure status are preserved; source code, file contents, and command output are omitted ([capture.md](capture.md#tool-calls-redacted)).

```toml
# /etc/seshi/seshi.toml
[capture]
redact_tool_calls = ["acme/research", "github.com/acme/ml-*"]
```

```toml
# /etc/seshi/seshi.d/50-adx.toml (a single drop-in can define both lists)
[capture]
exclude = ["acme/legal"]
redact_tool_calls = ["acme/data-science"]
```

This list shares the exact merging, validation, reload, and environment variable mechanics (`SESHI_CAPTURE__REDACT_TOOL_CALLS`) of `capture.exclude`. **Exclusion takes precedence:** a repository or directory on both lists is not stored at all.

- **On laptops before upload:** Served alongside the exclude list by `GET /v1/capture/rules` and unioned with the machine's local `capture.redact_tool_calls` (which can only add entries). Tool calls are redacted before logs leave the machine, and `seshi capture status` shows the matching entry and its source ([capture.md](capture.md#tool-calls-redacted)).
- **On server sources:** Cursor Cloud runs touching any listed repository are stored with tool calls redacted ([cursor-cloud.md](cursor-cloud.md#the-orgs-tool-call-redaction-list)).
- **At ingest as a backstop:** Sessions whose `repo` matches the list have their normalized records redacted before storage or indexing (covering stale laptop caches or older clients). Already-redacted records are left unchanged, and replacements are tallied under `tool-call` in `redaction.counts`. Directory patterns apply on laptops only.

Changes apply prospectively to new writes and do not rewrite already-stored sessions.

## The CLI's config

The CLI stores user configuration at `~/.config/seshi/config.toml` (`$XDG_CONFIG_HOME/seshi/config.toml` when set, or `%APPDATA%\seshi\config.toml` on Windows), validated against `spec/cli-config.schema.json`. Inspect it with `seshi config check --cli` and `seshi config show --cli`.

```toml
server = "https://seshi.acme.internal"   # SESHI_SERVER
user = "alice@acme.com"                  # SESHI_USER: username sent with the org key
theme = "auto"                           # SESHI_THEME: auto, dark, or light
# keychain = false                       # SESHI_KEYCHAIN: true opts in to the OS keychain

[capture]
enabled = true                           # SESHI_CAPTURE__ENABLED: global capture switch
remotes = ["github.com/acme"]            # SESHI_CAPTURE__REMOTES: org allowlist of git remotes
exclude = ["acme/payments", "~/clients"] # SESHI_CAPTURE__EXCLUDE: appended to the server's exclude list
redact_tool_calls = ["acme/research"]    # SESHI_CAPTURE__REDACT_TOOL_CALLS: upload without tool payloads

[[capture.paths]]                        # Personal per-directory rules; longest match wins
path = "~/clients/acme"
capture = false

[labels]                                 # Attached when a session is first seen
"dosu.project" = { env = "DOSU_PROJECT" } # Read from agent environment; omitted if unset
team = "platform"                        # SESHI_LABELS__TEAM: fixed value

[[labels.paths]]                         # Per-directory labels; longest match wins
path = "~/code/monorepo/packages/billing"
"dosu.project" = "github.com/acme/billing"
```

### Capture rules

See [capture.md](capture.md#what-is-captured) for the full capture lifecycle:

- **`capture.enabled` and `[[capture.paths]]`:** `capture.enabled` sets the global default (`seshi capture off|on`). `[[capture.paths]]` defines per-directory overrides (`seshi capture off|on --path <dir>`), where the longest matching path wins. An external git worktree inherits `capture = false` rules from its parent checkout unless a rule inside the worktree enables capture at an equal or greater relative depth; `capture = true` rules on the checkout do not carry over to external worktrees.
- **`capture.remotes`:** Organization-level allowlist (typically deployed via managed config). When set, only sessions inside a git repository with a matching remote are captured (`github.com/acme` matches all repos under it; `*` matches one segment, `**` matches zero or more).
- **`capture.exclude`:** Machine-local exclusions unioned with the server's `[capture] exclude` ([above](#the-orgs-exclude-list-capture-exclude)). Entries match:
  - **Repositories:** `owner/name` (any host), `host/owner/name`, or full remote URLs (numeric suffixes after host are parsed as ports), matched case-insensitively against every git remote. Applies `insteadOf` rewrites from the repo git config, `~/.gitconfig`, and `~/.config/git/config` (or `GIT_CONFIG_GLOBAL`), longest prefix first (included files and system git config are not read). Entries match trailing segments (`acme/payments` matches `github.com/acme/payments` and `gitlab.example.com/acme/payments`, never `acme/payments-ui`; a bare `payments` matches repos named `payments`, not an owner). A full remote without wildcards also matches repositories beneath it (e.g., `github.com/acme`).
  - **Directories:** Paths starting with `/`, `~`, a drive letter (`C:\`), or a UNC share (`\\server`) match that directory and all descendants (`~/clients` matches `~/clients/x`, not `~/clients-old`), with symlinks resolved up to the first wildcard. External git worktrees (such as `~/.copilot/repos` created by GitHub Copilot) and submodules inherit their checkout's directory match, except repositories created with `git init --separate-git-dir`, whose worktrees match by their own path only.
  - Supports `*` (single segment), `**` (zero or more segments, so `~/work/**/secrets` matches `~/work/secrets`), blank lines, `#` comments, and comma-separated `SESHI_CAPTURE__EXCLUDE`. Run `seshi capture status` to see which rule disabled a session and whether it came from the server or local config.
- **`capture.redact_tool_calls`:** Uses the same matching syntax, wildcards, comments, and `SESHI_CAPTURE__REDACT_TOOL_CALLS` env var as `capture.exclude`, unioned with the server's list ([above](#the-orgs-tool-call-redaction-list-capture-redact_tool_calls)). Replaces all strings in tool call inputs and outputs with `[redacted:tool-call]`. Exclusion wins when a location appears on both lists. Applies across all directories a session touched and never overrides a rule disabling capture. Subagent sessions in a tool-call-redacted location are not uploaded at all because they constitute parent tool calls. `seshi capture status` reports the matched entry and source.

### Repository config (`.seshi/config.toml`)

Any repository can opt out or restrict visibility for all contributors by committing `.seshi/config.toml`:

```toml
capture = false        # Disables capture in this repo regardless of personal rules
visibility = "owner"   # Marks sessions uploaded from this repo private to their owner
```

- A repository config can only **narrow** access: `visibility = "owner"` overrides the token's default, while `visibility = "org"` is accepted syntactically but never sent (preventing an untrusted repo from overriding a private token default).
- If `.seshi/config.toml` is malformed, not a regular file (e.g., a directory or symlink to `/dev/zero`), or larger than 64 KiB, capture is disabled in that repo until fixed. Capture also enforces bounded reads on git files (worktree `.git`, `commondir`, `HEAD`, git `config`) so malicious files cannot hang hooks or status lines.
- Hooks read CLI configuration via a cache (`rules.json` in the capture directory), refreshed automatically whenever the config file or any `SESHI_*` setting changes.

### Labels

Labels are key/value strings attached to captured sessions, stored on session and trace metadata, and searchable with `seshi search --label key=value` ([search.md](search.md)). Seshi attaches no built-in semantics to them; use them to pass metadata such as project keys to downstream tools.

Every key under `[labels]` (except `paths`) and every key under `[[labels.paths]]` (except `path`) defines a label. Values may be literal strings or `{ env = "NAME" }` (read from the agent's environment; no files or shell commands). Precedence per key, highest first:

1. Matching `[[labels.paths]]` entries, longest path first (`~` expansion, whole directory names, symlink resolution). External git worktrees also inherit entries matching their checkout's corresponding directory, ordered deepest relative depth first (worktree wins ties).
2. `[labels]` in CLI config.
3. `[labels]` in the repository's committed `.seshi/config.toml` (plain strings only; environment references are ignored so cloned repos cannot read local env vars, and non-string values are skipped without disabling capture).

An unset or empty `{ env = "NAME" }` falls through to the next layer down.

- **Constraints:** Keys must match `[a-z0-9][a-z0-9._-]{0,63}`, values must be 1–512 characters (non-empty), and sessions may have at most 32 labels (lowest-precedence labels are dropped past 32). Invalid entries are flagged by `seshi config check --cli` and `seshi doctor`, while hooks skip invalid labels, log why, and fall through to the next layer.
- **Redaction and resolution:** Label values are redacted by the server using session redaction rules. Labels are resolved once when a session is first seen ([capture.md](capture.md#labels)). Environment overrides use `SESHI_LABELS__<KEY>` (lowercased keys without `.`, e.g., `SESHI_LABELS__TEAM=platform`).

```toml
# Committed .seshi/config.toml (lowest precedence; plain strings only)
[labels]
"dosu.project" = "github.com/acme/monorepo"
```

#### Non-setting `SESHI_*` variables

Both the server and CLI config loaders skip internal runtime variables rather than treating them as unknown settings:

- `SESHI_SESSION_ID`, `SESHI_AGENT`, `SESHI_NO_UPLOADER`: Capture runtime variables (Claude Code sets the first two for commands in captured sessions so `/session-capture` can identify the active session).
- `SESHI_CONFIG`, `SESHI_MANAGED_CONFIG`, `SESHI_NO_SYSTEM_CONFIG` (`=1` skips `/etc/seshi/seshi.toml`, used by `seshi local`), `SESHI_LOCAL_DIR`, `SESHI_LOCAL_INSTANCE`.
- `SESHI_TOKEN`: Ignored by the CLI for remote servers (which require stored login credentials, except `seshi mcp`) and honored only when `SESHI_SERVER` points to a matching loopback URL (configured via `eval "$(seshi local env)"`).

### Managed configuration (fleet rollout)

IT administrators can deploy organization-wide CLI defaults via a managed config file in an admin-writable path:

- **macOS:** `/Library/Application Support/seshi/managed.toml`
- **Linux:** `/etc/seshi/managed.toml`
- **Windows:** `%ProgramData%\seshi\managed.toml`
- **Testing override:** `SESHI_MANAGED_CONFIG`

**Merge behavior with the user's `config.toml`:**

- **Managed wins:** `server`, `[serverless]`, `capture.remotes`.
- **Merged (appended):** `capture.exclude`, `capture.redact_tool_calls`, `[[capture.paths]]`, `[[labels.paths]]`.
- **Default (user can override):** All other settings. (`SESHI_*` env vars and `--set` flags still override both.)
- **Managed-only:** `[managed]` (configures which agents are enabled and whether the uploader runs as a background service). For servers without an IdP, place the org key in an adjacent `org-key` file.

On macOS and Linux, Seshi loads `managed.toml` only when owned by `root` (or the current user) and not writable by group or others, aborting with an error if the file exists but cannot be read. On Windows, Seshi does not check ACLs at read time; `seshi managed install` configures the directory as Administrators-owned and read-only for standard users. See [fleet.md](fleet.md).

### Credential storage

`seshi login --server <url>` writes `server` (and `--user` writes `user`) to `config.toml` while preserving all other entries. Secrets are stored in a separate **plaintext** `credentials.json` beside `config.toml` by default, written with mode `0600` (owner read/write; on Windows, user-profile permissions apply). Protect backups accordingly. Keep `logins.json` private as well: the [login metadata](cli.md#signing-in) can include an IdP's client secret. Seshi withholds tool results that read either file under the `seshi` folder when redacting transcripts.

- **OS keychain opt-in:** Set `keychain = true` in `config.toml` or `SESHI_KEYCHAIN=true` to use the OS keychain instead, with `credentials.json` as fallback when the keychain cannot store a secret. Enabling it does not move existing file credentials into the keychain: sign in or set the key again to store it there. An existing file value takes precedence over a stale keychain copy. Renewing a sign-in with the keychain enabled can store the new session and refresh tokens there; returning to the default moves those tokens back to the file without replacing the device token. On macOS, each ad-hoc signed release can prompt again for each item; a running uploader caches reads for up to 15 minutes or until `logins.json` changes.
- **Upgrading from keychain storage:** When `keychain` is unset, the CLI or uploader tries once to migrate each old keychain login—including split logins where only some secrets were in the keychain and a recorded session or device token is missing from the file. Bucket and review keys have no login record, so Seshi checks for each by name when first needed. macOS may prompt for access during migration. Seshi waits up to 3 seconds for keychain operations per account opening, keeps existing file values, and removes only entries it copied after syncing the credentials file, any updated login metadata, and their parent directory to disk (keeping originals if durability cannot be confirmed).
- **Disabling keychain access completely:** Set explicit `keychain = false` or `SESHI_KEYCHAIN=false` on headless machines or CI runners to skip even this migration check. With keychain access disabled, `seshi logout` removes the login and its file credentials, cannot delete old keychain entries, and warns on stderr when entries may remain; log out with `SESHI_KEYCHAIN=true` before switching if you want Seshi to remove them without migrating.
- **Recovery:** If reading a keychain entry is denied or times out, Seshi warns once and leaves the originals in place (if the uploader ran first, check its log). Run `seshi login`, `seshi init --serverless`, or `seshi review key set <provider>` again, or unlock the keychain and remove `keychain-migration.json` beside `config.toml` to retry pending moves (`keychain-migration.json` records attempts, not credentials). Keep `keychain-slots.json`: it maps names to new keychain entries so a delayed deletion cannot remove a replacement. If cleanup failed, inspect the `seshi` service in the OS keychain and remove only obsolete entries.

### Serverless mode

Instead of setting `server`, configure `[serverless]` so the CLI runs the pipeline locally and writes directly to a shared bucket ([serverless.md](serverless.md)). Run `seshi init --serverless` to generate these sections. Set either `server` or `[serverless]`, not both.

```toml
[serverless]
url = "s3://acme-seshi/seshi"          # SESHI_SERVERLESS__URL
region = "us-east-1"
owner = "alice"                        # SESHI_SERVERLESS__OWNER

[search]
enabled = true
scope = "visible"
```

#### `[serverless]`

| Key | Default | Description |
|---|---|---|
| `url` | none | Bucket and prefix (`s3://`, `r2://`, `az://`, `gs://`, or `file:///path`). Required unless `config` points to a server config with `[store]`; if both are set, `url` wins. |
| `region` | none | AWS region for `s3://`. Falls back to `AWS_REGION`. |
| `endpoint` | none | Custom endpoint for S3-compatible stores. Falls back to `S3_ENDPOINT`. |
| `account_id` | none | Cloudflare account ID for `r2://`. Falls back to `R2_ACCOUNT_ID`. |
| `account_name` | none | Azure storage account for `az://`. Falls back to `AZURE_STORAGE_ACCOUNT`. |
| `owner` | `user`, else OS username | Owner directory (`owners/<owner>/`). Lowercased; names that cannot be used as directory names are hashed to `h-…`. Printed by `seshi whoami`. |
| `config` | none | Path to a local server config (`seshi.toml`; supports `~`) layered over the bucket's shared `config/seshi.toml`. If it defines `[store].credentials`, those credentials are used for bucket access. |

Bucket keys are stored with the [CLI credentials](#credential-storage) (`credentials.json` by default, or the OS keychain if enabled) by `seshi init --serverless`; if absent, standard provider environment variables (`AWS_*`, `S3_*`, `R2_*`, `AZURE_STORAGE_*`, or GCP ADC) apply ([serverless.md](serverless.md#credentials)).

Server settings in serverless mode merge in ascending order: built-in defaults < bucket `config/seshi.toml` < local `serverless.config` < `SESHI_*` env < `--set`. `[[sources]]` (including OTLP), `[auth]`, `[server]`, and `[worker]` are ignored in all layers.

#### `[search]` (serverless mode)

| Key | Default | Description |
|---|---|---|
| `enabled` | shared config's `search.enabled` | Enables a local SQLite search index on this machine (`seshi init --serverless` copies the shared config value). |
| `scope` | `"visible"` | Controls which sessions are indexed locally: `"mine"` (your sessions only; auto-selected by `seshi init --serverless` if bucket permissions restrict listing to your folder), `"visible"` (your sessions plus team `org` sessions), or `"all"` (every session the bucket key can read). Changing `scope` (or changing `owner` when `scope` is `"mine"` or `"visible"`) rebuilds the index. |

To include other owners' private sessions in `seshi search`, `seshi sql`, `seshi sessions recent`, or MCP `search`/`sql` tools, set `scope = "all"` and pass `--include-private` (rejected at `"visible"` or `"mine"`). Direct bucket commands (`seshi sessions ls`, `seshi sessions read`) accept `--include-private` at any scope.

#### Legacy `[local]` compatibility

`[local]` is the deprecated name for `[serverless]` and is still accepted: `local.config` (`SESHI_LOCAL__CONFIG`) points to a server config with `[store]`, and `local.owner` (`SESHI_LOCAL__OWNER`) maps to `serverless.owner`. `seshi config check --cli` prints the migrated `[serverless]` block. Set only one of `[local]` or `[serverless]`; `seshi init --serverless` migrates `[local]` automatically.

```toml
[local]
config = "~/.config/seshi/seshi.toml"    # Names the bucket and its credentials
owner = "alice"
```
