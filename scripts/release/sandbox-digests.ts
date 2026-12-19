/** Writes the release's Linux archive SHA-256 digests (amd64 and arm64) from SHA256SUMS into
 * the Docker Sandboxes kit's Dockerfile (deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.dockerfile),
 * so building the kit checks downloaded archives against git-committed digests rather than
 * trusting SHA256SUMS fetched alongside the binary alone. Exported for its test. */

import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { targetById } from "./targets";

export const SANDBOX_KIT_DOCKERFILE =
  "deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.dockerfile";

export const AMD64_ARCHIVE = targetById("linux-x64").asset;
export const ARM64_ARCHIVE = targetById("linux-arm64").asset;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const AMD64_PIN = /^(ARG SESHI_SHA256_AMD64=)[0-9a-f]{64}$/gm;
const ARM64_PIN = /^(ARG SESHI_SHA256_ARM64=)[0-9a-f]{64}$/gm;

export interface SandboxKitDigests {
  amd64: string;
  arm64: string;
}

export function parseLinuxArchiveDigests(checksumsText: string): SandboxKitDigests {
  const found = new Map<string, string>();
  for (const raw of checksumsText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line);
    if (!match) continue;
    const [, digest, name] = match;
    if (name === AMD64_ARCHIVE || name === ARM64_ARCHIVE) {
      if (found.has(name)) {
        throw new Error(`SHA256SUMS: duplicate digest for ${name}`);
      }
      found.set(name, digest as string);
    }
  }
  const amd64 = found.get(AMD64_ARCHIVE);
  const arm64 = found.get(ARM64_ARCHIVE);
  if (!amd64) throw new Error(`SHA256SUMS: missing digest for ${AMD64_ARCHIVE}`);
  if (!arm64) throw new Error(`SHA256SUMS: missing digest for ${ARM64_ARCHIVE}`);
  return { amd64, arm64 };
}

export function syncSandboxKitDigests(source: string, digests: SandboxKitDigests): string {
  if (!SHA256_HEX.test(digests.amd64)) {
    throw new Error(`not a sha256 hex digest for amd64: ${JSON.stringify(digests.amd64)}`);
  }
  if (!SHA256_HEX.test(digests.arm64)) {
    throw new Error(`not a sha256 hex digest for arm64: ${JSON.stringify(digests.arm64)}`);
  }
  const amd64Pins = source.match(AMD64_PIN) ?? [];
  if (amd64Pins.length !== 1) {
    throw new Error(
      `${SANDBOX_KIT_DOCKERFILE}: ${amd64Pins.length} SESHI_SHA256_AMD64 pins, expected exactly one`,
    );
  }
  const arm64Pins = source.match(ARM64_PIN) ?? [];
  if (arm64Pins.length !== 1) {
    throw new Error(
      `${SANDBOX_KIT_DOCKERFILE}: ${arm64Pins.length} SESHI_SHA256_ARM64 pins, expected exactly one`,
    );
  }
  return source.replace(AMD64_PIN, `$1${digests.amd64}`).replace(ARM64_PIN, `$1${digests.arm64}`);
}

export async function updateSandboxKitDigests(
  root: string,
  checksumsPath: string,
): Promise<SandboxKitDigests> {
  const checksumsText = await Bun.file(checksumsPath).text();
  const digests = parseLinuxArchiveDigests(checksumsText);
  const dockerfilePath = join(root, SANDBOX_KIT_DOCKERFILE);
  const current = await Bun.file(dockerfilePath).text();
  const synced = syncSandboxKitDigests(current, digests);
  if (synced !== current) await Bun.write(dockerfilePath, synced);
  return digests;
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      checksums: { type: "string" },
    },
    strict: true,
  });
  const root = resolve(import.meta.dir, "../..");
  const checksumsPath = resolve(values.checksums ?? join(root, "dist/release/SHA256SUMS"));
  const digests = await updateSandboxKitDigests(root, checksumsPath);
  console.log(`${SANDBOX_KIT_DOCKERFILE}: amd64=${digests.amd64} arm64=${digests.arm64}`);
}
