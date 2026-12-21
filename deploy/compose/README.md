# seshi with Docker Compose

This folder runs the seshi server from its published image, `ghcr.io/dosu-ai/seshi`, with
Docker Compose. One container runs both server roles (api and worker) and keeps sessions on a
Docker volume. Two add-on files swap in a bundled S3-compatible bucket or put Caddy in front
for HTTPS. The repository root's `compose.yaml` is different: it builds the image from a
checkout, for working on seshi itself.

**You need Docker Engine 25 or later with Compose v2.24 or later** (`docker version`,
`docker compose version`). Engine 25 runs the health check's quick probe while the server
starts (an older one waits the full 30 s interval); Compose 2.24 reads `compose.tls.yaml`'s
`!reset`, which an older Compose may ignore without an error.
[docs/server.md](../../docs/server.md) covers what the server does, and
[docs/config.md](../../docs/config.md) lists every setting.

## Quick start

```sh
git clone --depth 1 --branch vX.Y.Z https://github.com/dosu-ai/seshi   # a release tag
cd seshi/deploy/compose
cp .env.example .env && chmod 600 .env
docker compose run --rm seshi config check     # reads .env as the server will
docker compose up -d --wait
docker compose exec seshi seshi admin init     # prints the first admin token and the org key, once
```

The server answers on `http://127.0.0.1:7200`. Each release tag pins its own image version in
`compose.yaml`, so the tag you clone is the version you run. A release's image is published a
few minutes after its tag: if `up` or `pull` reports `manifest unknown` for a tag that is
minutes old, wait, or use the previous release. Keep the admin token and the org
key somewhere safe: `admin init` prints them once. Then, on each laptop:

```sh
seshi login --server https://seshi.example.com   # the org key, or sign in through your IdP
seshi capture install
```

Laptops need a URL they can reach, which is the next two sections.

## One `.env`, two readers

Compose reads `.env` for the kit's own variables (`KIT_IMAGE_TAG`, `KIT_HOST_PORT`,
`KIT_SITE_ADDRESS` and the rest, listed at the top of `.env.example`). The container reads the
same file for its `SESHI_*` settings. The server stops at boot on a `SESHI_*` name that is not a
setting, so the kit's variables start with `KIT_`, never `SESHI_`, and you should not invent one.

Compose takes a variable exported in your shell over the same name in `.env`. The `KIT_` prefix
keeps a stray `IMAGE_TAG` or `BIND_ADDRESS` in your shell out of the kit; if you export a `KIT_*`
name, it wins over `.env`, so check `env | grep ^KIT_` when the kit does not do what `.env` says.

Leave `SESHI_SERVER__LISTEN` unset. The container listens on 7200; `KIT_HOST_PORT` changes the
port on the host.

## Where sessions go

**The volume (default).** `SESHI_STORE__URL=file:///data` keeps sessions on the `seshi_data`
volume, which survives `docker compose down` and container recreation, but not `down -v`. Back
it up with the commands below, run in this folder:

- They ask Docker which volume the service has at `/data`, so they also back up a volume you
  brought from the root `compose.yaml` ([below](#moving-from-the-root-composeyaml)).
- They stop the server for the copy, so no upload changes the store halfway through it, and
  start it again whether the copy worked or not.
- The container writes the archive to its output, and your shell writes it to a new file only
  you can read (it holds every transcript), then moves it into place. A backup that fails
  leaves an earlier one of the same name as it was.

```sh
svc=seshi   # bucket, for the bundled bucket's volume (add the same -f files to each compose)
vol=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' \
  "$(docker compose ps -aq "$svc")")
test -n "$vol" && docker compose stop seshi &&
  (umask 077 && out="$vol-$(date +%F).tgz" && tmp=$(mktemp "$out.XXXXXX") &&
    if docker run --rm -v "$vol:/data:ro" \
      debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 \
      tar -C /data -czf - . > "$tmp"; then mv "$tmp" "$out"; else rm -f "$tmp"; false; fi) ||
  echo "backup failed" >&2
docker compose start seshi
```

To restore, unpack an archive into an empty volume while the server is stopped (tar adds to a
volume that has files, and keeps the ones the archive lacks). `docker compose create` makes
the volume and the stopped container, on a new host or after `docker compose down -v`:

```sh
docker compose create
vol=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}' \
  "$(docker compose ps -aq seshi)")
docker run --rm -i -v "$vol:/data" \
  debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 \
  tar -C /data -xzpf - < "$vol-YYYY-MM-DD.tgz"
docker compose up -d --wait
```

**A bucket you already have.** Set `SESHI_STORE__URL` to `s3://bucket/prefix`,
`r2://bucket/prefix`, `az://container/prefix` (Azure Blob Storage), or `gs://bucket/prefix`
(Google Cloud Storage) in `.env`, with the region, account id, or account name and the
credentials beside it (or the cloud's standard environment variables or workload identity;
[docs/config.md](../../docs/config.md#store) lists each). `.env.example` shows the lines.
On an EC2 instance with an IAM instance profile, omit `SESHI_STORE__CREDENTIALS__*`,
`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN`, set `SESHI_STORE__REGION`,
and set the instance's IMDSv2 hop limit (`HttpPutResponseHopLimit`) to `2` or higher so the
container can reach `169.254.169.254`.
With the default SQLite search backend, the `/data` volume only holds the search index, which
the server rebuilds from the bucket if it is lost.

**The bundled bucket.** `compose.bucket.yaml` adds RustFS, an S3-compatible server, and creates
the bucket on first start:

```sh
# in .env: KIT_BUCKET_ACCESS_KEY=$(openssl rand -hex 16), KIT_BUCKET_SECRET_KEY=$(openssl rand -hex 32)
docker compose -f compose.yaml -f compose.bucket.yaml up -d --wait
```

Its store settings override any `SESHI_STORE__*` lines in `.env`, but not a mounted
`seshi.toml` ([below](#a-config-file)): delete that file's `[store.credentials]` table when you
switch to the bundled bucket, or the server refuses another cloud's key (an Azure `account_key`,
say) beside RustFS's and stops at boot. All of its data sits on one
volume on one machine, so use it to try the bucket layout or on a host with no cloud bucket,
and back up its volume with the commands above, with `svc=bucket`.

## HTTPS

Transcripts reach the server before redaction, so put TLS in front of it before laptops send
anything over a network.

**Caddy, bundled.** Point a DNS name at the host, open ports 80 and 443, then:

```sh
# in .env: KIT_SITE_ADDRESS=seshi.example.com
docker compose -f compose.yaml -f compose.tls.yaml up -d --wait
docker compose -f compose.yaml -f compose.tls.yaml port seshi 7200   # must print nothing
```

With this add-on Caddy is the only service that publishes ports on the host: seshi publishes
none, whatever `KIT_BIND_ADDRESS` says. That relies on `!reset`: a Compose older than 2.18
ignores it without an error and leaves seshi's plain-HTTP port published beside Caddy, which
is why the last command above must print nothing (or `:0`). Containers on the same Docker
network, and on Linux the host itself, can still reach seshi on its container address, so keep
untrusted containers off this project's network.

Caddy gets a certificate for the name from a public CA (Let's Encrypt, or ZeroSSL as a
fallback) and renews it. Keep the `seshi_caddy-data` volume, which holds the certificates.
`KIT_SITE_ADDRESS=localhost` uses Caddy's own CA instead, which is enough to try it. Caddy sets
no response timeout and no body limit by default, so long uploads go through. It also sends
`Strict-Transport-Security` (one year), so a browser that has visited the name keeps to HTTPS
for it; with `localhost`, that includes other local servers on that name.

Keep `KIT_SITE_ADDRESS` a bare DNS name. A value starting with `http://`, or ending in `:80`,
makes Caddy serve plain HTTP with no certificate. A bare IP address (like `localhost`, or a
`.local` or `.internal` name) gets a certificate from Caddy's own CA, which laptops do not
trust; any other name must resolve to this host from the internet for a public one. Leave
`KIT_HTTP_PORT` and `KIT_HTTPS_PORT` at 80 and 443 too: a public certificate needs both, and
Caddy's HTTP-to-HTTPS redirect names port 443 whatever the host publishes.

**Your own proxy or load balancer.** Set `KIT_BIND_ADDRESS=0.0.0.0` (or the address your proxy
reaches) and give the proxy a request timeout of 120 seconds or more: a large transcript can
take that long to normalize.

To use an add-on every time without the `-f` flags, set it in `.env`:
`COMPOSE_FILE=compose.yaml:compose.tls.yaml` (separate the files with `;` on Windows).

## A config file

Settings that do not fit in env, such as sources, labels or rule packs, go in a `seshi.toml`:

```sh
mkdir config && cp ../../seshi.example.toml config/seshi.toml   # then edit it
```

Uncomment the `./config:/etc/seshi:ro` line in `compose.yaml` and recreate the container with
`docker compose up -d`. Env settings still win over the file. After editing the file, reload it
with `docker compose kill -s HUP seshi`; the server logs what the reload changed, or why it
refused the file. Mount
the directory, not the single file: many editors save by replacing the file, and a single-file
mount keeps showing the old one.

## Secrets as files

A secret setting (a token, a key, a bucket credential) can be read from a file by adding
`__FILE` to its name, such as
`SESHI_STORE__CREDENTIALS__SECRET_ACCESS_KEY__FILE=/run/secrets/bucket-secret-key`. Mount the
file into the container (a Compose `secrets:` entry or a read-only bind mount) and make it
readable by uid 1000, which the server runs as.

## Search and SQL

By default the server keeps a local SQLite search index on `/data` and supports both keyword
search and `seshi sql`. To keep a shared LanceDB search index in the bucket instead, set
`SESHI_SEARCH__BACKEND=lance` in `.env` ([docs/search.md](../../docs/search.md#a-shared-index-lancedb)):
the published image carries LanceDB's native library.

To also run `seshi sql` (`POST /v1/sql`) over a LanceDB index, switch to the `-sql` image tag
in `.env`, which bundles DuckDB and its `lance` extension beside the binary
([docs/search.md](../../docs/search.md#sql-on-a-lancedb-index)):

```sh
# in .env
KIT_IMAGE_TAG=X.Y.Z-sql      # the version compose.yaml pins, with -sql
SESHI_SEARCH__BACKEND=lance
```

The server starts its `sql` workers in the background as it starts, one at a time, and each
loads DuckDB and its `lance` extension, which takes a few seconds (longer on a busy host). A
query sent before then waits for the first worker. Before any of that, a query sent while the
index is still being built is answered `503` (`index_unavailable`, with `Retry-After`) at once:
retry it. A query that waits for a cold worker can take up to about 80 s
([search.md](../../docs/search.md#sql-on-a-lancedb-index)); the TLS add-on's Caddy sets no
response timeout, but a proxy of your own in front may need a longer one for `/v1/sql`.

## Upgrading

Check out the newer release tag and run:

```sh
docker compose pull && docker compose up -d --wait
```

To pin a version without changing the checkout, set `KIT_IMAGE_TAG=X.Y.Z` (or
`KIT_IMAGE_TAG=X.Y.Z-sql`) in `.env`, or `KIT_IMAGE_TAG=X.Y.Z@sha256:…` to pin the exact image.
The release notes say when an upgrade needs more than this.

## What the kit sets, and what it leaves alone

The `seshi` container runs as uid 1000 with a read-only root filesystem. `/data` (the volume),
`/tmp` (in memory, `noexec`, 64 MiB), and `/var/tmp/seshi` (`TMPDIR`, in memory, 512 MiB, owned
by the server with mode 700, and `exec` so the compiled binary can load embedded native addons
such as LanceDB and DuckDB) are its only writable paths. It drops every Linux capability, cannot
gain new privileges, and publishes its port on loopback unless `KIT_BIND_ADDRESS` says
otherwise. On Docker Engine before 28.0, other Linux hosts on the same network segment can still
reach a port published on `127.0.0.1`: upgrade Docker, or firewall the host. RustFS and its
bucket-init drop every capability too, and third-party images are pinned by digest. Every
service's log is rotated on the host (Docker's `local` driver, five files of 20 MiB).

The health check runs `seshi healthcheck` every 30 seconds (every 2 while the server starts),
and marks the container unhealthy after five misses in a row. A large upload keeps the server
busy for a while, and the check outlasts the 120 seconds the worst one takes. It asks
`/healthz`, which says the server process answers and nothing more: a broken store or search
index leaves it green, so watch the log and `seshi workers status` as well.

### Sizing

`KIT_MEMORY_LIMIT` (default `4g`) caps the whole container, its two in-memory folders
included; `restart: unless-stopped` starts it again if the kernel kills it for passing the
cap. One upload may be 256 MiB, and the server holds a few copies of it while it works: three
concurrent 200 MiB uploads peaked at 1.4 GiB, of which about 270 MiB is the LanceDB addon
unpacked in `TMPDIR`. 4 GiB leaves room for several at once.

The `-sql` image adds the `sql` workers: 2 processes by default, each allowed 2 GiB before the
watchdog kills it (`[search.sql] workers` and `worker_memory`,
[docs/config-search.md](../../docs/config-search.md#workers-and-memory)). In the worst case they alone fill 4 GiB, so with
`-sql` raise `KIT_MEMORY_LIMIT` to `8g`, or lower `SESHI_SEARCH__SQL__WORKER_MEMORY` (and
`SESHI_SEARCH__SQL__MEMORY`, DuckDB's own limit, below it). A host with less memory than the cap
gets no protection from it; set it below what the host has.

## Day two

```sh
docker compose logs -f seshi                       # the server's log
docker compose exec seshi seshi workers status     # background jobs and the worker heartbeat
docker compose exec seshi seshi store check        # the store answers, and is marked for this server
docker compose exec seshi seshi tokens list        # tokens, once you are signed in as an admin
```

## Moving from the root `compose.yaml`

The root file names its service `seshi` and its volume `seshi-data`, under a project
named after your checkout's folder. To keep a `file://` store from it, point this kit's `data`
volume at the old one with a `compose.override.yaml` beside `compose.yaml`:

```yaml
volumes:
  data:
    external: true
    name: seshi_seshi-data   # docker volume ls shows the real name
```

Compose reads `compose.override.yaml` on its own when you give no `-f` flags. With `-f` or
`COMPOSE_FILE`, add it to the list yourself.

## More than one instance

The server has two roles, `api` and `worker` (`seshi serve --roles`). API instances can scale
out over a shared bucket, with exactly one worker running. With the default SQLite search
backend each API instance keeps its own local search index; with `search.backend = "lance"`
the worker maintains one shared LanceDB index in the bucket that every API instance reads.
Running multiple instances takes a load balancer and an orchestrator, which this kit does not
try to be. [docs/server.md](../../docs/server.md) explains the roles.
