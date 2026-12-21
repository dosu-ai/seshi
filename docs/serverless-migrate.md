# Switch modes

A bucket works the same way with a [server](server.md) and in [serverless mode](serverless.md), so you can move between them without copying anything. Every session stays where it is.

Use only one mode at a time. Neither one blocks the other. A server that finds a bucket marked as serverless starts and logs a warning, and a laptop that finds a bucket marked for a server warns you on every command.

## Move from serverless to a server

1. Set up a server for the same bucket. Create a config whose `store.url` is the bucket, then make the first credentials and [start it](server.md#run-a-server):

   ```sh
   seshi admin init --config seshi.toml
   seshi serve --config seshi.toml
   ```

   Copy the settings you want to keep from the [shared config](serverless-admin.md#change-shared-settings) into the server's own config. By default, a server reads only its own files. With [`server.runtime_config = "store"`](config.md#runtime-config-in-the-bucket-serverruntime_config--store), it reads the shared config too.

2. Mark the bucket:

   ```sh
   seshi admin mode server --config seshi.toml
   ```

3. On each laptop, delete the `[serverless]` section from the [CLI config](config-cli.md), then sign in. `seshi login` refuses to run while that section is there.

   ```sh
   seshi login --server https://seshi.acme.com
   ```

4. Revoke the laptops' bucket keys with your cloud provider.

> [!CAUTION]
> Don't skip the last step. Until you revoke a key, whoever has it can read and write the bucket directly, past everything the server enforces.

If people sign in under different names from the ones they used before, map the old owners to the new ones with [`auth.owner_aliases`](server-access.md#find-out-who-wrote-a-session).

## Move from a server to serverless

1. Stop the server.

2. Mark the bucket:

   ```sh
   seshi admin mode serverless --config seshi.toml
   ```

3. Put the settings that laptops should follow in the [shared config](serverless-admin.md#change-shared-settings), and [make a key for each person](serverless.md#example-aws-iam-policies).

   Anyone whose key can read the whole bucket can also read the sessions that were private on the server. If those must stay private, use the [policy that limits reads too](serverless-aws.md#read-and-write-only-your-own-folder).

4. On each laptop, run `init` with that person's key:

   ```sh
   seshi init --serverless --url s3://acme-sessions/seshi --region us-east-1 --owner alice
   ```

   Use the owner each person had on the server, as `seshi whoami` prints it, so that their earlier sessions stay theirs. Serverless mode makes owner names lowercase and ignores `auth.owner_aliases`, so someone whose ID on the server has capital letters starts a new folder.

[Other sources](server-jobs.md#sources), such as Datadog, stop, because they need a server. Your tokens and sources stay in the bucket, unused, in case you switch back.

## Move from an old `[local]` config

Before serverless mode had its name, it was called local mode. A CLI config with a `[local]` section still works. `local.config` names a server config whose `[store]` is the bucket, and `local.owner` is the owner.

1. See what the new section looks like:

   ```sh
   seshi config check --cli
   ```

2. Replace `[local]` with it, or let Seshi do that:

   ```sh
   seshi init --serverless --url <bucket>
   ```

   `init` leaves out the path to the old server config. If that file has settings or keys you still need, add it back as `config = "<path>"` under `[serverless]`.

Some things work differently from local mode:

- You act as yourself, not as the bucket's admin. `seshi sessions ls --owner bob` shows only Bob's `org` sessions, unless you add `--include-private`.
- New sessions record their owner as `claimed`, not `verified`.
- `seshi tokens` needs a server.
