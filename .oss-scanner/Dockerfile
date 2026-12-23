# The image Anthropic's OSS Scanner (https://github.com/anthropics/oss-scanner) scans seshi in.
# It is built with network, from the repository root, and used without any, so everything a build
# or a test fetches is fetched here. It is not the image seshi ships (apps/seshi/Dockerfile).
#   docker build -f .oss-scanner/Dockerfile -t seshi-scan .
# threat_model.md, beside this file, says how to run the tests and a server in it.

FROM ghcr.io/astral-sh/uv:0.14.0 AS uv

# Node 24, as in CI: the GitHub Action and the npm launcher run under it, and their tests skip
# without it.
FROM node:24-trixie
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    git jq procps python3 unzip zip
COPY --from=uv /uv /usr/local/bin/

COPY . /src
WORKDIR /src

# The Bun that .bun-version pins, as /usr/local/bin/bun.
RUN curl -fsSL https://bun.sh/install -o /tmp/install-bun.sh \
  && BUN_INSTALL=/usr/local bash /tmp/install-bun.sh "bun-v$(cat .bun-version)" \
  && bun install --frozen-lockfile

# The Python client and its test tools, in packages/py/client/.venv.
RUN cd packages/py/client && uv sync --locked

# DuckDB's lance extension, which the sql tests otherwise download on first use.
RUN bun -e 'const { lanceExtensions } = await import("/src/packages/ts/search/sql/src/testing.ts"); await lanceExtensions();'

# This machine's release, in dist/release: the binary laptops run, the server's (with LanceDB, and
# with DuckDB as well) and the Cursor extension. It also leaves the Bun these compile for and vsce
# in Bun's caches, where the release tests look for them.
RUN bun run release:build --target host

# Sign-in, access and the HTTP API: enough to show the image works. A failure does not stop the
# build.
RUN bun run test packages/ts/auth packages/ts/api tests/api \
  || echo "WARNING: some tests failed"
