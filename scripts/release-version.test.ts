import { describe, expect, it } from "vitest";
import { syncChartVersion } from "./release-version";

const SAMPLE_CHART = `apiVersion: v2
name: seshi
description: The seshi session store server, on Kubernetes.
type: application
version: 0.11.1
appVersion: "0.44.0"
kubeVersion: ">=1.25.0-0"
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
