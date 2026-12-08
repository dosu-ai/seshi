/**
 * Updates `deploy/helm/seshi/Chart.yaml` to run a newer seshi release: sets `appVersion` to that
 * release and bumps the chart `version` (minor for a new seshi minor or major, patch for a seshi
 * patch; never a major before 1.0). Line edits preserve comments and formatting.
 *
 *   bun run scripts/helm-bump.ts --version 0.58.0           # report only
 *   bun run scripts/helm-bump.ts --version 0.58.0 --write   # edit Chart.yaml in place
 */
import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";

export const DEFAULT_CHART_PATH = "deploy/helm/seshi/Chart.yaml";

const RELEASE_SEMVER = /^\d+\.\d+\.\d+$/;

export type BumpKind = "minor" | "patch";

export type ChartBumpResult =
  | {
      changed: false;
      currentAppVersion: string;
      currentChartVersion: string;
    }
  | {
      changed: true;
      kind: BumpKind;
      previousAppVersion: string;
      appVersion: string;
      previousChartVersion: string;
      chartVersion: string;
      text: string;
    };

function parseTriple(version: string, label: string): [number, number, number] {
  if (!RELEASE_SEMVER.test(version)) {
    throw new Error(`expected X.Y.Z for ${label}; got ${JSON.stringify(version)}`);
  }
  const [major, minor, patch] = version.split(".").map(Number);
  return [major, minor, patch];
}

export function bumpChartYaml(text: string, targetAppVersion: string): ChartBumpResult {
  const [newMajor, newMinor] = parseTriple(targetAppVersion, "target version");
  const parsed = Bun.YAML.parse(text) as { version?: unknown; appVersion?: unknown } | null;
  const currentChartVersion = String(parsed?.version ?? "");
  const currentAppVersion = String(parsed?.appVersion ?? "");
  const [chartMajor, chartMinor, chartPatch] = parseTriple(
    currentChartVersion,
    "Chart.yaml version",
  );
  const [oldMajor, oldMinor] = parseTriple(currentAppVersion, "Chart.yaml appVersion");

  if (Bun.semver.order(targetAppVersion, currentAppVersion) <= 0) {
    return {
      changed: false,
      currentAppVersion,
      currentChartVersion,
    };
  }

  const kind: BumpKind = newMajor !== oldMajor || newMinor !== oldMinor ? "minor" : "patch";
  const chartVersion =
    kind === "minor"
      ? `${chartMajor}.${chartMinor + 1}.0`
      : `${chartMajor}.${chartMinor}.${chartPatch + 1}`;

  // Line edits keep the file's comments and field order intact.
  let edited = text.replace(/^version: .*$/m, `version: ${chartVersion}`);
  edited = edited.replace(/^appVersion: .*$/m, `appVersion: "${targetAppVersion}"`);

  const verified = Bun.YAML.parse(edited) as { version?: unknown; appVersion?: unknown } | null;
  if (
    String(verified?.version ?? "") !== chartVersion ||
    String(verified?.appVersion ?? "") !== targetAppVersion
  ) {
    throw new Error("could not update version and appVersion in Chart.yaml");
  }

  return {
    changed: true,
    kind,
    previousAppVersion: currentAppVersion,
    appVersion: targetAppVersion,
    previousChartVersion: currentChartVersion,
    chartVersion,
    text: edited,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      version: { type: "string" },
      chart: { type: "string", default: DEFAULT_CHART_PATH },
      write: { type: "boolean", default: false },
    },
    strict: true,
  });

  if (!values.version) {
    console.error(
      "usage: bun run scripts/helm-bump.ts --version <X.Y.Z> [--chart <path>] [--write]",
    );
    process.exit(2);
  }

  const chartPath = values.chart;
  const text = await Bun.file(chartPath).text();
  const result = bumpChartYaml(text, values.version);

  if (!result.changed) {
    console.log(
      `${chartPath}: appVersion ${result.currentAppVersion} is already >= ${values.version}`,
    );
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, "changed=false\n");
    }
    process.exit(0);
  }

  console.log(
    `seshi ${result.previousAppVersion} -> ${result.appVersion}; chart ${result.previousChartVersion} -> ${result.chartVersion} (${result.kind})`,
  );
  if (values.write) {
    await Bun.write(chartPath, result.text);
  }
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=true\nseshi=${result.appVersion}\nchart=${result.chartVersion}\nkind=${result.kind}\n`,
    );
  }
}
