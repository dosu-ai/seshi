# Deploy the server

This page covers what the server needs from any platform: an image, health checks, timeouts, and access to your bucket. For step-by-step installs, start from one of the kits in the repository.

| Where | Kit |
| --- | --- |
| One machine | [Docker Compose](../deploy/compose/README.md), with an optional bundled bucket and automatic HTTPS |
| Kubernetes | [Helm chart](../deploy/helm/seshi/README.md), `oci://ghcr.io/dosu-ai/charts/seshi` |
| AWS Fargate, EKS, or Render | OpenTofu modules in [Deploying seshi](../deploy/README.md), which compares every option |

## Container images

Each release publishes two images for `amd64` and `arm64`.

| Image | What it adds |
| --- | --- |
| `ghcr.io/dosu-ai/seshi:<version>` | The server, with both search indexes, SQLite and LanceDB |
| `ghcr.io/dosu-ai/seshi:<version>-sql` | DuckDB, for [SQL on a LanceDB index](sql-lancedb.md). About 400 MB larger |

The image runs `seshi serve` on port 7200 as user `1000`, and keeps the search index in `/data`. Mount a config at `/etc/seshi/seshi.toml`, or set `SESHI_*` variables.

With a read-only root filesystem, mount these as writable:

- `/data`, for the search index
- `/tmp`
- A folder that allows programs to run, named in `TMPDIR`. The Compose kit uses `/var/tmp/seshi`. Seshi unpacks its native libraries there.

To build an image yourself, run `docker build -f apps/seshi/Dockerfile .` from the root of the repository. Add `--build-arg VARIANT=sql` for the DuckDB one. To run without a container, [install Seshi](install.md) and run `seshi serve`. For a LanceDB index, you need the [server build](install.md#server-builds-for-lancedb-search).

## Health checks

| Path | Answers `200` when | Use it for |
| --- | --- | --- |
| `/healthz` | The process is up | Liveness, always. The image's own health check asks this |
| `/readyz` | The search index has caught up and can be read, or search is off | Readiness, when you run several API instances |

`/readyz` answers `503` while an instance builds its index. That is never a reason to restart the container, because a restart starts the build again.

Which one your load balancer should ask depends on how many API instances you run.

- **One instance.** Use `/healthz`. With `/readyz`, uploads would stop while the only instance builds its index.
- **Several instances.** Use `/readyz`, so that traffic goes to the instances that can search. If all of them rebuild at once, as in a first deployment, none takes traffic until one is ready.

A search that arrives while the index is building waits up to `search.ready_wait` (30 seconds by default, at most 1 minute), then gets `503 index_building`. When 16 requests are already waiting, the next one gets that answer at once.

## Timeouts and request sizes

- **Let requests run for at least 120 seconds.** Large sessions take that long to process. Set this on every proxy and load balancer in front of the server.
- **Allow more for SQL on the `-sql` image.** The first query after a start can take about 80 seconds while DuckDB loads, and longer if it queues behind other queries.
- **Allow large bodies.** Seshi's uploader sends logs in pieces of up to 8 MiB and compresses them. Other clients can send a whole log, up to `limits.max_upload_bytes` (256 MiB by default). If your platform caps request size, have them [compress it or send it in pieces](http-api-upload.md#send-only-what-is-new).

## Shutdown

On `SIGTERM`, the server stops taking connections and gives running requests `server.shutdown_grace` to finish (5 seconds by default, at most 10 minutes). It then takes up to 10 seconds to stop its jobs and close the index. A second signal stops it at once.

Set your platform's grace period, such as `terminationGracePeriodSeconds`, longer than the two together. The default needs more than 15 seconds.

An upload that is cut off does no harm. Seshi's uploader sends it again.

## Scale

The server keeps nothing outside the bucket that it can't rebuild, so an instance can go away at any time. The exception is a `file://` store, where the folder is your data. Back it up.

- **API instances.** Run as many as you need with `--roles api`. With the default SQLite search, each one builds its own index from the bucket. For one index that they all share, use [LanceDB](search-lancedb.md).
- **The worker.** Run exactly one with `--roles worker`, and don't scale it to zero. If you can't keep a worker running, [run its jobs from cron](server-jobs.md#run-the-jobs-from-cron).

When too many uploads arrive at once, the server answers `429` and clients try again. [`[limits]`](config-server.md#size-and-load-limits-limits) sets how many uploads and how many bytes one instance takes on at a time.

## Several teams

To keep teams apart, run one server for each, with its own config and its own bucket or prefix. Seshi has no teams inside one server.

To catch a server that points at the wrong bucket, set `store.deployment_id`. Seshi records the ID in the bucket's marker, and a server whose ID doesn't match refuses to start. A bucket that a server has already used has an ID. `seshi workers status` prints it. Neither this nor [`store.org`](config-store.md) notices an empty bucket or prefix.

## Connect to cloud storage

Seshi talks to each provider's own API. The bucket or container has to exist already.

| Cloud | `store.url` | Without stored keys | With keys |
| --- | --- | --- | --- |
| AWS | `s3://bucket/prefix`, plus `store.region` | ECS task role, EKS Pod Identity, or EC2 instance profile | `store.credentials` or `AWS_*` variables |
| Google Cloud | `gs://bucket/prefix` | GKE Workload Identity, or the service account of a VM or Cloud Run service | `store.credentials.service_account_key` or `GOOGLE_APPLICATION_CREDENTIALS` |
| Azure | `az://container/prefix`, plus `store.account_name` | AKS Workload Identity | `store.credentials.account_key` or `sas_token`, or `AZURE_STORAGE_*` variables |
| Cloudflare R2 | `r2://bucket/prefix`, plus `store.account_id` | Not available | `store.credentials` or `R2_*` variables |

The permissions each role needs are in the provider's section of the configuration reference: [Amazon S3](config-store.md#amazon-s3-s3), [Azure Blob Storage](config-store.md#azure-blob-storage-az), and [Google Cloud Storage](config-store.md#google-cloud-storage-gs).

After you connect one, check it:

```sh
seshi doctor --config seshi.toml
```

`Store credentials` names the kind of credentials Seshi found, and the region for S3.

> [!CAUTION]
> For Google Cloud, always use `gs://`. Google's S3-compatible address (`storage.googleapis.com` with `s3://`) doesn't support the conditional writes that stop two uploads from overwriting each other.

### Use an EC2 instance profile

A container on EC2 can't reach the instance's role until you allow one more network hop.

1. Attach an instance profile with the [IAM policy for storing sessions](config-store.md#amazon-s3-s3).

2. Allow two hops to the metadata service:

   ```sh
   aws ec2 modify-instance-metadata-options --instance-id i-... --http-put-response-hop-limit 2
   ```

   For an Auto Scaling group or a Kubernetes node group, set `MetadataOptions.HttpPutResponseHopLimit` to `2` in the launch template instead, so that new machines keep it.

3. Set `store.url` and `store.region`. Leave out `store.credentials` and the `AWS_*` key variables.

4. If your cluster limits outgoing traffic, allow TCP port 80 to `169.254.169.254/32`.

5. Run `seshi doctor --config seshi.toml`. `Store credentials` should say `EC2 instance role (IMDSv2)` and your region.

<details>
<summary>Test against a local Azure or Google Cloud emulator</summary>

**Azure, with Azurite.** Start it, then create a container.

```sh
docker run -p 10000:10000 mcr.microsoft.com/azure-storage/azurite azurite-blob --blobHost 0.0.0.0
```

Set `store.endpoint` to `http://127.0.0.1:10000/devstoreaccount1`, `store.account_name` to `devstoreaccount1`, and `AZURE_STORAGE_KEY` to the account key in Azurite's documentation.

**Google Cloud, with `fake-gcs-server`.** Start it, then create a bucket.

```sh
docker run -p 4443:4443 fsouza/fake-gcs-server -scheme http -port 4443
```

Set `STORAGE_EMULATOR_HOST` to `http://127.0.0.1:4443`. This emulator ignores conditions on deletes, so Seshi's storage test reports that conditional deletes don't work.

</details>
