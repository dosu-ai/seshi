# Storage settings

The `[store]` section names the bucket Seshi keeps sessions in, and how the server signs in to it. The bucket or container must already exist.

```toml
[store]
url = "s3://acme-seshi/prod"
region = "us-east-2"   # No keys: Seshi uses the role of the host it runs on
```

| Provider | `store.url` | Sign in with |
| --- | --- | --- |
| [Amazon S3](#amazon-s3-s3) | `s3://bucket/prefix` | An ECS, EKS, or EC2 role, or an access key |
| [Cloudflare R2](#cloudflare-r2-and-other-s3-compatible-stores) | `r2://bucket/prefix` | An access key |
| [S3-compatible store](#cloudflare-r2-and-other-s3-compatible-stores) | `s3://bucket/prefix`, with `endpoint` | An access key |
| [Azure Blob Storage](#azure-blob-storage-az) | `az://container/prefix` | AKS workload identity, an account key, or a SAS token |
| [Google Cloud Storage](#google-cloud-storage-gs) | `gs://bucket/prefix` | Application Default Credentials, or a service account key |
| A folder on this machine | `file:///path` | Nothing. For one server on one machine |

Set the bucket up, then test it:

```sh
seshi admin init --config seshi.toml    # Prints the admin token and the organization key, once
seshi doctor --config seshi.toml        # Tests the bucket, and shows which credentials Seshi used
```

A change to `[store]` needs a restart.

## Amazon S3 (`s3://`)

### Permissions

This policy is enough to store sessions under `s3://acme-seshi/prod`. Attach it to the EC2 instance profile, ECS task role, or EKS Pod Identity role that the server runs as:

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

Some features need more:

| If you use | Add | On |
| --- | --- | --- |
| A shared search index (`search.backend = "lance"`) | `s3:AbortMultipartUpload`, `s3:ListMultipartUploadParts` | The prefix |
| | `s3:GetBucketLocation` | The bucket |
| A bucket encrypted with your own KMS key | `kms:Decrypt`, `kms:GenerateDataKey` | The key |
| `seshi sessions rm --purge` on a versioned bucket | `s3:ListBucketVersions` | The bucket |
| | `s3:DeleteObjectVersion` | The prefix |

### Where Seshi looks for credentials

Seshi uses the first of these that is set:

1. `store.credentials` in the config, with `access_key_id`, `secret_access_key`, and `session_token` for temporary keys.
2. `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`, with an optional `S3_SESSION_TOKEN`.
3. `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, with an optional `AWS_SESSION_TOKEN`.
4. The container's role: an ECS task role or EKS Pod Identity.
5. The EC2 instance's role.

Seshi uses a role only with Amazon's own endpoints, so your role's keys never go to another S3-compatible service. It renews them before they expire. If only one half of a key pair is set, Seshi stops with an error instead of trying the next place.

> [!NOTE]
> Seshi can't use shared profiles (`AWS_PROFILE`) or EKS IRSA (`AWS_WEB_IDENTITY_TOKEN_FILE`) yet. If either is set and there are no keys, Seshi stops with an error. Use EKS Pod Identity, an instance role, or keys.

### On EC2

- **Set `store.region`.** EC2 doesn't set `AWS_REGION`, and without a region Seshi uses `us-east-1`.
- **In a container, raise the metadata hop limit to 2.** Otherwise the container can't reach the instance's role. Set `HttpPutResponseHopLimit` on the instance or in its launch template. If you restrict outgoing traffic, allow `169.254.169.254` on TCP port 80.
- **To turn off the instance's role,** set `AWS_EC2_METADATA_DISABLED=true`. `AWS_EC2_METADATA_SERVICE_ENDPOINT` changes the address.

### Buckets encrypted with KMS

Seshi checks each trace it writes. With Amazon's default encryption, it compares the checksum that S3 returns. With a KMS key, that checksum doesn't match the content, so Seshi reads each trace back, which costs one more `GET` and one more KMS request for each write. Turn on S3 Bucket Keys to lower the KMS cost.

## Cloudflare R2 and other S3-compatible stores

```toml
[store]
url = "r2://acme-seshi/prod"
account_id = "0123456789abcdef0123456789abcdef"

[store.credentials]
access_key_id = { env = "R2_ACCESS_KEY_ID" }
secret_access_key = { env = "R2_SECRET_ACCESS_KEY" }
```

R2 needs an `account_id` or an `endpoint`. Without `store.credentials`, Seshi reads `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, then the `S3_` and `AWS_` pairs above.

For MinIO, RustFS, and similar stores, use `s3://` and set `endpoint` to the store's URL.

> [!IMPORTANT]
> The store must support conditional writes, which means it honors `If-None-Match` and `If-Match` on uploads. Without them, two writers can overwrite each other's sessions. Google Cloud's S3-compatible API doesn't support them. Backblaze B2, DigitalOcean Spaces, and Wasabi don't say in their S3 documentation whether they do. `seshi doctor --config` doesn't test for this, so check your store before you rely on it.

## Azure Blob Storage (`az://`)

```toml
[store]
url = "az://sessions/seshi"
account_name = "acmeseshi"
credentials = { sas_token = { env = "AZURE_SAS" } }   # Or account_key. Leave out for workload identity
```

Seshi uses the first of these that is set:

1. `store.credentials`, with an `account_key` or a `sas_token`.
2. `AZURE_STORAGE_KEY`.
3. The account key in `AZURE_STORAGE_CONNECTION_STRING`.
4. `AZURE_STORAGE_SAS_TOKEN`.
5. The SAS in `AZURE_STORAGE_CONNECTION_STRING`.
6. AKS workload identity: `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID`, and `AZURE_TENANT_ID`, with `AZURE_AUTHORITY_HOST` for sovereign clouds.

- **For workload identity,** give the managed identity the **Storage Blob Data Contributor** role on the container. Seshi renews its token.
- **A SAS token** needs read, add, create, write, delete, and list permissions on the container (`sp=racwdl`). Seshi can't renew it, so uploads fail once it expires.
- **A connection string** also supplies the account name and endpoint if you didn't set them. Seshi ignores it if it names a different account. `UseDevelopmentStorage=true` connects to Azurite, Azure's local emulator.

## Google Cloud Storage (`gs://`)

```toml
[store]
url = "gs://acme-seshi/prod"
# credentials = { service_account_key = { file = "/run/secrets/seshi-gcs.json" } }
```

Give the service account the **Storage Object User** role (`roles/storage.objectUser`) on the bucket. Seshi uses the first of these that is set:

1. `store.credentials.service_account_key`, the JSON of a service account key.
2. `STORAGE_EMULATOR_HOST`, which connects to a local emulator without credentials.
3. The file named by `GOOGLE_APPLICATION_CREDENTIALS`.
4. Your own sign-in, from `gcloud auth application-default login`.
5. The service account of the host: GKE Workload Identity, Cloud Run, or Compute Engine.

Seshi renews the tokens it gets. It can't use Workload Identity Federation (`external_account` credentials) or impersonate another service account for `[store]`.

> [!IMPORTANT]
> Use `gs://`, not `s3://` with `https://storage.googleapis.com`. Google's S3-compatible API doesn't support conditional writes.

On Azure and Google Cloud, Seshi reads each trace back after it writes it, which costs one more request.

## Every `[store]` key

| Key | Default | Description |
| --- | --- | --- |
| `url` | Required | The bucket and prefix, as in the table at the top |
| `credentials` | None | Keys for the provider: `access_key_id`, `secret_access_key`, and `session_token` for `s3://` and `r2://`, `account_key` or `sas_token` for `az://`, `service_account_key` for `gs://`. All are [secrets](config.md#keep-secrets-out-of-the-file) |
| `region` | `S3_REGION`, `AWS_REGION`, `AWS_DEFAULT_REGION`, then `us-east-1` | The bucket's AWS region. With none of these, R2 uses `auto` |
| `endpoint` | The provider's own | Another address for the store. See below |
| `account_id` | `R2_ACCOUNT_ID` | Your Cloudflare account ID, for `r2://` |
| `account_name` | `AZURE_STORAGE_ACCOUNT`, then the connection string | The storage account, for `az://` |
| `deployment_id` | Generated | An ID for this deployment, kept in `seshi.json` in the bucket. If you set it and the bucket has a different one, the server doesn't start |
| `org` | None | Your organization's name, recorded in `seshi.json` the first time. If the bucket names another organization, the server doesn't start |

To stop a server whose `url` points at another deployment's sessions, set `deployment_id`. `org` stops it only if that bucket names a different organization. Neither one notices an empty bucket or prefix.

`endpoint` means something different for each provider:

- **`s3://`** takes the address of an S3-compatible store or a VPC endpoint. It falls back to `S3_ENDPOINT`, then `AWS_ENDPOINT`.
- **`r2://`** uses `endpoint` or `S3_ENDPOINT` instead of the address built from your account ID.
- **`az://`** takes a sovereign cloud, a private endpoint, or Azurite at `http://127.0.0.1:10000/devstoreaccount1`.
- **`gs://`** takes a private endpoint instead of `https://storage.googleapis.com`.

To run Seshi on each cloud, see [Cloud object storage](server-deploy.md#connect-to-cloud-storage).
