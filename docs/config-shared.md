# Change settings on a running server

You can change data settings, such as sources and redaction rules, without a new deployment. The way to do it depends on where your servers run:

| You run | Use |
| --- | --- |
| One server, on a machine whose files you can change | [Drop-in files](#add-settings-with-drop-in-files) |
| Several servers that share a bucket but no disk, such as on Kubernetes or Cloud Run | [Settings in the bucket](#keep-settings-in-the-bucket) |
| No server, only laptops that write to a bucket | [Shared settings](serverless-admin.md#change-shared-settings) in serverless mode |

With one server, stay with files. You can check them with `seshi config check` and keep them in version control.

## Add settings with drop-in files

Put `.toml` files in a `seshi.d` folder beside the config file. For `/etc/seshi/seshi.toml`, that is `/etc/seshi/seshi.d/`. A tool can then add its own file without editing yours:

```toml
# /etc/seshi/seshi.d/50-payroll.toml
[capture]
exclude = ["acme/payroll"]
```

[Reload](config.md#reloading) the server to apply it. Seshi reads the files in name order and adds their entries after those in the main file.

- **A drop-in can only add** to `[[sources]]`, `redaction.packs`, `capture.exclude`, and `capture.redact_tool_calls`. Anything else in it is an error.
- **Every source needs its own `id`** across all the files.
- **Seshi skips** files whose names start with `.` or don't end in `.toml`. Write to a name like that first, then rename the file, so Seshi never reads half of it.

Seshi reads drop-ins only when it has a config file to find them beside.

## Keep settings in the bucket

With `runtime_config = "store"`, an admin changes settings through the API, and every server that shares the bucket picks them up in about 10 seconds.

1. Set this in the config of every server, and restart them:

   ```toml
   [server]
   runtime_config = "store"

   [secrets.keys]
   k1 = { env = "SEAL_KEY" }   # 32 or more characters, such as from: openssl rand -hex 32
   ```

   You need the key only to save [sources](#save-a-source) or [review keys](#save-a-review-key) that contain secrets. Every server needs the same one.

2. Change a setting. The token needs the `sources:admin` scope, which admins have:

   ```sh
   curl -X PATCH https://seshi.acme.internal/v1/admin/config \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -d '{"set": {"filter.min_chars": 2000}}'
   ```

3. Wait until every server has it. The answer says `"converged": true`:

   ```sh
   curl "https://seshi.acme.internal/v1/admin/config?wait=30s" \
     -H "Authorization: Bearer $ADMIN_TOKEN"
   ```

`set` takes a setting's path and its new value. A list you set replaces the list in the bucket, so send every entry. `unset` takes a list of paths to remove.

Seshi checks each change before it writes it. A bad one gets `422 invalid`, with the reasons in `error.problems`, and nothing changes.

### What you can change

| Setting | Request |
| --- | --- |
| `default_visibility`, `[filter]`, `[redaction]`, `[review]`, `[records]`, `[capture]` | `PATCH /v1/admin/config` |
| Rule packs and prompt files | `PUT /v1/admin/config/files/<name>`, such as `packs/acme.toml`. Up to 1 MiB |
| One source | `PUT /v1/admin/sources/<id>` |
| One review key | `PUT /v1/admin/review/keys/<name>` |

`DELETE` removes a file, a source, or a key. Seshi refuses with `409 in_use` if a setting still needs it. Everything else, such as `[store]`, `[auth]`, and `[limits]`, comes only from the server's own files, variables, and flags.

You can also edit the settings as files. `seshi admin config pull` writes them to a folder, and `seshi admin config push` checks them and writes them back. These commands use the bucket's own keys instead of the API. If someone changed the settings after your pull, `push` exits with code `6`, and you pull again.

### What wins

- **A server's own files, variables, and flags win.** If one of them sets a value, the API refuses to change it, with `409 locked`. `GET /v1/admin/config` lists these under `locked`.
- **Three lists add up.** `redaction.packs`, `capture.exclude`, and `capture.redact_tool_calls` hold the entries from your files and then those from the bucket. Nobody can remove your files' entries through the API. If a variable or a flag sets the list, the bucket's entries don't count.
- **Review policies don't add up.** If your files have any, Seshi ignores the ones in the bucket.
- **A source in your files wins** over one in the bucket with the same `id`. The API refuses to change it, with `409 file_owned`.

`seshi config show --origin` shows where each value comes from. With settings in the bucket, it needs the bucket's credentials.

### Save a source

Send the source's settings as JSON, with its secrets as plain text:

```sh
curl -X PUT https://seshi.acme.internal/v1/admin/sources/datadog-prod \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"type": "datadog", "api_key": "…", "app_key": "…"}'
```

Seshi encrypts each secret with your key from [`[secrets]`](config-server.md#keys-for-sealed-secrets-secrets) before it writes the source to the bucket. Without such a key, it answers `422 sealing`. No request returns the secret again. You see only whether it is set, a short fingerprint, and when it changed. The request replaces the whole source, so to change one setting, send all the others too. You can leave out the secrets. Seshi keeps the ones it has, as long as `type` is the same.

A source in the bucket can't use `{ env = … }` or `{ file = … }`. Otherwise, anyone with an admin token could make the server send its own variables and files to an address of their choice. Keep a source like that in the server's file.

### Save a review key

[Model review](config-review.md) can use a key that you save this way:

```sh
curl -X PUT https://seshi.acme.internal/v1/admin/review/keys/anthropic-prod \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"value": "sk-ant-…"}'
```

A policy then names it with `api_key = { stored = "anthropic-prod" }`. Save the key first, because Seshi refuses a policy whose key doesn't exist. Names use lowercase letters, digits, and dashes.

Laptops in serverless mode can't read these keys. They use their own, from `seshi review key set <provider>`.

### Replace the encryption key

1. Add the new key to `secrets.keys`, set `secrets.key_id` to its name, and keep the old key. Restart every server.
2. Encrypt everything again with the new key:

   ```sh
   curl -X POST https://seshi.acme.internal/v1/admin/secrets/reseal \
     -H "Authorization: Bearer $ADMIN_TOKEN"
   ```

3. If the answer lists anything under `changed`, someone edited it at the same time. Run the request again.
4. Remove the old key from `secrets.keys`, and restart.

> [!WARNING]
> Don't remove the old key before step 3 is done. Seshi stops a source whose secrets it can't read. If it can't read a review key, it refuses all the settings in the bucket, and a server that restarts then doesn't start.

## How servers stay in step

- **The server you call** applies a change at once. The others look every `server.config_poll`, which is 10 seconds by default.
- **After a server has been idle,** it looks for new settings before it answers a request, and waits up to 2 seconds for them.
- **If new settings don't load,** a running server keeps the last ones that did, and shows the error in `GET /v1/admin/config`.
- **A server doesn't start** if it can't read the settings in the bucket. That way, it never stores sessions without your organization's rules.

To avoid overwriting another admin's change, send the `ETag` you read in an `If-Match` header. If the settings have changed since, you get `412 precondition_failed`. `If-None-Match: *` writes only if nothing is there yet.

<details>
<summary>Where the settings are in the bucket</summary>

| Path | What it holds |
| --- | --- |
| `config/seshi.toml` | Settings from `PATCH /v1/admin/config` |
| `config/packs/…` and other files under `config/` | Rule packs and prompt files |
| `runtime/sources/<id>.json` | One source, with encrypted secrets |
| `runtime/review-keys/<name>.json` | One encrypted review key |
| `runtime/instances/<process>.json` | What each server is running |

Laptops in serverless mode read `config/` too, so both modes share those settings. They never read `runtime/`. A rule pack or prompt that these settings name must be inside `config/`, and secrets can't use `{ file = … }`.

</details>
