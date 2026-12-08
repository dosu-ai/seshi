import { describe, expect, it } from "vitest";
import { bumpChartYaml } from "./helm-bump";

const SAMPLE_CHART = `apiVersion: v2
name: seshi
description: The seshi session store server, on Kubernetes.
type: application
# The chart's own version: bump it in every change to the chart (CI checks).
version: 0.11.1
# The seshi release the chart runs: the image tag unless image.tag or image.digest says otherwise.
appVersion: "0.44.0"
kubeVersion: ">=1.25.0-0"
`;

describe("bumpChartYaml", () => {
  it("bumps chart minor on a new seshi minor and preserves comments", () => {
    const result = bumpChartYaml(SAMPLE_CHART, "0.58.0");
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.kind).toBe("minor");
    expect(result.chartVersion).toBe("0.12.0");
    expect(result.appVersion).toBe("0.58.0");
    expect(result.text).toContain("# The chart's own version:");
    expect(result.text).toContain("version: 0.12.0\n");
    expect(result.text).toContain('appVersion: "0.58.0"\n');
  });

  it("bumps chart patch on a seshi patch release", () => {
    const result = bumpChartYaml(SAMPLE_CHART, "0.44.2");
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.kind).toBe("patch");
    expect(result.chartVersion).toBe("0.11.2");
    expect(result.appVersion).toBe("0.44.2");
  });

  it("bumps chart minor (never major before 1.0) on a seshi major release", () => {
    const result = bumpChartYaml(SAMPLE_CHART, "1.0.0");
    expect(result.changed).toBe(true);
    if (!result.changed) return;
    expect(result.kind).toBe("minor");
    expect(result.chartVersion).toBe("0.12.0");
  });

  it("does nothing when target version is equal to or older than appVersion", () => {
    expect(bumpChartYaml(SAMPLE_CHART, "0.44.0")).toEqual({
      changed: false,
      currentAppVersion: "0.44.0",
      currentChartVersion: "0.11.1",
    });
    expect(bumpChartYaml(SAMPLE_CHART, "0.43.9")).toEqual({
      changed: false,
      currentAppVersion: "0.44.0",
      currentChartVersion: "0.11.1",
    });
  });

  it("rejects non-release target versions", () => {
    expect(() => bumpChartYaml(SAMPLE_CHART, "v0.58.0")).toThrow(/expected X\.Y\.Z/);
    expect(() => bumpChartYaml(SAMPLE_CHART, "0.58.0-rc.1")).toThrow(/expected X\.Y\.Z/);
  });
});
