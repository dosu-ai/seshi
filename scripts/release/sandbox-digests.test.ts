import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AMD64_ARCHIVE,
  ARM64_ARCHIVE,
  parseLinuxArchiveDigests,
  SANDBOX_KIT_DOCKERFILE,
  syncSandboxKitDigests,
  updateSandboxKitDigests,
} from "./sandbox-digests";

const ROOT = resolve(import.meta.dirname, "../..");
const AMD64_OLD = "a".repeat(64);
const ARM64_OLD = "b".repeat(64);
const AMD64_NEW = "1".repeat(64);
const ARM64_NEW = "2".repeat(64);

const DOCKERFILE = `FROM --platform=$BUILDPLATFORM debian:bookworm-slim@sha256:${"0".repeat(64)} AS fetch
ARG SESHI_VERSION
ARG SESHI_SHA256_AMD64=${AMD64_OLD}
ARG SESHI_SHA256_ARM64=${ARM64_OLD}
ARG TARGETARCH
`;

const CHECKSUMS = [
  `${"9".repeat(64)}  install.sh`,
  `${ARM64_NEW}  ${ARM64_ARCHIVE}`,
  `${AMD64_NEW}  ${AMD64_ARCHIVE}`,
  `${"8".repeat(64)}  seshi-server-linux-x64.tar.gz`,
].join("\n");

describe("parseLinuxArchiveDigests", () => {
  it("reads the two Linux client archive digests from SHA256SUMS", () => {
    expect(parseLinuxArchiveDigests(CHECKSUMS)).toEqual({
      amd64: AMD64_NEW,
      arm64: ARM64_NEW,
    });
  });

  it("refuses SHA256SUMS missing either Linux archive or duplicating one", () => {
    expect(() => parseLinuxArchiveDigests(`${AMD64_NEW}  ${AMD64_ARCHIVE}\n`)).toThrow(
      new RegExp(`missing digest for ${ARM64_ARCHIVE}`),
    );
    expect(() => parseLinuxArchiveDigests(`${ARM64_NEW}  ${ARM64_ARCHIVE}\n`)).toThrow(
      new RegExp(`missing digest for ${AMD64_ARCHIVE}`),
    );
    expect(() =>
      parseLinuxArchiveDigests(`${CHECKSUMS}\n${AMD64_OLD}  ${AMD64_ARCHIVE}\n`),
    ).toThrow(new RegExp(`duplicate digest for ${AMD64_ARCHIVE}`));
  });
});

describe("syncSandboxKitDigests", () => {
  it("rewrites both pinned ARG lines and leaves the rest untouched", () => {
    const synced = syncSandboxKitDigests(DOCKERFILE, { amd64: AMD64_NEW, arm64: ARM64_NEW });
    expect(synced).toContain(`ARG SESHI_SHA256_AMD64=${AMD64_NEW}`);
    expect(synced).toContain(`ARG SESHI_SHA256_ARM64=${ARM64_NEW}`);
    expect(synced.replace(AMD64_NEW, AMD64_OLD).replace(ARM64_NEW, ARM64_OLD)).toBe(DOCKERFILE);
  });

  it("refuses missing or duplicated pins and malformed digests", () => {
    expect(() =>
      syncSandboxKitDigests("ARG SESHI_VERSION\n", { amd64: AMD64_NEW, arm64: ARM64_NEW }),
    ).toThrow(/0 SESHI_SHA256_AMD64 pins/);
    expect(() =>
      syncSandboxKitDigests(`${DOCKERFILE}${DOCKERFILE}`, { amd64: AMD64_NEW, arm64: ARM64_NEW }),
    ).toThrow(/2 SESHI_SHA256_AMD64 pins/);
    expect(() =>
      syncSandboxKitDigests(DOCKERFILE, { amd64: "not-a-digest", arm64: ARM64_NEW }),
    ).toThrow(/not a sha256 hex digest/);
  });

  it("matches the repository's real sandbox kit Dockerfile", () => {
    const source = readFileSync(join(ROOT, SANDBOX_KIT_DOCKERFILE), "utf8");
    const amd64 = /^ARG SESHI_SHA256_AMD64=([0-9a-f]{64})$/m.exec(source)?.[1];
    const arm64 = /^ARG SESHI_SHA256_ARM64=([0-9a-f]{64})$/m.exec(source)?.[1];
    expect(amd64).toMatch(/^[0-9a-f]{64}$/);
    expect(arm64).toMatch(/^[0-9a-f]{64}$/);
    expect(syncSandboxKitDigests(source, { amd64: amd64 as string, arm64: arm64 as string })).toBe(
      source,
    );
  });
});

describe("updateSandboxKitDigests", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "seshi-sandbox-digests-"));
    mkdirSync(join(root, "deploy/sandbox/seshi-sandbox-kit"), { recursive: true });
    writeFileSync(join(root, SANDBOX_KIT_DOCKERFILE), DOCKERFILE);
    writeFileSync(join(root, "SHA256SUMS"), `${CHECKSUMS}\n`);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("updates the Dockerfile in place from a SHA256SUMS file", async () => {
    const digests = await updateSandboxKitDigests(root, join(root, "SHA256SUMS"));
    expect(digests).toEqual({ amd64: AMD64_NEW, arm64: ARM64_NEW });
    const updated = readFileSync(join(root, SANDBOX_KIT_DOCKERFILE), "utf8");
    expect(updated).toContain(`ARG SESHI_SHA256_AMD64=${AMD64_NEW}`);
    expect(updated).toContain(`ARG SESHI_SHA256_ARM64=${ARM64_NEW}`);
  });
});
