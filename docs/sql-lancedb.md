# Set up SQL on LanceDB

Turn on [SQL](sql.md) for a server whose search index is in [LanceDB](search-lancedb.md), and decide who may use it. Seshi runs these queries with DuckDB, a database engine, in worker processes of their own.

## Turn it on

1. Use the `-sql` container image (`ghcr.io/dosu-ai/seshi:<version>-sql`) or archive (`seshi-server-sql-linux-x64`, `seshi-server-sql-linux-arm64`). Other builds answer `/v1/sql` with 501 `sql_unavailable` and still serve search. If you unpack the archive yourself, keep its `duckdb` folder beside the `seshi` binary, or set `search.sql.extensions` to its new path.
2. Give the SQL workers a [read-only credential](#give-sql-a-read-only-credential).
3. If a proxy or load balancer sits in front of the server, let `/v1/sql` take at least 90 seconds. The first query after a start can wait up to 60 seconds for a worker to load, and then needs time to run.
4. Restart the server, then run `seshi doctor --config /etc/seshi/seshi.toml`. It runs a query and checks that the credential can read the index but not write to it.

   ```text
   ok    SQL               DuckDB read the LanceDB index in 282 ms (3 sessions)
   ok    SQL workers       this check's: 2 started, 0 busy, 0 queued, 0 restarted
   ```

Admins can now run SQL, and so can service tokens with the `sql` scope.

## Give SQL a read-only credential

> [!WARNING]
> DuckDB's `lance` extension reads your bucket directly, so DuckDB's own access controls don't cover it. Without `[search.sql.storage]`, the workers hold a credential that can write to the index, and Seshi's check of each statement is the only protection. If the server uses an AWS role, they can reach everything that role can. The server warns about this when it starts.

Set one kind of credential. The first two give each worker keys that expire on their own, so there is no secret to store.

| Storage | Setting under `[search.sql.storage]` |
| --- | --- |
| Google Cloud Storage | `impersonate_service_account = "seshi-sql-ro@acme.iam.gserviceaccount.com"` |
| Amazon S3 | `role = { arn = "arn:aws:iam::123456789012:role/seshi-sql-ro" }` |
| Google Cloud Storage, with a key | `service_account_key = { file = "/secrets/seshi-sql-ro.json" }` |
| Amazon S3 or Cloudflare R2, with keys | `access_key_id = "…"` and `secret_access_key = { env = "SESHI_SQL_RO_SECRET" }` |
| Azure Blob Storage | `sas_token = { env = "SESHI_SQL_RO_SAS" }` |

It should be able to read and list the index's folder and nothing more.

### Google Cloud Storage

1. Create a service account and give it `roles/storage.objectViewer` on the bucket.
2. Give the server's own service account `roles/iam.serviceAccountTokenCreator` on that new account only.
3. On a plain Compute Engine VM, also give the VM the `cloud-platform` access scope. Cloud Run and GKE don't need it.

If the index shares a bucket with your sessions, limit step 1 to the index with an IAM condition. It needs both halves, one for reading and one for listing:

```text
resource.name.startsWith("projects/_/buckets/<bucket>/objects/search/<deployment>/")
  || api.getAttribute("storage.googleapis.com/objectListPrefix", "").startsWith("search/<deployment>/")
```

Put it in a file and pass it to `gcloud storage buckets add-iam-policy-binding` with `--condition-from-file`, because the commas break `--condition`. Seshi asks Google for a read-only token, so `seshi doctor` can't tell you if the account itself has more access than it should.

### Amazon S3

1. Create a role that trusts only the role your server runs as.
2. Allow it `s3:GetObject` on the index's prefix, and `s3:ListBucket` on the bucket. Limit the listing with an `s3:prefix` condition if the bucket holds anything else.
3. If the index isn't in your sessions' bucket, set `region` under `[search.lance]`.

`role` also takes `external_id` and `session_name`. The server can take its own identity from access keys, ECS, EKS Pod Identity, or an EC2 instance role. It can't use EKS's older IAM roles for service accounts (IRSA) for this.

### Azure Blob Storage

Create a SAS token for the container with only the read and list permissions. Prefer a user-delegation SAS limited to the index's folder.

## Let members run SQL

Members get no SQL until you turn it on. They then query their own sessions and the ones with `org` visibility.

```toml
[search.sql]
members = true

[search.sql.storage]
sas_token = { env = "SESHI_SQL_RO_SAS" }   # Or another credential from the table above
```

The index has to be in a bucket, not in a folder. When an API instance starts, it tries two writes and a listing with the credential. It refuses to start unless both writes are denied and the listing works. Those two writes don't prove that every path is protected, so check yourself that the credential can only read and list.

Members who are signed in get SQL right away. People who use the org key never do. Each member can have two queries running or waiting, so raise `search.sql.workers` when many people will use it.

> [!WARNING]
> This needs LanceDB. A server with a SQLite index refuses to start with `members = true`, because there Seshi's own check of the statement is the only thing that keeps one person's private sessions from another. That is enough for admins and service tokens, which can read everything anyway.

## Size the workers

Each API instance starts two workers in the background when it boots, whether or not anyone uses SQL. Each worker runs one query at a time.

| Setting | Default | Change it when |
| --- | --- | --- |
| `search.sql.workers` | `2` | Queries wait for each other. Set `1` to save memory. |
| `search.sql.queries_per_worker` | `1` | You want more queries at once, up to 16 for each worker, without more processes. |
| `search.sql.memory` | `1GiB` | Queries fail with `sql_memory`. |
| `search.sql.threads` | `2` | You have CPU cores to spare. |
| `search.sql.worker_memory` | `2GiB`, or more if several queries share a worker | You need a hard limit for each process. |

Plan for `workers × queries_per_worker × memory` when every slot is busy. An idle worker holds about 35 to 55 MB of its own. DuckDB never writes to disk, so a query that needs more memory than it may use fails.

With several queries in one worker, they share its fate. If the process goes over `worker_memory`, Seshi stops the oldest query first and ends the worker 2 seconds later if that wasn't enough. A crash fails every query in it.

To run API instances with no SQL workers, give them the image without `-sql`.

`seshi workers status --server <url>` shows how many workers are running, busy, and restarted. [`[search.sql]`](config-search.md#sql-queries-searchsql) lists every setting.
