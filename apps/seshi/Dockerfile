# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# check=error=true

# The seshi server image, built from the one compiled binary (X2.2): the build stage compiles
# `seshi` with Bun for the target platform, and the final image holds that binary and nothing
# of Bun, Node or node_modules. It is the server build (`build-binary.ts --server`,
# apps/seshi/src/main-server.ts): the same seshi with the LanceDB search backend
# (`[search] backend = "lance"`, F10.6), whose native library (stripped by the build) adds
# about 180 MB on amd64 and 280 MB on arm64 that laptops' binaries do not carry. Build from
# the repository root, since the app depends on the workspace packages beside it:
#   docker build -f apps/seshi/Dockerfile -t seshi .
# Multi-platform builds (linux/amd64, linux/arm64) cross-compile on the build machine, so no
# emulation runs the build.
#
# Releases (ci.yml's image job) ship the GitHub release's own Linux server binaries
# (seshi-server-linux-*.tar.gz) instead of compiling again: they are unpacked to
# dist/docker/linux-<amd64|arm64>/ and the build is given `--build-arg BINARY=prebuilt`
# (BuildKit skips the stage it does not use).
#
# `--build-arg VARIANT=sql` builds the -sql image instead: the -sql server build
# (`build-binary.ts --sql`, apps/seshi/src/main-server-sql.ts), which carries DuckDB for `sql` on
# a LanceDB index, with DuckDB's library and its `lance` extension in /opt/seshi/duckdb/ beside
# the binary (docs/search.md). Prebuilt, it takes seshi-server-sql-linux-*.tar.gz unpacked to
# dist/docker/linux-<amd64|arm64>-sql/. The default image carries none of it.

# Where the binary comes from: `build` (compile it here) or `prebuilt` (dist/docker/).
ARG BINARY=build
# Which server build: empty (LanceDB) or `sql` (LanceDB and DuckDB).
ARG VARIANT=

FROM --platform=$BUILDPLATFORM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS build
ARG TARGETARCH
WORKDIR /src

# Install dependencies from workspace manifests only so source edits reuse this layer, and
# keep `ARG VARIANT` below the install and source copies so building the default and `-sql`
# images back-to-back shares them. The install takes LanceDB's (and DuckDB's) native package
# for the target, not the build machine (--os, --cpu), since the binary carries it.
COPY --parents \
  package.json \
  bun.lock \
  patches \
  apps/*/package.json \
  packages/ts/**/package.json \
  integrations/*/package.json \
  ./
RUN --mount=type=cache,id=seshi-bun-cache,target=/root/.bun/install/cache \
  set -eu; \
  case "$TARGETARCH" in \
    amd64) cpu=x64 ;; \
    arm64) cpu=arm64 ;; \
    *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  bun install --frozen-lockfile --production --ignore-scripts --os=linux --cpu="$cpu"

COPY apps ./apps
COPY packages/ts ./packages/ts
COPY integrations ./integrations
COPY scripts/build-binary.ts scripts/duckdb-extensions.json ./scripts/
COPY brand/glyph/seshi-glyph-badge.svg ./brand/glyph/

# x64 uses the baseline build, which runs on CPUs without AVX2 (and under emulation). The
# -sql build downloads the `lance` extension into the cache mount and checks it against
# scripts/duckdb-extensions.json.
ARG VARIANT
RUN --mount=type=cache,id=seshi-bun-cache,target=/root/.bun/install/cache \
  --mount=type=cache,id=seshi-duckdb-extensions,target=/src/node_modules/.cache/seshi-duckdb-extensions \
  set -eu; \
  case "$TARGETARCH" in \
    amd64) target=bun-linux-x64-baseline ;; \
    arm64) target=bun-linux-arm64 ;; \
    *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
  esac; \
  case "$VARIANT" in \
    "") build=--server ;; \
    sql) build=--sql ;; \
    *) echo "unknown VARIANT: $VARIANT (empty, or sql)" >&2; exit 1 ;; \
  esac; \
  bun run scripts/build-binary.ts "$build" --target "$target" --outfile /out/seshi; \
  chmod 0755 /out/seshi; \
  if [ "$TARGETARCH" = "$(dpkg --print-architecture)" ]; then /out/seshi --version; fi

FROM scratch AS prebuilt
ARG TARGETARCH
ARG VARIANT
COPY dist/docker/linux-$TARGETARCH${VARIANT:+-$VARIANT}/ /out/

FROM $BINARY AS binary

FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS runtime
ARG TARGETARCH
# Take the distro's security fixes at build time, and CA certificates for any tool that reads
# the system store. Pin both uid 1000 and gid 999 explicitly so the Docker kit's TMPDIR tmpfs
# and the Helm chart's podSecurityContext never drift if a base image update adds a system
# group. The binary lives in /opt/seshi/, owned by root:root (read-only to uid 1000), with
# anything it needs beside it (the -sql image's duckdb/), and is on PATH as
# /usr/local/bin/seshi; it finds duckdb/ beside its real path.
RUN --mount=type=cache,id=seshi-apt-cache-$TARGETARCH,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=seshi-apt-lists-$TARGETARCH,target=/var/lib/apt/lists,sharing=locked \
  set -eu; \
  rm -f /etc/apt/apt.conf.d/docker-clean; \
  DEBIAN_FRONTEND=noninteractive apt-get update; \
  DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends; \
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates; \
  groupadd --system --gid 999 seshi; \
  useradd --system --uid 1000 --gid 999 --home-dir /data --no-create-home --shell /usr/sbin/nologin seshi; \
  install -d -o 1000 -g 999 -m 0755 /data; \
  ln -s /opt/seshi/seshi /usr/local/bin/seshi

COPY --link --from=binary /out/ /opt/seshi/

LABEL org.opencontainers.image.title="seshi" \
  org.opencontainers.image.description="Capture, ingest, redact, store and search coding-agent sessions" \
  org.opencontainers.image.url="https://github.com/dosu-ai/seshi" \
  org.opencontainers.image.source="https://github.com/dosu-ai/seshi" \
  org.opencontainers.image.licenses="MIT" \
  org.opencontainers.image.vendor="Dosu"

# Settings come from SESHI_* env or a mounted /etc/seshi/seshi.toml (docs/config.md); the
# server listens on :7200 unless server.listen says otherwise, and runs the api and worker
# roles unless --roles or server.roles says otherwise (X7.1). /data exists owned by 1000:999
# for SESHI_STORE__URL=file:///data or a local SQLite search index; no VOLUME is declared so
# bucket-backed deployments and one-off commands do not leak anonymous volumes.
EXPOSE 7200
# Numeric UID:GID satisfies Kubernetes runAsNonRoot: true even without an explicit runAsUser.
USER 1000:999
WORKDIR /data
STOPSIGNAL SIGTERM

# The image has no curl: the binary asks /healthz itself, on server.listen's port. Every 30 s
# (2 s during the 60 s start period on Docker Engine 25+); 5 retries outlast a 120 s normalize.
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --start-interval=2s --retries=5 \
  CMD ["seshi", "healthcheck"]

ENTRYPOINT ["seshi"]
CMD ["serve"]
