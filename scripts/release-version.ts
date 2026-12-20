/** Sets the release's version where the repository keeps it: packages/ts/model/package.json (the
 * one version; `VERSION` reads it) and that workspace's entry in bun.lock, which `bun install`
 * leaves alone on a version-only change (release.config.js), the Python client's `__version__`
 * (packages/py/client, whose pyproject.toml reads it), and the image tag the Docker kit pins
 * (deploy/compose/compose.yaml), so a checkout of the release's tag runs that release's image, and
 * the OpenTofu pins in deploy/tofu: each example's module sources (`?ref=vX.Y.Z`) and each module's
 * default image tag (a `"X.Y.Z" # seshi-release` default), so a module at a tag runs that tag's
 * image and an example uses the modules of the release it came with, the release the Claude
 * Code plugin installs in a cloud session (its hooks/capture.sh), so a plugin at a tag installs
 * that tag's seshi, and the seshi release the Docker Sandboxes kit installs (its `version` arg's
 * default and pattern). Exported for its test. */

import { join } from "node:path";
import { pluginScript } from "@seshi/integration-claude-code/cloud";

export const VERSIONED = ["packages/ts/model", "integrations/cursor/extension"] as const;

/** The Python client's version file: one `__version__ = "X.Y.Z"` line. */
export const PYTHON_VERSION_FILE = "packages/py/client/src/seshi/_version.py";

const PYTHON_VERSION = /^__version__ = "[^"]*"$/m;

export function syncPythonVersion(source: string, version: string): string {
  if (!PYTHON_VERSION.test(source)) throw new Error(`${PYTHON_VERSION_FILE}: no __version__ line`);
  return source.replace(PYTHON_VERSION, `__version__ = "${version}"`);
}

/** The Docker kit's compose file: one `${KIT_IMAGE_TAG:-X.Y.Z}` default. */
export const KIT_COMPOSE_FILE = "deploy/compose/compose.yaml";

const KIT_PIN = /(\$\{KIT_IMAGE_TAG:-)[^}]+(\})/g;

export function syncKitImage(source: string, version: string): string {
  const pins = source.match(KIT_PIN) ?? [];
  if (pins.length !== 1) {
    throw new Error(`${KIT_COMPOSE_FILE}: ${pins.length} KIT_IMAGE_TAG pins, expected exactly one`);
  }
  return source.replace(KIT_PIN, `$1${version}$2`);
}

/** The Claude Code plugin's cloud setup script, which installs `pluginScript`'s release. */
export const PLUGIN_SCRIPT = "integrations/claude-code/plugin/hooks/capture.sh";

/** The OpenTofu files that pin a release: module sources and default image tags. */
export const TOFU_DIR = "deploy/tofu";

export const HELM_CHART_FILE = "deploy/helm/seshi/Chart.yaml";

const TOFU_REF = /(\/\/deploy\/tofu\/[a-z0-9/_-]+\?ref=v)[0-9A-Za-z.-]+/g;
const TOFU_DEFAULT = /"[^"\n]*"(\s*# seshi-release)/g;

/** Rewrites a .tf file's release pins; the number of pins it held. */
export function syncTofuPins(source: string, version: string): { text: string; pins: number } {
  const pins = (source.match(TOFU_REF) ?? []).length + (source.match(TOFU_DEFAULT) ?? []).length;
  const text = source.replace(TOFU_REF, `$1${version}`).replace(TOFU_DEFAULT, `"${version}"$1`);
  return { text, pins };
}

/** The Docker Sandboxes kit's descriptor: its one version-shaped arg default, the seshi
 * release the kit installs, and the pattern that admits that release alone (the kit's
 * Dockerfile pins that release's archive digests, so another version could not be built). */
export const SANDBOX_KIT_FILE = "deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml";

const SANDBOX_KIT_VERSION = /^(\s+default: ")\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(")$/gm;
const SANDBOX_KIT_PATTERN = /^(\s+pattern: '\^)\d+\\\.\d+\\\.\d+(?:-[0-9A-Za-z\\.-]+)?(\$')$/gm;

export function syncSandboxKitVersion(source: string, version: string): string {
  const pins = source.match(SANDBOX_KIT_VERSION) ?? [];
  if (pins.length !== 1) {
    throw new Error(`${SANDBOX_KIT_FILE}: ${pins.length} version defaults, expected exactly one`);
  }
  const patterns = source.match(SANDBOX_KIT_PATTERN) ?? [];
  if (patterns.length !== 1) {
    throw new Error(
      `${SANDBOX_KIT_FILE}: ${patterns.length} version patterns, expected exactly one`,
    );
  }
  const exact = version.replaceAll(".", "\\.");
  return source
    .replace(SANDBOX_KIT_VERSION, `$1${version}$2`)
    .replace(SANDBOX_KIT_PATTERN, (_all, head: string, tail: string) => `${head}${exact}${tail}`);
}

function parseSemverTriple(version: string, label: string): [number, number, number] {
  const base = version.split("-")[0] ?? "";
  if (!/^\d+\.\d+\.\d+$/.test(base)) {
    throw new Error(`${label}: expected X.Y.Z, got ${JSON.stringify(version)}`);
  }
  const [major, minor, patch] = base.split(".").map(Number);
  return [major, minor, patch];
}

export function syncChartVersion(source: string, version: string): string {
  if (!SEMVER.test(version)) throw new Error(`not a version: ${JSON.stringify(version)}`);
  const parsed = Bun.YAML.parse(source) as { version?: unknown; appVersion?: unknown } | null;
  const currentChart = String(parsed?.version ?? "");
  const currentApp = String(parsed?.appVersion ?? "");
  const [chartMajor, chartMinor, chartPatch] = parseSemverTriple(
    currentChart,
    `${HELM_CHART_FILE} version`,
  );
  const [oldMajor, oldMinor] = parseSemverTriple(currentApp, `${HELM_CHART_FILE} appVersion`);
  const [newMajor, newMinor] = parseSemverTriple(version, "target version");

  if (Bun.semver.order(version, currentApp) <= 0) return source;

  const isMinor = newMajor !== oldMajor || newMinor !== oldMinor;
  const nextChart = isMinor
    ? `${chartMajor}.${chartMinor + 1}.0`
    : `${chartMajor}.${chartMinor}.${chartPatch + 1}`;

  const updated = source
    .replace(/^version: .*$/m, `version: ${nextChart}`)
    .replace(/^appVersion: .*$/m, `appVersion: "${version}"`);

  const verified = Bun.YAML.parse(updated) as { version?: unknown; appVersion?: unknown } | null;
  if (
    String(verified?.version ?? "") !== nextChart ||
    String(verified?.appVersion ?? "") !== version
  ) {
    throw new Error(`${HELM_CHART_FILE}: could not update version and appVersion`);
  }
  return updated;
}

const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export function syncLock(lock: string, names: readonly string[], version: string): string {
  let synced = lock;
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    synced = synced.replace(
      new RegExp(`("name": "${escaped}",\\n\\s*"version": ")[^"]+(")`, "g"),
      `$1${version}$2`,
    );
  }
  return synced;
}

export async function setVersion(root: string, version: string): Promise<void> {
  if (!SEMVER.test(version)) throw new Error(`not a version: ${JSON.stringify(version)}`);
  const names: string[] = [];
  for (const pkg of VERSIONED) {
    const path = join(root, pkg, "package.json");
    const manifest = await Bun.file(path).json();
    names.push(manifest.name);
    if (manifest.version !== version) {
      manifest.version = version;
      await Bun.write(path, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    console.log(`${pkg}/package.json: ${version}`);
  }
  const lockPath = join(root, "bun.lock");
  const lock = await Bun.file(lockPath).text();
  const synced = syncLock(lock, names, version);
  if (synced !== lock) await Bun.write(lockPath, synced);
  console.log(`bun.lock: ${version}`);
  const pythonPath = join(root, PYTHON_VERSION_FILE);
  const python = await Bun.file(pythonPath).text();
  const pythonSynced = syncPythonVersion(python, version);
  if (pythonSynced !== python) await Bun.write(pythonPath, pythonSynced);
  console.log(`${PYTHON_VERSION_FILE}: ${version}`);
  const kitPath = join(root, KIT_COMPOSE_FILE);
  const kit = await Bun.file(kitPath).text();
  const kitSynced = syncKitImage(kit, version);
  if (kitSynced !== kit) await Bun.write(kitPath, kitSynced);
  console.log(`${KIT_COMPOSE_FILE}: ${version}`);
  let pins = 0;
  for await (const file of new Bun.Glob(`${TOFU_DIR}/**/*.tf`).scan({ cwd: root })) {
    const path = join(root, file);
    const source = await Bun.file(path).text();
    const synced = syncTofuPins(source, version);
    pins += synced.pins;
    if (synced.text !== source) await Bun.write(path, synced.text);
  }
  if (pins === 0) throw new Error(`${TOFU_DIR}: no release pins (?ref=v… or # seshi-release)`);
  console.log(`${TOFU_DIR}: ${pins} pins at ${version}`);
  const sandboxPath = join(root, SANDBOX_KIT_FILE);
  const sandbox = await Bun.file(sandboxPath).text();
  const sandboxSynced = syncSandboxKitVersion(sandbox, version);
  if (sandboxSynced !== sandbox) await Bun.write(sandboxPath, sandboxSynced);
  console.log(`${SANDBOX_KIT_FILE}: ${version}`);
  await Bun.write(join(root, PLUGIN_SCRIPT), pluginScript(version));
  console.log(`${PLUGIN_SCRIPT}: ${version}`);
  const chartPath = join(root, HELM_CHART_FILE);
  const chart = await Bun.file(chartPath).text();
  const chartSynced = syncChartVersion(chart, version);
  if (chartSynced !== chart) await Bun.write(chartPath, chartSynced);
  console.log(`${HELM_CHART_FILE}: ${version}`);
}

if (import.meta.main) {
  const version = process.argv[2] ?? "";
  if (!SEMVER.test(version)) {
    console.error(
      `usage: bun run scripts/release-version.ts <X.Y.Z>; got ${JSON.stringify(process.argv[2])}`,
    );
    process.exit(2);
  }
  await setVersion(join(import.meta.dir, ".."), version);
}
