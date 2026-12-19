import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SANDBOX_KIT_FILE, syncChartVersion, syncSandboxKitVersion } from "./release-version";

const SAMPLE_CHART = `apiVersion: v2
name: seshi
description: The seshi session store server, on Kubernetes.
type: application
version: 0.11.1
appVersion: "0.44.0"
kubeVersion: ">=1.25.0-0"
`;

const SANDBOX_KIT = `args:
  version:
    default: "0.9.0"
    pattern: '^0\\.9\\.0$'
    buildArg: SESHI_VERSION
  server:
    default: "http://host.docker.internal:7200"
  host:
    default: "localhost:7200"
`;

describe("syncChartVersion", () => {
  it("bumps chart minor on a new seshi minor", () => {
    const updated = syncChartVersion(SAMPLE_CHART, "0.58.0");
    expect(updated).toContain("version: 0.12.0\n");
    expect(updated).toContain('appVersion: "0.58.0"\n');
  });

  it("bumps chart patch on a seshi patch", () => {
    const updated = syncChartVersion(SAMPLE_CHART, "0.44.2");
    expect(updated).toContain("version: 0.11.2\n");
    expect(updated).toContain('appVersion: "0.44.2"\n');
  });

  it("bumps chart minor on a seshi major before 1.0", () => {
    const updated = syncChartVersion(SAMPLE_CHART, "1.0.0");
    expect(updated).toContain("version: 0.12.0\n");
    expect(updated).toContain('appVersion: "1.0.0"\n');
  });

  it("leaves the chart unchanged when appVersion is already current or newer", () => {
    expect(syncChartVersion(SAMPLE_CHART, "0.44.0")).toBe(SAMPLE_CHART);
    expect(syncChartVersion(SAMPLE_CHART, "0.43.9")).toBe(SAMPLE_CHART);
  });

  it("rejects invalid versions", () => {
    expect(() => syncChartVersion(SAMPLE_CHART, "v0.58.0")).toThrow(/not a version/);
  });
});

describe("syncSandboxKitVersion", () => {
  it("matches the repository descriptor's version pin to packages/ts/model", () => {
    const root = resolve(import.meta.dirname, "..");
    const kit = readFileSync(join(root, SANDBOX_KIT_FILE), "utf8");
    const model = JSON.parse(readFileSync(join(root, "packages/ts/model/package.json"), "utf8"));
    expect(syncSandboxKitVersion(kit, model.version)).toBe(kit);
  });

  it("moves both the default and the exact-match pattern, escaping prereleases", () => {
    const updated = syncSandboxKitVersion(SANDBOX_KIT, "1.2.3-rc.1");
    expect(updated).toContain('default: "1.2.3-rc.1"');
    expect(updated).toContain("pattern: '^1\\.2\\.3-rc\\.1$'");
  });

  it("rejects missing or duplicate defaults and patterns", () => {
    expect(() => syncSandboxKitVersion("args: {}\n", "1.0.0")).toThrow(/0 version defaults/);
    expect(() => syncSandboxKitVersion(`${SANDBOX_KIT}${SANDBOX_KIT}`, "1.0.0")).toThrow(
      /2 version defaults/,
    );
    expect(() =>
      syncSandboxKitVersion(SANDBOX_KIT.replace(/^ +pattern: .*\n/m, ""), "1.0.0"),
    ).toThrow(/0 version patterns/);
  });
});
