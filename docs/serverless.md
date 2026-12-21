# Serverless mode

In serverless mode, your team shares a bucket and runs no server. Each laptop converts, redacts, and reviews its own sessions, then writes them to its own folder in the bucket. Searches read the same bucket.

It also suits one person who wants to keep sessions in a bucket or a folder of their own.

## Serverless or a server?

| | Serverless | [Server](server.md) |
| --- | --- | --- |
| What you run | A bucket | A bucket and one process |
| Who holds bucket keys | Every laptop | Only the server |
| Redaction and model review | On each laptop, which has to be trusted to do it | On the server, for everyone |
| Who someone is | They say so. A key for each person limits where they can write | They sign in |
| Private sessions | Hidden by the CLI. Anyone whose key can read the folder can still get at them | Enforced by the server |
| Search | Each laptop builds its own index | One index for the team |
| [Other sources](server-jobs.md#sources), such as Datadog or OpenTelemetry | No | Yes |

Both modes store sessions the same way, so you can [switch](#switching-modes) later.

## Set it up for yourself

1. Point Seshi at a bucket, or at a folder.

   ```sh
   seshi init --serverless --url s3://acme-sessions/seshi --region us-east-1
   ```

   ```text
   This machine now writes … directly, as alice.
     marker        created (seshi/layout/2, mode serverless)
     storage test  conditional uploads ok; conditional deletes ok
     …
   Next: seshi capture install, then check everything with: seshi doctor
   ```

2. Install the hooks, send your recent sessions, and search them.

   ```sh
   seshi capture install
   seshi upload --since 30d
   seshi search flaky checkout test
   ```

If this machine already uses a server, `init` replaces it. New sessions then go to the bucket, and so does the whole of any earlier session that you continue.

In a terminal, `init` asks for the bucket's key. Leave it empty to use the credentials in your environment. To save the key from your environment without a prompt, add `--key-from-env`.

| Bucket | `--url` | Also needs |
| --- | --- | --- |
| Amazon S3 | `s3://bucket/prefix` | `--region` |
| S3-compatible store | `s3://bucket/prefix` | `--endpoint` |
| Cloudflare R2 | `r2://bucket/prefix` | `--account-id` |
| Azure Blob Storage | `az://container/prefix` | `--account-name` |
| Google Cloud Storage | `gs://bucket/prefix` | A service account's key file, or your `gcloud` sign-in |
| A folder on this machine | `file:///Users/alice/seshi` | Nothing |

[Which stores work](serverless-laptops.md#which-stores-work) lists what each one supports.

## Set it up for a team

An admin prepares the bucket once. Then each person connects a laptop.

1. **Admin:** initialize the bucket with a key that can write all of it.

   ```sh
   seshi init --serverless --url s3://acme-sessions/seshi --region us-east-1 --admin
   ```

   This marks the bucket as serverless, writes a starter file of [shared settings](serverless-admin.md#change-shared-settings), and prints the command for your team.

2. **Admin:** make a key for each person that can write only that person's folder. See [Example AWS IAM policies](#example-aws-iam-policies).

3. **Each person:** connect the laptop, install the hooks, and check the result.

   ```sh
   seshi init --serverless --url s3://acme-sessions/seshi --region us-east-1 --owner alice
   seshi capture install
   seshi doctor
   ```

   ```text
   Serverless bucket
     ok    Bucket           s3://acme-sessions/seshi
     ok    Owner            alice (claimed): this key can write owners/alice/
     ok    Storage test     conditional uploads and deletes work
     …
   ```

On AWS, the [`serverless-aws`](../deploy/tofu/examples/serverless-aws) OpenTofu example makes the bucket, the policies, and an IAM user for each person, and prints each person's `init` command. It doesn't make their access keys. Create those in the IAM console, or set `create_access_keys = true` on the `members` module, which keeps the secrets in the OpenTofu state.

> [!TIP]
> `init` saves the key you give it on your laptop. If you don't want the admin key there, run `seshi admin` commands with `--config <file>`, where the file is a server config whose `[store]` has the key.

## What you are trusting

- **Laptops do the redaction.** Nothing checks a session after it leaves the laptop. If your rules were wrong, fix them and [redact the stored sessions again](serverless-admin.md#fix-sessions-that-are-already-stored).
- **The bucket's permissions are the only access control.** Seshi has no admin role here. When someone tries something their key can't do, the bucket refuses, and Seshi exits with code `5` and says which kind of key it takes.
- **Owners are whoever they say they are.** If everyone shares one key, anyone can write as anyone else. A key for each person prevents that.
- **`owner` visibility is a filter in the CLI.** `seshi sessions ls`, `seshi search`, and the other commands hide other people's private sessions unless you pass `--include-private`. To keep people from reading each other's sessions, use the [policy that limits reads too](serverless-aws.md#read-and-write-only-your-own-folder).

### Example AWS IAM policies

There are three policies, complete and ready to copy, in [AWS permissions for serverless mode](serverless-aws.md):

| Who | Can read | Can write |
| --- | --- | --- |
| [Most members](serverless-aws.md#read-everyone-write-your-own-folder) | Every session, and the shared settings | Their own folder |
| [Members who should see only their own sessions](serverless-aws.md#read-and-write-only-your-own-folder) | Their own folder, and the shared settings | Their own folder |
| [Admins](serverless-aws.md#admin) | Everything | Everything |

A folder is named after its owner, so the policy has to use the same name as Seshi does. Before you write one, have the person run `seshi whoami`.

## Switching modes

You can move a bucket from serverless to a server, or back, and keep every session. Run only one mode at a time, because neither one stops the other. `seshi admin mode server` or `seshi admin mode serverless` records which one is in use.

[Switch modes](serverless-migrate.md) has the steps for both directions.

## Next steps

| Guide | What it covers |
| --- | --- |
| [Laptops in serverless mode](serverless-laptops.md) | Which stores work, owner names, keys, search, and what runs in the background. |
| [AWS permissions](serverless-aws.md) | IAM policies for members and admins. |
| [Manage a serverless bucket](serverless-admin.md) | Shared settings, review keys, minimum versions, and deleting sessions. |
| [Switch modes](serverless-migrate.md) | Move to a server or back, or from an old `[local]` config. |
