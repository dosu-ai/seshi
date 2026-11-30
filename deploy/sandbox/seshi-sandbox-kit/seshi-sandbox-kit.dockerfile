# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The kit's content: the seshi binary from a GitHub release, checked against the release's
# committed SHA-256 digests (written by scripts/release/sandbox-digests.ts during release) and
# SHA256SUMS, and the seshi-sandbox helper, laid onto scratch so the overlay lands on any agent
# image. The fetch stage runs on the build platform and never runs the binary it downloads, so
# a multi-platform build needs no emulation.
FROM --platform=$BUILDPLATFORM debian:bookworm-slim@sha256:734a72b3d6142a71993b4bc580ca01d8ca687f77a2c422d96a961d3376b179bc AS fetch
ARG SESHI_VERSION
ARG SESHI_SHA256_AMD64=4e0f344785271adddae8c53ed9e5fde9c1e818744e0e344cb964f8bf46ee77c2
ARG SESHI_SHA256_ARM64=1603b7627f3365d689d2e0d5d5fddac96e86327f336aaf9ad86d6b84452ebba7
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    test -n "$SESHI_VERSION"; \
    case "$TARGETARCH" in \
      amd64) arch=x64; expected="$SESHI_SHA256_AMD64" ;; \
      arm64) arch=arm64; expected="$SESHI_SHA256_ARM64" ;; \
      *) echo "seshi ships no Linux binary for $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    test -n "$expected"; \
    base="https://github.com/dosu-ai/seshi/releases/download/v${SESHI_VERSION}"; \
    cd /tmp; \
    curl --proto '=https' --tlsv1.2 -fsSLO "$base/seshi-linux-$arch.tar.gz"; \
    printf '%s  %s\n' "$expected" "seshi-linux-$arch.tar.gz" | sha256sum -c -; \
    curl --proto '=https' --tlsv1.2 -fsSLO "$base/SHA256SUMS"; \
    grep " seshi-linux-$arch\.tar\.gz\$" SHA256SUMS | sha256sum -c -; \
    mkdir -p /out/usr/local/bin; \
    tar -xzf "seshi-linux-$arch.tar.gz" -C /out/usr/local/bin seshi
COPY seshi-sandbox /out/usr/local/bin/seshi-sandbox
# The archive keeps the uid of the machine that packed it, and a file's owner can rewrite it
# whatever its mode: hand everything to root.
RUN chmod 0755 /out/usr/local/bin/seshi /out/usr/local/bin/seshi-sandbox && chown -R 0:0 /out

FROM scratch
COPY --from=fetch /out/ /
