# Laptops in serverless mode

This page explains what each laptop does in [serverless mode](serverless.md), which stores and keys it can use, and how search works.

To check a laptop, run `seshi whoami` for its mode, owner, and bucket, and `seshi doctor` for everything else. If uploads have stopped, see [When every upload waits](uploads.md#when-every-upload-waits).

## Which stores work

A store has to support conditional writes, which stop two uploads from overwriting each other. Seshi [tests this](#the-storage-test) and refuses a store that doesn't.

| Store | Works? | A key that writes only one folder? |
| --- | --- | --- |
| Amazon S3 | Yes | Yes, with an [IAM policy](serverless-aws.md) |
| Cloudflare R2 | Yes | No. R2 tokens cover a whole bucket |
| Azure Blob Storage | Yes | Not tested. SAS tokens cover a whole container. Conditions on role assignments may work |
| Google Cloud Storage, with `gs://` | Yes | Not tested. IAM Conditions on object names may work |
| MinIO, RustFS, and other S3-compatible stores | If they pass the test | Depends on the store |
| Backblaze B2, DigitalOcean Spaces, Wasabi | They don't say. Run the test | Depends on the store |
| Google Cloud Storage through its S3 address | No. Use `gs://` | |
| A folder on this machine | Yes, for one machine | Not needed |

Where a key can't be limited to one folder, you have two choices. Share one key, and accept that anyone can write as anyone else. Or give each person a bucket or container of their own, and accept that nobody sees anyone else's sessions.

## Your owner name

Your owner name is your folder in the bucket, `owners/<owner>/`. Seshi uses the first of these that is set, in lowercase:

1. `serverless.owner`, which `seshi init --serverless --owner` sets
2. `user` in your [CLI config](config-cli.md)
3. Your username on this computer

Some names can't be folder names. If yours starts with something other than a letter or digit, contains characters other than letters, digits, and `. _ @ + -`, or is longer than 128 characters, Seshi uses `h-` and 20 hex digits instead.

`seshi whoami` prints the result. An admin needs exactly that name for your key's permissions.

## Which key Seshi uses

Seshi takes the first of these it finds:

1. `[store].credentials` in the file that `serverless.config` names
2. The key that `seshi init --serverless` saved
3. Your environment

   | Store | What Seshi reads |
   | --- | --- |
   | S3 | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN`, or the same with `S3_` |
   | R2 | The same with `R2_` |
   | Azure | `AZURE_STORAGE_KEY`, `AZURE_STORAGE_SAS_TOKEN`, or `AZURE_STORAGE_CONNECTION_STRING`, then workload identity |
   | Google Cloud | Your `gcloud auth application-default login`, or `GOOGLE_APPLICATION_CREDENTIALS` |

4. On AWS, the role of the machine or container

`init` saves the key in `credentials.json`, in plain text that only your user can read. You can [use the OS keychain](config.md#credential-storage) instead. The key is saved before the bucket is tested, so it stays there even if `init` then fails.

If your key expires, as session tokens do, don't save it. Leave the prompt empty and supply the key through your environment. `init` does save a session token if it finds one, and uploads stop when it expires.

## Search

Each laptop keeps its own search index. Set what goes into it under `[search]` in your [CLI config](config-cli.md#serverless-mode):

| `scope` | What you can search |
| --- | --- |
| `"mine"` | Your own sessions. Required if your key can read only your folder |
| `"visible"` | Yours, and everyone's `org` sessions. The default |
| `"all"` | Every session your key can read |

If you change `scope` or your owner name, Seshi builds the index again.

A search first picks up what you uploaded from this machine, so a session you sent a moment ago is included. It can miss what teammates uploaded in the last 30 seconds. The first search builds the whole index, which can take a while in a large bucket. To turn search off, set `enabled = false`. Your index file stays on disk.

`seshi sql` works too, on the same sessions and [over the last 30 days by default](sql.md). There is no change feed for the whole organization in this mode. A reader with a key for the whole bucket can [follow each owner's folder](../spec/layout.md#reading).

### Include private sessions

Commands leave out other people's private sessions unless you pass `--include-private`. It shows only what your key can read.

- `seshi sessions ls`, `read`, `show`, and `export` read the bucket, so the flag works with any scope.
- `seshi search`, `seshi sql`, and `seshi sessions recent` read the index, so set `scope = "all"` first. Otherwise they exit with code `3`.
- `seshi mcp --include-private` starts with any scope, and each tool follows the rules above.

## What runs in the background

The uploader also looks after the laptop's part of the bucket. It works while it is running. Hooks start it, and `seshi capture install --service` [keeps it running](capture-agents.md#keep-the-uploader-running).

| Task | How often |
| --- | --- |
| Check for new [shared settings](serverless-admin.md#change-shared-settings), and the bucket's minimum version and mode | Every 5 minutes |
| Bring the search index up to date | At most once a minute. If it fails, for example on a full disk, Seshi tries again after a minute, then waits twice as long each time, up to four minutes |
| Delete old records of drops and failures from this laptop, as set in [`[records]`](config-server.md#how-long-to-keep-operational-records-records) | Every 6 hours |
| Delete trace files in your folder that no session uses and that are over an hour old | Daily, if the store supports conditional deletes |
| Run the storage test | Daily |

## What a laptop writes and keeps

A laptop writes only to `owners/<owner>/` in the bucket. Everything else in there, such as the shared settings, takes an admin's key.

It keeps the rest in `~/.local/state/seshi/serverless/<id>/`, with one folder for each bucket. There you find a copy of the shared settings, the result of the storage test, the times each background task last ran, and the records of sessions that model review dropped or that failed.

```sh
seshi sync dropped upload    # Sessions that review dropped, and why
seshi sync failed upload     # Sessions that couldn't be stored, and why
seshi sync prune             # Delete records older than 30 days
```

The other `seshi sync` commands, `seshi workers`, and `seshi tokens` need a server.

## The storage test

`seshi init --serverless` and `seshi doctor` check that your store handles conditional writes. The test writes a small file to your own folder, tries to overwrite and delete it in ways that must fail, and removes it.

| Result | What Seshi does |
| --- | --- |
| Conditional uploads don't work | `init` refuses the store. `doctor` reports a failure and names what is missing |
| Only conditional deletes don't work | Everything works except the daily cleanup of unused trace files. `doctor` warns you |
