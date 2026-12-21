# Server

`seshi serve` runs the Seshi server as a single process backed by one configuration and one object-storage bucket. Uploaders and other clients submit transcripts over HTTP, while the background worker polls configured external sources (OTLP spans, Datadog, or an S3 bucket).

Every session passes through the same in-memory pipeline before anything is persisted:

1. Normalize the transcript to `trajectory-v1`.
2. Redact secrets and sensitive tool output.
3. Filter out trivial sessions and compute what is new since the last upload.
4. Run model review if a review policy applies.
5. Write the trace to the bucket using the [storage layout](../spec/layout.md).

Raw transcripts are never stored; the redacted trace is the only copy written to object storage. Because the server is purely a writer, any tool that understands the storage layout can read the bucket directly without depending on `seshi serve`.

```
capture uploader, seshi upload, any client ──POST /v1/sessions──▶ seshi serve
OTLP exporters ──POST /otlp/v1/traces──▶       normalize · redact · filter · review · write
worker: Datadog, S3 sources ──poll──▶                              │
                                                                   ▼
                                                  the bucket (s3:// r2:// az:// gs:// file://)
                                                                   ▲
                                      readers: the API with a service token, or changes/
```

> [!NOTE]
> **Serverless alternative:** Running a server is optional. In [serverless mode](serverless.md), each laptop's CLI executes the same pipeline in-process and writes directly to its owner directory in a shared bucket. Deploy `seshi serve` when laptops must not hold bucket credentials, when redaction must be server-enforced, or when you need server-only capabilities: external sources, OTLP ingestion, IdP sign-in, enforced owner-only sessions, and a shared search index.

Every caller resolves to an **owner ID**: the username stated by an org-key caller, the IdP subject or email of a signed-in user, `svc:<source-id>` for a service account, or the name of a static token. Sessions are stored under `owners/<owner>/`, and read access is governed by session visibility (see [Who sees what](#who-sees-what)).

Internally, the server composes an `Instance` (`packages/ts/instance/`) containing the storage client, identity and access layer (`packages/ts/auth/`), ingestion pipeline (`packages/ts/pipeline/`), and background jobs, exposed through HTTP routes (`packages/ts/api/`). The TypeScript SDK [`@dosu/seshi-client`](client.md) implements the client side of this API.

## Running it

Install `seshi` ([install.md](install.md)), initialize a configuration and initial credentials, validate the configuration, and start the server:

```sh
# Creates ./seshi.toml pointing at the bucket (also supports r2://bucket/prefix or file:///var/lib/seshi),
# prints the initial admin token and org key once, and displays next steps.
seshi admin init --store s3://acme-sessions/seshi --region us-east-1

# Validates all settings and reports every issue along with each value's source.
seshi config check --config seshi.toml

# Starts the server on http://localhost:7200.
seshi serve
```

If you already have a configuration file, run `seshi admin init --config seshi.toml` instead. Running `seshi admin init` without a configuration file or `--store` returns an error and exits.

### Configuration loading

`seshi serve` resolves configuration in ascending precedence (flags override environment variables, which override the TOML file):

1. **TOML file:** `--config <file>`, then `SESHI_CONFIG`, then `./seshi.toml` (auto-loaded by `seshi serve` only; all other commands require `--config` or `SESHI_CONFIG`), then `/etc/seshi/seshi.toml`.
2. **Environment variables:** `SESHI_*` variables.
3. **CLI flags:** `--listen`, `--roles`, and `--set`.

See [`seshi.example.toml`](../seshi.example.toml) for a commented template and [config.md](config.md) for the complete reference.

The compiled `seshi` binary does not read `.env` or `bunfig.toml`. When running from a source checkout, `bun start` loads `.env` via Bun (copy [`.env.example`](../.env.example)), and `docker compose up -d` builds the image from the checkout and passes `.env` into the container. To run a released container image, use the Docker Compose kit described in [Deploying](#deploying).

### Startup checks and TLS

At startup, the server writes the layout marker and a probe object to verify bucket access immediately rather than failing on the first session upload. If the bucket's marker indicates serverless mode, the server still starts, logs a warning, and `seshi workers status` reports that laptops may still be writing directly to the bucket. Once all laptops have migrated to the server, run `seshi admin mode server` ([serverless.md](serverless.md#switching-modes)).

> [!WARNING]
> **Terminate TLS in front of `seshi serve`.** Transcripts arrive unredacted over HTTP and are redacted on the server. Always place a TLS-terminating reverse proxy, load balancer, or managed ingress (such as Cloud Run) in front of the server.

### Essential settings

The table below lists the settings most deployments require. See [config.md](config.md) for all options.

| Setting | Environment variable | Purpose |
|---|---|---|
| `auth.tokens.<name>` | `SESHI_AUTH__TOKENS__<NAME>` | Static tokens for single-user setups and development (`16+` characters, e.g., `openssl rand -hex 24`). Each token has full permissions for its owner. For teams, use `seshi admin init` with the org key or an IdP. |
| `auth.oidc.*`, `auth.session_keys.*` | `SESHI_AUTH__OIDC__ISSUER`, `…__CLIENT_ID`, `SESHI_AUTH__SESSION_KEYS__K1` | IdP sign-in (including Google Workspace) and signing keys for session tokens (`32+` characters). |
| `auth.github.*` | `SESHI_AUTH__GITHUB__CLIENT_ID`, `…__CLIENT_SECRET`, `…__ORGS` | GitHub OAuth sign-in for teams without an OIDC IdP ([Sign-in without Okta or Entra: Google or GitHub](#sign-in-without-okta-or-entra-google-or-github)). |
| `auth.org_key.enabled` | `SESHI_AUTH__ORG_KEY__ENABLED` | Defaults to `true`. Allows members with the org key to upload as the username provided in `X-Seshi-User`. |
| `store.url` | `SESHI_STORE__URL` | Required. Bucket location: `s3://bucket/prefix`, `r2://bucket/prefix`, `az://container/prefix`, `gs://bucket/prefix`, or `file:///path`. |
| `store.credentials.*`, `store.region`, `store.endpoint`, `store.account_id`, `store.account_name` | `SESHI_STORE__CREDENTIALS__ACCESS_KEY_ID`, `SESHI_STORE__ACCOUNT_NAME`, … | Bucket credentials and connection details. When omitted, falls back to standard provider mechanisms: `AWS_*`/`S3_*` (`R2_*` for `r2://`) and ECS task roles, EKS Pod Identity, or EC2 instance profiles for `s3://`; `AZURE_STORAGE_*` and workload identity for `az://` ([config.md](config-store.md#azure-blob-storage-az)); Application Default Credentials for `gs://` ([config.md](config-store.md#google-cloud-storage-gs)). |
| `redaction.packs` | `SESHI_REDACTION__PACKS` | Custom redaction rule packs (TOML packs or JSON rule files) layered on top of the built-in pack ([redaction.md](redaction.md)). Startup fails if a pack is invalid or fails its self-tests. |
| `store.deployment_id`, `store.org` | `SESHI_STORE__DEPLOYMENT_ID`, `SESHI_STORE__ORG` | Recorded in `seshi.json` at the bucket root. The server refuses to start against a bucket marked for a different deployment or organization ([layout.md](../spec/layout.md)). |
| `server.listen` | `SESHI_SERVER__LISTEN` | Listen address. Defaults to `:7200` (CLI flag: `--listen`). |

> [!NOTE]
> `seshi serve` does not read the `PORT` environment variable. Use `SESHI_SERVER__LISTEN` or `--listen` instead.

## Roles and background work

`seshi serve` supports two roles, configured via `--roles` or `server.roles`:

- **`api`**: Serves the HTTP API. Scale horizontally to any number of instances.
- **`worker`**: Executes background jobs. Run **exactly one** worker instance.

By default, both roles run in the same process, which suits single-container deployments. A worker-only instance serves only `/healthz` and `/readyz`. If a second worker starts accidentally, it does not corrupt data (checkpoints use `If-Match` conditional writes so losing runs are discarded and duplicate submissions are deduplicated), and `seshi workers status` flags the duplicate worker.

### Worker jobs

| Job | Schedule | Behavior |
|---|---|---|
| `heartbeat` | `worker.heartbeat_interval` (`1m`) | Writes `worker/heartbeat.json` with the active worker identity, start time, and each job's last run and error. |
| `retention` | `6h` | Prunes drop records, failure records, and source health daily counters older than `[records]` retention settings. |
| `source:<id>` | Source's `interval` | Polls an external source from its checkpoint: Datadog LLM Observability (`type = "datadog"`, [datadog.md](datadog.md)), an object-storage bucket (`type = "s3"`, [s3-sync.md](s3-sync.md)), Cursor Cloud Agents (`type = "cursor-cloud"`, [cursor-cloud.md](cursor-cloud.md)), or Devin's ACP endpoint (`type = "devin-cloud"`, [devin-cloud.md](devin-cloud.md)). |
| `assembler` | `worker.assembly_interval` (`30s`) | Publishes OTLP and Datadog sessions whose spans have been quiet for the source's `quiet_period` (based on pending markers). Backlog equals the count of waiting sessions. |
| `sweep` | `1d` and worker startup | Deletes trace objects older than 1 hour that no session metadata references (leftovers from interrupted redaction backfills, replacements, or publishes; [redaction.md](redaction.md#trying-and-applying-rules)). |

### Search index job

| Job | Schedule | Behavior |
|---|---|---|
| `search-index` | `search.interval` (`15s`) | Reads every owner's change feed into the search index ([search.md](search.md#how-the-index-works)) and maintains the change-feed mirror backing `GET /v1/changes/all`. Runs on **every `api` instance** with SQLite, or on the **`worker` only** with `search.backend = "lance"` ([search.md](search.md#a-shared-index-lancedb)). |

### Scheduling, retries, and cron mode

- **Pacing backfills:** When a job stops with remaining work (such as a source backfill page or the indexer's per-pass budget), it schedules its next run after `worker.more_delay` (`1s`).
- **Error backoff:** Failed runs retry after 5 seconds, doubling on consecutive failures up to the job's normal interval.
- **At-least-once safety:** If a polled envelope fails transiently (for example, a bucket error), the checkpoint does not advance past it, so the next poll retries it. If the assembler fails to publish a session, its pending marker is preserved for retry.

If you deploy without a persistent worker process, run each job on a cron schedule:

- `seshi sync run <id>`: Poll a configured source once.
- `seshi sync assemble`: Publish OTLP and Datadog sessions that have gone quiet. (Without this, spans are stored but never published as sessions.)
- `seshi sync prune`: Prune drop and failure records past retention.
- `seshi redact sweep`: Delete orphaned trace objects from interrupted writes. (Readers never see them, but they remain in storage until swept.)
- `seshi sync search`: Required when `search.backend = "lance"` to update the shared search index. (A large initial build spans multiple runs.)

### Operational CLI commands

Run these commands where the server configuration and bucket credentials are available:

- **`seshi workers status [--json]`**: Reports worker state (`running`, `stopped`, `never`, or `several`), each job's last run (including metrics such as sweep's `deleted` count), last error, backlog, and source drop/failure counts. With `--server`, also reports the API process's SQL worker pool (`started`, `busy`, `queued`, and `restarted`; empty before the first query). Exits `8` if attention is required. Admins can query the same data via `GET /v1/admin/jobs`.
- **`seshi sync run <id>` / `assemble` / `prune` / `status [<id>]` / `failed <id>` / `dropped <id>`**: Manually trigger jobs or inspect checkpoints, record counts, health metrics, and drop/failure reasons (never transcript content).
- **`seshi reprocess --source <id> [--since <time>] [--run]`**: Rewinds a polled source so its sessions are re-ingested while still available upstream. Uploaded sessions are not polled and the server retains no raw logs; uploaders must resend them with `rebuild`.

From an admin workstation signed in with `seshi login`, `seshi workers status` and `seshi sync status|failed|dropped` query `/v1/admin/jobs` and `/v1/admin/sources` remotely (pass `--server <url>`, or rely on the CLI config's `server` when no server config is present). `sync run` and `reprocess` must run where the server configuration resides. See [cli.md](cli.md) for full CLI flags and exit codes.

### Checking the bucket

`seshi store check [--owner <id>]… [--json]` audits an entire bucket (using the server configuration or the CLI's serverless bucket) against the invariants in [spec/layout.md](../spec/layout.md).

**Checks performed:**

- Missing or foreign layout marker (`seshi.json`).
- Metadata that fails to parse, fails schema validation, or does not match its own key.
- Missing head or listed trace objects, or objects whose records do not hash to their key.
- Broken continuation chains from `dropped_prefix` to `normalized`.
- Stubs containing traces or dropped content, or deleted sessions with remaining readable data.
- Malformed change-entry keys, entries for nonexistent sessions, or missing entries for recorded session changes.
- Span records referencing unstored messages.
- Unparseable token records (secret values are never inspected or printed).

Each finding is reported as either `error` or `warn`. Warnings represent transient states permitted by the protocol: unreferenced trace objects older than 1 hour (cleaned by the daily sweep), change entries left by writes that failed between the entry and metadata pointer (decision 7 of 18), records absent from traces without an associated drop, and sessions missing a recorded normalizer version (which count as stale).

> [!TIP]
> `seshi store check` is strictly read-only (`list`, `get`, and `stat`; `s3:ListBucket` and `s3:GetObject` are sufficient). It is safe to run against live buckets from cron, CI after upgrades, post-restore checks, or before trusting a bucket touched by another writer.

The command exits `0` when there are no errors and `8` if any error is found. Because it reads every metadata object, change entry, span record, and trace object, runtime scales with bucket size; use `--owner` to narrow the scan. The same verification is exported programmatically as `checkStore` in `@seshi/store`.

## Sources

A **source** is any ingestion path other than `POST /v1/sessions` (which uses the source ID `upload`). Each `[[sources]]` entry defines an ID, a service account (`svc:<id>`), default visibility, a checkpoint, and health counters ([config.md](config-sources.md)).

| `type` | Ingestion method | Guide |
|---|---|---|
| `otlp` | **Push:** OpenTelemetry GenAI spans via `POST /otlp/v1/traces` and Claude Code and Devin CLI events via `POST /otlp/v1/logs` (Claude Console destination, Claude Code, or any OTLP/HTTP exporter), assembled into sessions. | [otlp.md](otlp.md) |
| `datadog` | **Poll:** Datadog LLM Observability Export API for turns published by Datadog Trajectory. | [datadog.md](datadog.md) |
| `s3` | **Poll:** Transcripts written to a bucket by external systems (evaluation harnesses, ATIF exports, sandboxes). | [s3-sync.md](s3-sync.md) |
| `cursor-cloud` | **Poll:** Cursor Cloud Agents API for each Cursor Cloud agent run. | [cursor-cloud.md](cursor-cloud.md) |
| `devin-cloud` | **Poll:** Devin's ACP endpoint for each Devin Cloud session a member started. | [devin-cloud.md](devin-cloud.md) |

You can add, modify, or remove sources without restarting `seshi serve`. Edit the configuration file or a drop-in under `seshi.d/` and trigger a reload with `SIGHUP` or `POST /v1/admin/reload` ([config.md](config.md#reloading)). Unchanged sources continue running and retain their checkpoints.

### Source labels

Every source supports a `labels` table attached to all sessions it stores, regardless of source type (for example, identifying which team member owns a Cursor Cloud API key):

```toml
[[sources]]
id = "cursor-alice"
type = "cursor-cloud"
api_key = { env = "CURSOR_API_KEY_ALICE" }
labels = { "dosu.member" = "alice" }
```

Source labels take precedence over labels present in the ingested data and follow the standard validation and redaction rules ([Labels](#labels)). Changes to a source's `labels` apply only to sessions stored afterward; existing sessions keep the labels they were first stored with.

## Deploying

See [deploy/README.md](../deploy/README.md) for a comparison of deployment topologies (serverless, AWS Fargate, EKS, Kubernetes, single VM, Render) and links to OpenTofu modules, the Helm chart, and the Docker Compose kit.

### Container images

Every release publishes two container images built from `apps/seshi/Dockerfile` (`docker build -f apps/seshi/Dockerfile .` from the repository root):

- **`ghcr.io/dosu-ai/seshi:<version>`**: Slim Debian base with the compiled server binary (`bun run build --server`, `apps/seshi/src/main-server.ts`), including the LanceDB search backend. Release images package the prebuilt Linux binaries attached to GitHub Releases (`seshi-server-linux-*`, `--build-arg BINARY=prebuilt`), while local builds compile from source.
- **`ghcr.io/dosu-ai/seshi:<version>-sql`**: Adds DuckDB and its `lance` extension for SQL queries over a LanceDB index ([search.md](search.md#sql-on-a-lancedb-index)). Because DuckDB adds ~400 MB, it is excluded from the default image (build locally with `--build-arg VARIANT=sql`).

The image entry point is `seshi` with default command `serve`, listening on `server.listen` (`:7200`). Outside containers, install the server binary ([install.md](install.md)) and run `seshi serve`.

### Health checks and readiness probes

- **Liveness (`/healthz`):** Always point liveness probes at `/healthz` (the container image's built-in health check runs `seshi healthcheck`). A failing `/readyz` check is never a reason to restart a container.
- **Readiness (`/readyz`):** Returns `503` until an API instance's search index has caught up at least once, or whenever the index is unreadable.

While an instance builds its index, incoming search requests wait up to `search.ready_wait` (default `30s`, max `1m`) before returning `503 index_building`. Once 16 requests are waiting, additional requests receive `503 index_building` immediately ([search.md](search.md#how-the-index-works)).

Choose your load balancer readiness endpoint based on replica count:

- **Multiple API instances:** Probe `/readyz`. With SQLite, each instance builds its own index at startup, so `/readyz` keeps traffic on ready instances. If all instances rebuild simultaneously (initial deployment or full restart), none remain in rotation and uploads are rejected until at least one instance becomes ready.
- **Single instance (combined roles or single API replica):** Probe `/healthz`. Using `/readyz` would take the sole instance out of rotation during index builds, whereas `/healthz` keeps uploads flowing while search requests wait for the index.

### Graceful shutdown, scaling, and timeouts

- **Graceful shutdown:** On `SIGTERM`, an API instance stops accepting new connections, allows in-flight requests up to `server.shutdown_grace` (`5s`) to complete, closes remaining open connections, and takes up to `10s` to stop background jobs and close the index. Set your platform's termination grace period (such as Kubernetes `terminationGracePeriodSeconds`) higher than both combined. A second `SIGTERM` exits immediately.
- **Stateless architecture:** Aside from `file://` storage, `seshi serve` requires no database, no persistent volumes, and no external state outside the bucket: only environment variables or a mounted `/etc/seshi/seshi.toml`.
- **Scaling:** Scale `api` instances horizontally. Run exactly one `worker` instance with a minimum replica count of 1 (do not scale to zero), or schedule its jobs via cron (`seshi sync run <id>`, `seshi sync assemble`, `seshi sync prune`, `seshi redact sweep`, and `seshi sync search` for a shared index).
- **Request timeouts:** Set load balancer and proxy request timeouts to at least **120 seconds** to accommodate normalization and verification of large transcripts. On the `-sql` image, `POST /v1/sql` can take ~80 seconds during cold DuckDB worker startup under default settings, and longer when queued behind busy workers ([search.md](search.md#sql-on-a-lancedb-index)).
- **Payload size limits:** Platforms that cap HTTP request sizes (such as Cloud Run's 32 MiB HTTP/1 limit) work reliably when clients send `Content-Encoding: gzip`, which every route accepts.

### Single host and Kubernetes

- **Docker Compose (single host):** Use [`deploy/compose/`](../deploy/compose/README.md) to run a release-pinned image with a volume-backed file store, an optional bundled S3-compatible bucket (RustFS), and an optional Caddy reverse proxy with automatic HTTPS. The container runs as UID `1000` with a read-only root filesystem, writing only to `/data`, `/tmp` (`noexec`), and `/var/tmp/seshi` (`TMPDIR`, `exec` for native addons).
- **Kubernetes:** Install the Helm chart `oci://ghcr.io/dosu-ai/charts/seshi`. See the [Helm chart README](../deploy/helm/seshi/README.md) for installation instructions.

### Cloud object storage

Seshi supports each major cloud provider's native object-storage API directly without requiring an S3 gateway:

| Cloud | `store.url` | Credential options |
|---|---|---|
| AWS | `s3://bucket/prefix` (with `store.region`) | ECS task role (Fargate or EC2), EKS Pod Identity, or EC2 instance profile (IMDSv2). Seshi requests and renews temporary role credentials automatically ([config.md](config-store.md#amazon-s3-s3)). Also supports `store.credentials` or `AWS_*` variables. |
| Google Cloud | `gs://bucket/prefix` | GKE Workload Identity (Kubernetes service account bound to a Google service account with **Storage Object User** on the bucket), `store.credentials.service_account_key`, or `GOOGLE_APPLICATION_CREDENTIALS` ([config.md](config-store.md#google-cloud-storage-gs)). |
| Azure | `az://container/prefix` (with `store.account_name`) | AKS Workload Identity (`AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, `AZURE_TENANT_ID` bound to a managed identity with **Storage Blob Data Contributor** on the container), or `store.credentials.account_key` / `sas_token` ([config.md](config-store.md#azure-blob-storage-az)). |

**Using an EC2 instance profile (Docker or self-managed Kubernetes on EC2):**

1. Attach an IAM instance profile with the IAM identity policy in [config.md](config-store.md#amazon-s3-s3) (no static keys needed).
2. Set `HttpPutResponseHopLimit = 2` (or higher) on the EC2 instance metadata options so containers or pods can reach IMDSv2 (`169.254.169.254`):
   ```sh
   aws ec2 modify-instance-metadata-options --instance-id i-... --http-put-response-hop-limit 2
   ```
   For Auto Scaling groups or Kubernetes node groups, set `MetadataOptions.HttpPutResponseHopLimit = 2` in the EC2 launch template so new nodes keep the setting.
3. Configure `store.url` and `store.region` without `[store.credentials]` or `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (and allow egress to `169.254.169.254/32` TCP `80` if your cluster restricts egress with `NetworkPolicy`).
4. Run `seshi doctor --config seshi.toml` to verify bucket access and confirm `Store credentials` reports `EC2 instance role (IMDSv2)` and your region.

> [!IMPORTANT]
> Do not use Google Cloud Storage's S3-compatible XML API (`s3://` with `storage.googleapis.com`). GCS's XML API supports `If-Match` and `If-None-Match` only on reads, so it cannot enforce Seshi's conditional write invariants. Always use `gs://`.

**Local emulators for testing:**

- **Azure (Azurite):** Start Azurite with `docker run -p 10000:10000 mcr.microsoft.com/azure-storage/azurite azurite-blob --blobHost 0.0.0.0`, create a container, and set `store.endpoint = "http://127.0.0.1:10000/devstoreaccount1"`, `store.account_name = "devstoreaccount1"`, and Azurite's documented account key in `AZURE_STORAGE_KEY`.
- **Google Cloud (`fake-gcs-server`):** Start the emulator with `docker run -p 4443:4443 fsouza/fake-gcs-server -scheme http -port 4443`, create a bucket, and set `STORAGE_EMULATOR_HOST=http://127.0.0.1:4443`. `fake-gcs-server` ignores generation preconditions on deletes, so storage tests report conditional deletes as unsupported.

## Setting up who may call it

Run `seshi admin init` once from a machine with access to the server configuration and bucket credentials. It writes directly to the bucket, prints the initial admin token and (when `auth.org_key.enabled = true`) the org key once each, and outputs the setup commands for starting the server, admin sign-in (`seshi login --token -`), and member onboarding (`seshi login --key -` and `seshi capture install`).

**Common `admin init` flags:**

- `--store <url>` (with `--region`): Generates a starter config at `--config` or `./seshi.toml` before initializing credentials. Refuses to overwrite an existing file.
- `--force`: Creates an additional admin token on an already-initialized bucket (re-running `admin init` without flags fails).
- `--rotate-org-key`: Revokes the current org key and generates a replacement.
- `--secrets-to <url>`: Writes generated tokens to a secret destination instead of stdout, which is useful on platforms that capture command output in logs (such as one-off ECS tasks or Render jobs). Writes a single JSON object (`admin_token`, `admin_id`, `admin_owner`, `org_key`, `org_key_id`) merged into any existing secret content (so `--rotate-org-key` preserves `admin_token`). Supported targets:
  - `file:///path` (created with mode `0600`)
  - `aws-sm://<secret name or ARN>[?region=r]` (AWS Secrets Manager; the secret must already exist, and the caller needs `secretsmanager:GetSecretValue` and `secretsmanager:PutSecretValue`)
  The destination is validated before any tokens are generated.

After initialization, manage tokens via `seshi tokens` ([cli.md](cli.md)) or `/v1/tokens`. To onboard teammates, run `seshi invite alice` to generate a single-use link and one-line install command ([cli.md](cli.md#joining-with-an-invite)). Without an IdP, invites issue each member a dedicated revocable token bound to the specified owner ID rather than sharing an org key; once everyone has joined, disable the org key with `auth.org_key.enabled = false`. Members can also sign in directly via `seshi login --key` or through an IdP ([cli.md](cli.md#signing-in)).

### Credential types

| Credential | Holder | Capabilities |
|---|---|---|
| Org key (no IdP) | Member CLI and uploader (sent with `X-Seshi-User: <username>`) | Writes as the stated username (lowercased; owner basis `claimed`); reads and searches org-wide. Cannot delete. Cannot write to, replace, or change visibility of a verified owner's session. Replaces its own sessions only when presenting the session's retraction secret. |
| IdP ID token or GitHub token | CLI, briefly (GitHub token is retained for renewal) | Valid only for `POST /v1/auth/exchange` and redeeming invites. |
| Invite | Unauthenticated new member | Valid once for `POST /v1/auth/invites/redeem`. Expires after 7 days by default (max 30). Without an IdP or GitHub, binds to the specified owner and issues a non-expiring device token with `sessions:read` and `search`. With an IdP or GitHub, signs in normally; if the invite specifies an owner or email, only that user can redeem it. |
| Session token | CLI after sign-in | Reads and searches sessions; deletes the user's own sessions within 10 minutes of issuance. Valid for 1 hour; statelessly signed rather than stored. Admin session tokens (from IdP `admin_group`, GitHub `admin_team`, or `admins` email list) have full permissions. |
| Device token | Uploader on a laptop | Writes the owner's sessions; reads, lists, exports, searches (including private sessions), and changes visibility (`seshi share`) for the owner's sessions only. Lacks `sessions:read` and `search`, so it cannot read any other user's sessions (even `org` ones). Valid for 90 days; renewed by signing in again from that machine. |
| Admin token | Administrators | Full permissions, including deletes and token management. |
| Service token | Readers or OTLP destinations | Reads and searches org-wide (plus `sql` when created with `--scope sql`), or writes as `svc:<source-id>` (reading only what it wrote). Cannot change session visibility (governed by the source's `visibility`). |
| Static token | Server configuration | Full permissions for a single owner. |

### Token format and revocation

Every Seshi token uses the format `seshi_<id>_<secret>`, is stored as a hash at `tokens/<id>.json`, and is cached in memory by the server for 30 seconds. Revoking a token takes effect immediately on the instance handling the request and within 30 seconds on all other instances.

`POST /v1/tokens/revoke` with `{ "owner": "<id>" }` revokes all active tokens for a user while preserving their stored sessions. Without an IdP, members onboarded via invites can be revoked individually; if the org key is in use, revoking access requires rotating the org key and redistributing it to all members.

### Sign-in without Okta or Entra: Google or GitHub

Without an IdP, teams fall back to the shared org key, where any holder can claim any username and `owner` visibility provides no privacy. Teams using Google Workspace or a GitHub organization can configure sign-in using their Workspace domain or GitHub organization as the team boundary.

Both options require a signing key in `auth.session_keys` (`openssl rand -hex 32`). Configure either `auth.oidc` or `auth.github` (not both). Once all members have signed in, set `auth.org_key.enabled = false`.

#### Google Workspace

In the Google Cloud Console under **APIs & Services > Credentials**, create an OAuth client ID of type **TVs and Limited Input devices**. `seshi login` uses the OAuth device flow, which Google permits only for that client type. (A **Desktop app** client works only if users pass `seshi login --browser` every time.) Google requires a client secret even for installed clients and does not treat it as confidential; the server returns it to the CLI during login.

```toml
[auth.oidc]
issuer = "https://accounts.google.com"
client_id = "1234-abc.apps.googleusercontent.com"
client_secret = "GOCSPX-…"
hosted_domains = ["acme.com"]   # Restricts sign-in to acme.com Workspace accounts; required for Google
owner_claim = "email"           # Uses email addresses as owner IDs, matching typical org-key usernames

[auth]
admins = ["ops@acme.com"]       # Required because Google ID tokens do not include group claims
```

#### GitHub

In your GitHub organization's settings under **Developer settings > OAuth Apps**, create an OAuth app (any homepage and callback URL are accepted; Seshi uses neither), enable **Enable Device Flow**, and generate a client secret for the server. An app owned by the organization can inspect its members automatically; an externally owned app requires organization approval if third-party access restrictions are enabled. `seshi login` requests only the `read:org` scope.

```toml
[auth.github]
client_id = "Ov23li…"
client_secret = { env = "GITHUB_CLIENT_SECRET" }
orgs = ["acme"]                  # Active members of acme may sign in
admin_team = "acme/seshi-admins" # Members of this team receive admin privileges
# owner = "id"                   # Use numeric GitHub user ID instead of login
# url = "https://github.acme.internal"   # GitHub Enterprise Server URL
```

The server verifies GitHub organization and admin team membership on every sign-in and hourly renewal, so removing someone from the organization or team revokes their read and search access within an hour. Because device tokens used by uploaders are not re-checked with GitHub and remain valid for 90 days, run `seshi tokens revoke --owner <id>` to terminate upload access immediately. GitHub rate-limit errors fail the renewal and retry later rather than treating the user as removed. Managed fleet configs require only the server URL; the server advertises the sign-in method to the CLI automatically ([fleet.md](fleet.md)).

## Who sees what

Every session has a visibility of `org` (the default) or `owner`. Visibility on creation is determined by the first value set in this order:

1. The upload's `visibility` field.
2. The credential's default visibility.
3. The source's `visibility`.
4. The server's `default_visibility`.

The session's owner (using any credential with `sessions:write` or `sessions:read`, including a laptop device token) or an admin can change visibility later via `PATCH /v1/sessions/:format/:session_id` (`seshi share` / `seshi unshare`), which records a `visibility_changed` change entry. Write-only service tokens cannot change session visibility.

### Access rules

- **Own sessions:** Any credential can read, list, export, and search sessions belonging to its own owner, including `owner`-only sessions, regardless of scopes. Thus a laptop device token (`sessions:write`) can read its owner's sessions, and a write-only service token can read what it wrote under `svc:<source-id>`.
- **Other owners' sessions:** Accessing another owner's sessions requires `sessions:read` (for session endpoints, listings, and change feeds) or `search` (for search). Members can read their own sessions and all `org` sessions; admins and service readers can read all sessions.
- **SQL access:** `POST /v1/sql` ([search.md](search.md#sql)) requires the `sql` scope, held by admins, service tokens created with `--scope sql`, and optionally IdP members on LanceDB servers with `[search.sql] members = true`.
- **Status codes on cross-owner requests:**
  - Reading a single session with `?owner=` returns `404` if the caller lacks access or `sessions:read`, avoiding existence leaks (even for `org` sessions).
  - Listing, reading change feeds, or searching with another owner (`GET /v1/sessions?owner=`, `GET /v1/changes?owner=`, `GET /v1/search?owner=`) returns `403` without the required scope.
  - Searching without the `search` scope is automatically restricted to the caller's own sessions.
  - Another owner's change feed includes only entries for sessions the caller is permitted to read.
  - `GET /v1/changes/all` is restricted to callers with full-read access (service tokens and admins); all other callers receive `403`.

> [!WARNING]
> **Org key and `owner` visibility:** Without an IdP, anyone holding the org key can specify any username in `X-Seshi-User`, so `owner` visibility does not isolate sessions from other members. `seshi config check` warns when this applies. Invites prevent username spoofing for invited members, but the org key remains a bypass until `auth.org_key.enabled = false`.

### Provenance and multi-tenancy

- **Service token routing:** A service token always writes under its source's service account (`svc:<source-id>`), even when posting to `POST /v1/sessions`. That source's `visibility`, `filter`, and health counters apply instead of `upload`.
- **Write attribution:** Every write records its writer (`caller kind`, `owner ID`, `credential ID`, `source`) and owner verification basis (`verified`, `claimed`, or `service`) on both the session metadata and change entries, enabling auditing of writes by credential ID.
- **Team isolation:** To host multiple isolated teams, deploy one server container per team with its own configuration and bucket (or bucket prefix). Isolation is enforced at deployment boundaries rather than in application code.

## Readers

Build automated readers against the HTTP API using a service token (`seshi tokens create service --service <name>`, or `POST /v1/tokens` with `{ "kind": "service", "service": "<name>" }`) and [`@dosu/seshi-client`](client.md). A service token can read and search all sessions and tail either per-owner `/v1/changes` feeds or the unified `/v1/changes/all` feed.

With a server, bucket credentials remain strictly on the server (unlike serverless mode, where each laptop holds credentials governed by bucket permissions; see [serverless.md](serverless.md#credentials)). Direct bucket readers with read-only permissions (`s3:ListBucket` on the prefix and `s3:GetObject` beneath it) can still tail `changes/` directly, though doing so bypasses API access checks and grants org-wide read access. `GET /v1/me` returns the bucket location for clients that need it.

### Every owner's change feed

Instead of polling one feed per owner, readers tracking all sessions can tail `GET /v1/changes/all` (`allChanges()` in [`@dosu/seshi-client`](client.md)).

- **Ordering and fields:** Entries are ordered by timestamp, then owner, then key, with a single opaque cursor. Each item includes `owner`, `key`, and `entry` (containing `format`), giving readers everything needed to fetch `/v1/sessions/:format/:session_id`. All entry types (`published`, `tombstone`, `visibility_changed`) and all owner types (users, `svc:<source-id>`, and `h-…` hashed owners) appear in the stream.
- **Pre-0.16 compatibility:** Change entries written before Seshi 0.16 omitted `format`. Both change-feed endpoints populate `format` from session metadata (for `/v1/changes/all`, during indexing) and omit entries whose session has no metadata (from failed initial writes), guaranteeing every returned entry includes `format`.
- **Serving path:** Served directly from the search index's mirror of change entries: a single SQLite range read with zero bucket requests per poll, regardless of owner count. Search must be enabled (`404 search_disabled` otherwise). Until the index has completed one full pass across all owners, requests wait up to `search.ready_wait` and then return `503 index_building` with `Retry-After`.

#### The `through` watermark and cursor semantics

Each page includes only entries stamped at or before `through`: the minimum of (a) how far every owner's feed has been indexed (the listing time for completed feeds, or the current cursor for feeds paused by budget) and (b) the timestamp of the indexer's last owner-list refresh.

- **Ordering guarantees:** Under synchronized clocks, entries arriving later are stamped after `through` and appear ahead of any issued cursor, including a brand-new owner's first entries. A high-volume owner holds `through` back without stalling pagination.
- **Clock skew and lag windows:** Because timestamps originate from writers' clocks, a writer with a lagging clock can stamp an entry before `through` (behind an already-issued cursor). Readers should periodically re-read a lag window (`since` a few minutes before the last processed entry, followed by `after` cursors) and deduplicate by key for all owners, including new ones.
- **Visibility latency:** New entries typically appear within ~90 seconds (owner list refreshes every minute, followed by an indexing pass every `search.interval`). On SQLite, `through` trails the bucket by at most that duration. On LanceDB, `through` is stored in the `meta` table and advances immediately only when a newly committed entry is stamped past `through`; otherwise it advances once every 5 minutes (including after a rolling worker restart when the replacement worker detects committed entries). When idle, `through` can remain unchanged for up to 5 minutes plus 90 seconds.
- **Portability:** Cursors encode a position in `(timestamp, owner, key)` order rather than an index row ID, so they remain valid across restarts, index rebuilds, and different API instances. Because a change entry is written before session metadata, an entry may appear before the metadata reflects it or may correspond to a failed write; always read the session for its authoritative current state.

## API

The formal API contract is defined in [`spec/openapi.yaml`](../spec/openapi.yaml) and verified continuously by `tests/api/openapi.test.ts` (every response schema validated and every documented status code exercised).

### Request and response conventions

- **Encoding:** All request and response bodies are JSON unless noted otherwise. All routes accept `Content-Encoding: gzip` (other encodings return `415`).
- **Errors:** Returned as `{ "error": { "code", "message" } }`.
- **Authentication:** Every route except `/healthz`, `/readyz`, `/v1/auth/config`, and `/v1/auth/exchange` requires `Authorization: Bearer <token>` (plus `X-Seshi-User` when authenticating with the org key). Missing or invalid credentials return `401 unauthorized`; insufficient scopes or visibility return `403 forbidden`. Sending the org key without `X-Seshi-User` to an admin route returns `403` directly, since no username would grant access.

### Endpoints

| Endpoint | Description |
|---|---|
| `GET /healthz` | Liveness check. Returns `{ok, version}`. No authentication required. |
| `GET /readyz` | Readiness check. Returns `200 {ok, version}` when search is disabled, when the `api` role is disabled, or once the search index has caught up and is readable. Returns `503 {ok: false, version, reason}` with `Retry-After` when `index_building` or `index_unavailable`. No authentication required. |
| `GET /v1/auth/config` | Returns supported authentication methods (`org_key`, `oidc` with `issuer`, `client_id`, `audience`, `scopes` or `null`), `uploads` capabilities, and token lifetimes. No authentication required. |
| `POST /v1/auth/exchange` | Exchanges `{id_token, nonce?, machine?: {id, name?}, visibility?}` for a session token (and a device token when `machine` is provided, revoking prior device tokens for that machine). Returns `401` on invalid ID tokens and `404 no_idp` if no IdP is configured. No bearer token required. |
| `GET /v1/me` | Returns `{owner, storage, kind, role, scopes, owner_basis, credential_id, visibility?, expires_at?}` identifying the caller and target bucket. Never returns secrets. |
| `GET /v1/owners?limit&after` | Lists owners with stored sessions in the bucket. Requires `sessions:read`. |
| `POST /v1/sessions` | Ingests a session ([`POST /v1/sessions`](#post-v1sessions)). Requires `sessions:write`. |
| `GET /v1/sessions?owner&limit&after` | Lists an owner's sessions (defaults to caller's owner) filtered by visibility; excludes stubs. Any credential may list its own owner; other owners require `sessions:read` (`403` otherwise). |
| `GET /v1/sessions/:format/:session_id?owner` | Returns the session's `metadata.json` (`404` for stubs). Any credential may read its own owner's sessions; other owners require `sessions:read` (`404` otherwise). Same rules apply to `trace`, `export`, and `reviews`. |
| `PATCH /v1/sessions/:format/:session_id?owner` | Updates `{visibility}`. Allowed for the owner (with `sessions:write` or `sessions:read`, including device tokens) or an admin. |
| `GET /v1/sessions/:format/:session_id/trace?hash&render` | Returns the head trace (or a specific trace from the session's `traces` by `hash`; `404` if not listed) as canonical `seshi` (default) or rendered as `letta`, `otlp`, or `atif` (`?format=` accepted as a deprecated alias until 0.17). Returns `400 bad_query` for unknown renders, `404` if not stored (including filtered sessions), and `410` if redacted. |
| `GET /v1/sessions/:format/:session_id/export?hash&render` | Same as `/trace`, served as a file download (`Content-Disposition: attachment; filename="<format>-<session>-<hash>.<render>.json"`). |
| `DELETE /v1/sessions/:format/:session_id?owner` | Irreversibly tombstones the session: deletes trace objects and appends a tombstone change entry; future uploads for this session ID are rejected. Requires `sessions:delete` (owner with a fresh session token or static token, or admin). With `X-Seshi-Retract`, performs a [retraction](#retraction) by the uploading machine. |
| `GET /v1/owners/:owner/sessions/:archive_id` (+ `/trace`, `/export`, `/reviews`) | Reads session metadata, trace, export, or reviews by exact `owner` directory and `archive_id` (as returned by change entries, search results, and listings). Does not apply `[auth.owner_aliases]` and has no default owner. Returns `400 bad_query` for malformed IDs and `404` if absent or unauthorized. |
| `GET /v1/changes?owner&after&since&limit` | Reads an owner's change feed. Another owner's feed requires `sessions:read` (`403` otherwise) and includes only readable sessions. |
| `GET /v1/changes/all?after&since&limit` | Unified change feed across all owners: `{entries: [{owner, key, entry}], cursor?, truncated, through}` ordered by timestamp, owner, and key ([Every owner's change feed](#every-owners-change-feed)). Service tokens and admins only (`403` otherwise). Returns `400 bad_query`, `404 search_disabled`, or `503 index_building`. |
| `POST /v1/tokens` | Creates a token (`{kind: org\|admin\|device\|service, owner?, service?, scopes?, visibility?, expires_at?, label?}`), returning the plaintext secret once. Requires `tokens:admin`. |
| `GET /v1/tokens?owner&kind&all` | Lists token metadata without hashes. Requires `tokens:admin`. |
| `DELETE /v1/tokens/:id` | Revokes a single token. Requires `tokens:admin`. |
| `POST /v1/tokens/revoke` | Revokes all active tokens for `{owner, kind?}`. Requires `tokens:admin`. |
| `GET /v1/admin/jobs` | Returns worker, job, and source status matching `seshi workers status --json`. Requires `sources:admin`. |
| `GET /v1/redaction/rules` | Returns operator redaction rule packs and rule-set hash for client-side pre-upload redaction. Any signed-in caller. Supports `ETag` / `If-None-Match` (`304`). |
| `GET /v1/capture/rules` | Returns the org's exclude and tool-call redaction lists (`{schema: "seshi/capture-rules/1", exclude: [...], redact_tool_calls: [...]}`) with blank lines and `#` comments stripped ([config.md](config-capture.md#keep-repositories-out-captureexclude), [Status line and uploads](uploads.md#your-organizations-capture-rules)). Any signed-in caller. Supports `ETag` / `If-None-Match` (`304`); updates immediately on reload. Older servers return `404`, which laptops treat as empty lists. |
| `GET /v1/sessions/:format/:session_id/reviews?owner` | Returns model review outcomes per stored write (other owners require `sessions:read`): full audit records for admins, or `{n, at, content_hash, decision}` for non-admin readers. |
| `POST /otlp/v1/traces` | OTLP/HTTP trace ingestion (`ExportTraceServiceRequest`, protobuf or JSON) authenticated with a source's service token. Uses `google.rpc.Status` errors ([otlp.md](otlp.md)). |
| `POST /otlp/v1/logs` | OTLP/HTTP log ingestion for Claude Code and Devin CLI events (`ExportLogsServiceRequest`), using the same auth and error format as `/otlp/v1/traces` ([otlp.md](otlp.md#set-up-claude-code)). |
| `POST /otlp/v1/metrics` | Accepts and drops metrics so exporters pointing all signals at one endpoint do not fail. |
| `GET /v1/search?q&owner&agent&repo&branch&source&since&until&sort&limit&matches&cursor` | Full-text search across readable sessions ([search.md](search.md)). Without the `search` scope, restricted to caller's own sessions (`403` for other `owner=` values). Returns `{query, total, results: [{owner, format, session_id, …, score, hits, matches: [{content_hash, event_index, role, snippet, highlights}]}], cursor?, index}`. Returns `400 bad_query`, `404 search_disabled`, or `503 index_building`. |
| `POST /v1/sql` | Executes one read-only `SELECT` (`{sql, since?, until?, max_rows?, as?, own_only?}`) over `sessions`, `events`, and `llm_calls` in the index engine's dialect ([search.md](search.md#sql)). Requires `sql` scope. Service tokens may pass `as` and `own_only` ([search.md](search.md#a-service-asking-as-a-member-as)); others receive `403`. Returns `400` (`sql_refused` with `at`, `sql_error`, `sql_timeout`, `sql_memory`, `sql_runtime`), `404 search_disabled`, `429 sql_busy`, `501 sql_unavailable`, or `503 index_unavailable`. |
| `GET /v1/sql/schema?since&until&as&own_only` | Returns SQL schema metadata (`{dialect, hint, ddl, examples, scope, index, limits}`). Requires `sql` scope. |
| `GET /v1/admin/sources?days` | Returns checkpoint, drop/failure counts, and health over the last `days` (default `7`) for all configured sources plus `upload`, matching `seshi sync status --json`. Requires `sources:admin`. |
| `GET /v1/admin/sources/:id?days` | Returns status for one source (`404 unknown_source` if not found). Requires `sources:admin`. |
| `GET /v1/admin/sources/:id/failed`, `…/dropped` `?since&after&limit` | Lists failure or drop records oldest-first (matching `seshi sync failed\|dropped --json`), never including transcript content. Works even for deconfigured sources. Requires `sources:admin`. |
| `POST /v1/admin/reload` | Reloads configuration, `seshi.d/` drop-ins, and rule packs atomically, identical to `SIGHUP` ([config.md](config.md#reloading)). Returns `{reload, config}` (`reload.outcome`: `applied` or `unchanged`), `422 reload_rejected` with `reload.errors` on failure (keeping running config), or `409 not_reloadable` if started without a config file. Requires `sources:admin`. |
| `GET /v1/admin/reload` | Returns current config `generation`, `config_hash`, `rule_set`, `review_set` (updates when review prompt files change), load timestamp, `restart_required`, and last reload summary. Requires `sources:admin`. |

### Retraction

When a user disables capture mid-session (`seshi capture off --session` or the `/session-capture` skill), previously uploaded segments of that session must also be removed. Because upload credentials cannot delete sessions (device tokens lack `sessions:delete`, and the org key can never delete), Seshi uses a per-session retraction secret.

1. Before a session's first upload, the uploading machine generates a random secret and stores it in its local capture state file.
2. Uploads include only the secret's SHA-256 hex digest as `retract_hash`. The server stores the hash from the first upload in `metadata.json`. Later uploads never add a hash; a session first uploaded without one cannot be retracted or replaced using the org key.
3. To retract, the machine sends `DELETE /v1/sessions/:format/:session_id` with its normal `sessions:write` credential and the plaintext secret in `X-Seshi-Retract`.
4. The server compares the secret's SHA-256 digest against the stored hash in constant time and executes a standard deletion: removes trace objects, marks the session redacted, and appends a tombstone with reason `retracted`.

Retraction applies only to the caller's own sessions (`?owner` is ignored), including sessions stored under old owner IDs mapped via `[auth.owner_aliases]`.

| Response | Condition |
|---|---|
| `200 {removed}` | Session successfully retracted. |
| `403 bad_retract_secret` | Secret does not match, or session was uploaded without a `retract_hash` (e.g., from another machine or after losing the state file; delete via `seshi sessions rm` with an IdP or as an admin). |
| `403 retract_disabled` | Server has `capture.allow_retract = false`. |
| `404 not_found` | Caller has no matching session. |
| `410 redacted` | Session was already removed. |

Because the secret never leaves the uploading machine, a leaked org key or device token cannot retract sessions. Retracted session IDs cannot be reused; re-enabling capture uploads subsequent work under a new ID (`<id>~1`).

### `POST /v1/sessions`

Submits a transcript (or chunk) for ingestion under source ID `upload`.

```jsonc
{
  "format": "claude-code",          // Transcript format: antigravity, claude-code, codex, copilot-cli, cursor, devin,
                                    // droid, grok, opencode, pi, gemini-cli, datadog-trajectory, atif, or trajectory (trajectory-v1)
  "session_id": "…",
  "transcript": "…",                // Raw native log contents
  "encoding": "jsonl",              // "jsonl" or "json" (OpenCode exports, ATIF)
  "project": "github.com/acme/widget",
  "branch": "main",                 // Fallback if transcript does not record a branch
  "labels": { "team": "platform" }, // Optional session labels (see "Labels" below)
  "parent_session_id": "…",         // Resumed or forked parent session ID
  "fork_of": "…",                   // Parent whose history this forked log begins with
  "offset": 0,                      // Byte offset where transcript starts (0 = full log; see "In chunks")
  "replace": false,                 // Overwrite an existing session that this upload does not extend
  "rebuild": false,                 // Rebuild and re-review from the full log
  "visibility": "org",              // "org" or "owner" (applies to new sessions)
  "idempotency_key": "…",           // Optional; overridden by the Idempotency-Key header
  "retract_hash": "<sha256 hex>"    // Optional SHA-256 of the uploader's retraction secret (see "Retraction" above)
}
```

#### NDJSON streaming uploads

To avoid the ~5x memory overhead of JSON-escaping and parsing large transcripts as a single string, clients can send `Content-Type: application/x-ndjson`. Line 1 contains the JSON metadata object without `transcript`, followed immediately by the raw transcript bytes (with optional gzip compression):

```
POST /v1/sessions
Content-Type: application/x-ndjson

{"format":"claude-code","session_id":"…","project":"github.com/acme/widget"}
{"type":"user","message":{…}}
{"type":"assistant","message":{…}}
```

The server inflates and decodes NDJSON bodies as they stream in, parsing only the header line. The maximum NDJSON body size is `max_upload_bytes + 1 MiB`. Servers supporting NDJSON advertise `"ndjson"` in the `uploads` array of `GET /v1/auth/config`. The Seshi uploader and `HttpSeshi` automatically use NDJSON for `jsonl` logs of 1 MiB or larger, falling back to standard JSON if the server omits `"ndjson"` or responds with `415` or `400 bad_json` (for example, behind a proxy that alters the body).

#### Pre-pipeline org capture rules

Before running the ingestion pipeline, the server enforces organization-wide capture lists:

- **Exclude list ([config.md](config-capture.md#keep-repositories-out-captureexclude)):** Sessions whose `repo` matches an entry are rejected with `403 excluded` across all sources and callers. Nothing is read or stored, the error message does not expose the matched pattern, the refusal increments `excluded` in source health, and laptop uploaders mark the session permanently excluded.
- **Tool-call redaction list ([config.md](config-capture.md#store-sessions-without-tool-calls-captureredact_tool_calls)):** Sessions whose `repo` matches an entry have every tool call's input and output replaced with `[redacted:tool-call]` before regular redaction runs.

#### Ingestion pipeline

Nothing is written to the bucket until every stage succeeds:

1. **Normalize:** Converts the transcript to `trajectory-v1` records using the format's adapter.
2. **Redact:** Applies operator rule packs and built-in secret patterns to all text fields, plus sensitive-call rules that keep tool calls (such as reading `.env` or running `gh auth token`) while withholding their outputs ([redaction.md](redaction.md)).
3. **Filter:** Evaluated on a session's **first trace only**. Sessions under 500 characters of conversation, or lacking a user turn or a reply, return `200 { "status": "filtered", … }` with `bytes_total: 0` and store nothing. The next upload sends the full log for re-evaluation.
4. **Diff and deduplicate:** For an existing session, compares normalized records against `normalized` in `metadata.json`:
   - **Extension:** Writes only the meta record plus the new tail as a continuation. Continuation tails are never filtered, regardless of length or speaker (including agent-only tails).
   - **No new records:** Writes nothing and returns `200 unchanged`.
   - **Divergence:** Returns `409 conflict` (for example, when a harness rewrites history or normalizer/redaction rules change) unless `replace: true` is set. Only the original writer or an admin may replace a session (`403 forbidden` otherwise); org-key callers must also provide the session's [retraction secret](#retraction) in `X-Seshi-Retract` to prove the request originates from the uploading machine.
   - **Forks (`fork_of`):** If the parent session is stored, only records added after the copied prefix are shipped as the fork's first trace (subject to filtering). `shipped` from earlier responses is consulted only if the server lacks its own state.
5. **Model review:** When a review policy applies, labels the upload `allow`, `redact`, or `drop` ([model-review.md](model-review.md)):
   - A `drop` returns `200 dropped` and records a drop reason (never content), advancing the log offset past the dropped segment.
   - A dropped `replace` leaves the stored session unchanged and returns its current state, requiring the next upload to pass `replace` again.
   - A dropped **first upload** creates a **stub**: a metadata pointer with no trace containing the writer, log end offset, and prefix hash (never text). Subsequent uploads continue from the stub's offset so the first stored trace begins after the dropped segment. Stubs are excluded from listings, searches, and other readers' change feeds, and return `404` on reads; the owner or an admin can delete or change visibility on a stub, and the uploading machine can retract it.
6. **Persist:** Writes the trace object, then the change entry, and finally updates `metadata.json`. Writing the change entry before the metadata pointer guarantees no change goes unannounced; if a write fails between the two, readers inspecting the session see the current metadata state.

#### Rebuilding and stale sessions

Setting `rebuild: true` rebuilds the session from the full log and re-runs model review even when the log only extends what is already stored. Rebuilds follow `replace` permission rules (including `X-Seshi-Retract` for org-key callers), cannot be chunked (`422 bad_chunk`), and generate a fresh idempotency key unless the caller supplies one. If the rebuilt trace matches the stored trace, the server returns `duplicate`.

Each session's `metadata.json` records `normalizer.format_version` (the oldest version among its traces). When a format adapter changes its normalization output, its version increments and sessions built with older versions (or missing a version) become **stale**. Because the server does not store raw transcripts, `GET /v1/sessions/stale` (`sessions:write`) lets uploaders list their own stale sessions (paginated like `GET /v1/sessions`):

```jsonc
{
  "sessions": [
    {
      "format": "claude-code",
      "session_id": "…",
      "built_with": "1+trajectory.0.4.4",
      "current": "2+trajectory.0.4.4"
    }
  ],
  "cursor": "…",
  "truncated": false
}
```

The uploader checks at most once per hour and resends any stale sessions still present on disk with `rebuild: true` ([Status line and uploads](uploads.md#how-the-uploader-works)). Releases that do not modify adapters do not mark sessions stale.

#### Branch and repository metadata

- **Branch:** Uses the branch recorded at the start of the transcript (such as Claude Code's `gitBranch` or Codex's `session_meta`), falling back to the request's `branch`.
- **Git context:** The uploader inspects `.git` directly (without running `git`) and sends `repo` (origin remote or first remote, normalized to lowercase without credentials or port, e.g., `github.com/acme/widget`), `commit` (`HEAD` SHA when the hook last fired), `path_in_repo` (working directory relative to repo root; omitted at root), and `client` (e.g., `seshi/0.15.0 darwin-arm64`). A session retains the first `repo` it receives so mid-session remote renames do not relocate it. `commit`, `path_in_repo`, `client`, and detected `pull_requests` are stored on each trace's metadata.
- **Pull requests (`pull_requests`):** Captures Claude Code `pr-link` rows and GitHub, GitLab, or Bitbucket PR URLs appearing in tool results, marked `created` for creation calls (`gh pr create`, `glab mr create`, `create_pull_request`) and `referenced` otherwise ([layout.md](../spec/layout.md)).
- **Sanitization:** `project` remains the client's label (typically the directory name). Malformed metadata values (such as a `repo` containing credentials or a URL scheme, an absolute `path_in_repo` or one containing `..`, a non-SHA `commit`, or any value exceeding 1,024 characters) are silently dropped rather than rejecting the session.
- **Harness version and models:** For transcripts that omit harness version or model (such as Grok Build), the uploader sends `harness_version` and `model` from hook metadata as fallbacks. Session metadata exposes `source` (the harness), `agent_version`, and `models` (all models recorded in LLM calls, or the meta record's model if none). For logs that embed their own version (Claude Code, Codex), `agent_version` reflects the version the session started with (continuations preserve the initial meta record); for hinted versions (Grok Build), `agent_version` reflects the latest upload.

#### Responses, idempotency, and errors

Successful requests return `201` if a trace was written and `200` otherwise:

```json
{
  "status": "stored",
  "archive_id": "…",
  "content_hash": "…",
  "session_id": "…",
  "records": 3,
  "events": 2,
  "records_total": 7,
  "prefix_sha256": "…",
  "bytes_total": 48213
}
```

- **`status`**: One of `stored`, `duplicate` (trace already stored), `unchanged`, `filtered`, or `dropped`.
- **`records`**: Number of records written by this upload.
- **`records_total` and `prefix_sha256`**: Totals across the full normalized session.
- **`bytes_total`**: Total transcript bytes ingested so far (the `offset` for the next chunk). Filtered sessions return zeros; dropped first uploads return the stub's offset.

**Idempotency:** Every upload uses an idempotency key from the `Idempotency-Key` header, else `idempotency_key` in the body, else a digest derived from session, offset, and transcript (with a fresh suffix for `rebuild`). Each session remembers the last 16 applied keys and their responses so retries return the original status code and body without duplicating work.

**Error codes:**

- **`422` (permanent; do not retry identical bytes):** `unsupported_agent`, `too_large` (exceeds `limits.max_upload_bytes` or contains a single record larger than `limits.max_records_bytes`; multi-record uploads exceeding record caps are split into continuation traces automatically), `redacted`, `empty` (blank transcript), `bad_chunk`, `normalize_<code>`, `invalid`. Note: a parseable log with no conversation yet returns `200 filtered`, not an error.
- **`413 too_large`:** Decoded (inflated) request body exceeds `2 × limits.max_upload_bytes + 1 MiB`.
- **`429 ingest_busy`:** Returned with `Retry-After` when `limits.max_concurrent_ingest` or `limits.max_ingest_bytes` is reached (rejected before or during body read).
- **`502 storage_error`:** Transient object-storage failure; safe to retry.

**Format naming and backward compatibility:** `format` forms part of the archive ID (`sha256(owner, format, session_id)`), so only canonical trajectory source names are accepted (`claude-code`, not `claude`). For compatibility with uploaders older than Seshi 0.16, the server still accepts legacy payloads using `agent` for format and `format` for encoding.

#### Labels

Clients can attach key/value `labels` resolved from CLI configuration ([config.md](config-cli.md#label-your-sessions)):

- **Constraints:** Keys must match `[a-z0-9][a-z0-9._-]{0,63}`, values must be 1–512 characters, and a session may carry at most 32 labels. Violations return `400 bad_field` identifying the offending label.
- **Redaction and precedence:** Label values are redacted using the session's redaction rules. Source-level `labels` ([Sources](#sources)) override uploaded labels.
- **Immutability:** A session's `labels` are set by the first write that includes any labels. Subsequent uploads do not modify them unless using `replace` or `rebuild`. Each individual trace also stores the labels sent with its write under `metadata.labels`. Labels are filterable via `GET /v1/search` ([search.md](search.md)).

#### In chunks

Because agent logs are append-only, clients can upload only newly appended bytes instead of resending the entire transcript:

```jsonc
{
  "format": "claude-code",
  "session_id": "…",
  "transcript": "<whole lines starting at byte 48213>",
  "offset": 48213 // bytes_total from the previous response
}
```

- **Offset validation:** `offset` must match the session's stored `bytes_total` (`normalized.bytes` in `metadata.json`). Mismatches return `409 offset_mismatch` containing `expected` and store nothing; the client should resend from `expected`, or from `0` (full log) if unavailable.
- **Line boundaries:** Chunks must consist of complete lines from a `jsonl` log ending in a newline (`422 bad_chunk` otherwise). Non-line-delimited formats (OpenCode `json` exports, ATIF documents, Gemini CLI sessions) cannot be chunked.
- **First upload and stubs:** Until a session has a stored trace, the server accepts only `offset: 0` (chunks return `409` with `expected: 0`). Once the session passes the filter, or creates a stub after a dropped first upload, chunks are accepted from the stored offset.
- **Continuation processing:** Each chunk is normalized independently, redacted using the session's tracked withheld tool calls (handling tool results arriving in later chunks), and persisted as a continuation trace. The server tracks bytes covered, record count, mid-stream prefix hash, and withheld call IDs between chunks. Chunks containing only non-record lines (such as progress or transport events) advance `bytes_total` and return `200 unchanged`. Chunks are never evaluated by the session filter.

**Large-log chunking (client and server):**

- The Seshi uploader splits large logs into pieces of at most **8 MiB** (including initial uploads, starting at `offset: 0`). This prevents `422 too_large` errors for long sessions as long as each 8 MiB slice stays within `limits.max_records_bytes` and `limits.max_records`. Full-log uploads are still used for `replace`, `rebuild`, resends after an `expected: 0` response, sessions whose first piece was filtered, and non-chunkable formats (OpenCode, ATIF, Gemini CLI).
- **Server-side piece-by-piece ingestion:** When a client sends a whole `jsonl` log larger than 8 MiB for a brand-new session (chunkable format, newline-terminated, not `rebuild` or a fork), the server ingests it in 8 MiB pieces internally so peak memory scales with one piece rather than the entire log:
  - **Memory management under Bun:** Triggers garbage collection before each piece (~25 ms) and after reading NDJSON bodies over 32 MiB, reducing peak heap for a 223 MB NDJSON upload from ~1.1 GB to ~0.6 GB.
  - **Fallbacks to whole-log ingestion:** Applies if the session filter rejects the first piece, if model review is enabled (review evaluates the submitted upload as a whole), if a retry uses different piece boundaries, or if a concurrent write advances the session.
  - **Partial failures:** As with client-driven chunks, a permanent error on a later piece leaves earlier pieces stored.
- Clients are responsible for detecting in-place log rewrites (Claude Code and Codex do not rewrite history, but compacting harnesses might) by hashing previously sent prefixes and submitting the full log with `replace: true`.
