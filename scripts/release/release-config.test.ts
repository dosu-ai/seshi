/** release.config.js and ci.yml against what the release scripts produce: every asset the
 * build writes is uploaded, every script they call exists, and the platforms CI tests are the
 * release's targets. */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECKSUMS, extensionAsset, INSTALL_SCRIPTS, TARGETS } from "./targets";

const ROOT = resolve(import.meta.dirname, "../..");
const CI = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
// A JavaScript module TypeScript does not type: imported by path.
const config = (await import(join(ROOT, "release.config.js"))).default as { plugins: Plugin[] };

type Plugin = string | [string, Record<string, unknown>];
const plugins = config.plugins;
const options = (name: string) =>
  (plugins.find((p) => Array.isArray(p) && p[0] === name) as [string, Record<string, unknown>])[1];

function glob(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

describe("release.config.js", () => {
  it("uploads exactly the assets scripts/release/build.ts writes", () => {
    const patterns = (options("@semantic-release/github").assets as { path: string }[]).map((a) =>
      glob(a.path),
    );
    const written = [
      ...TARGETS.map((t) => t.asset),
      ...INSTALL_SCRIPTS,
      extensionAsset("1.2.3"),
      CHECKSUMS,
    ].map((name) => `dist/release/${name}`);
    for (const file of written)
      expect(
        patterns.some((p) => p.test(file)),
        file,
      ).toBe(true);
    for (const p of patterns)
      expect(
        written.some((f) => p.test(f)),
        String(p),
      ).toBe(true);
    // The bare binaries under dist/release/bin/ are not uploaded.
    expect(patterns.some((p) => p.test("dist/release/bin/linux-x64/seshi"))).toBe(false);
  });

  it("sets the version before building, into the folder it uploads", () => {
    const prepare = options("@semantic-release/exec").prepareCmd as string;
    const [version, build, digests] = prepare.split(" && ");
    // semantic-release fills in the placeholder.
    const next = ["$", "{nextRelease.version}"].join("");
    expect(version).toBe(`bun run scripts/release-version.ts ${next}`);
    expect(build).toBe(`bun run scripts/release/build.ts --version ${next} --out dist/release`);
    expect(digests).toBe(
      "bun run scripts/release/sandbox-digests.ts --checksums dist/release/SHA256SUMS",
    );
    for (const script of prepare.match(/scripts\/[\w/.-]+\.ts/g) ?? []) {
      expect(existsSync(join(ROOT, script)), script).toBe(true);
    }
    // The version files are committed with the release; built files never are.
    expect(options("@semantic-release/git").assets).toEqual([
      "packages/ts/model/package.json",
      "integrations/cursor/extension/package.json",
      "packages/py/client/src/seshi/_version.py",
      "deploy/compose/compose.yaml",
      "deploy/tofu/**/*.tf",
      "deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml",
      "deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.dockerfile",
      "bun.lock",
      "CHANGELOG.md",
    ]);
  });

  it("publishes nothing to npm itself: that is ci.yml's npm job, from the release's assets", () => {
    expect(plugins.some((p) => (Array.isArray(p) ? p[0] : p) === "@semantic-release/npm")).toBe(
      false,
    );
  });
});

describe("ci.yml", () => {
  it("tests a binary on a runner for every release target", () => {
    for (const target of TARGETS) expect(CI, target.id).toContain(`target: ${target.id}`);
  });

  it("checks the Linux-built macOS binaries on a Mac before releasing", () => {
    expect(CI).toContain("bun run release:build --target darwin-arm64 --target darwin-x64");
    expect(CI).toContain('codesign --verify --verbose "cross/$id/seshi"');
    expect(CI).toMatch(
      /needs: \[test, test-windows, python-client, docker, binaries, darwin-cross-check\]/,
    );
  });

  it("publishes the Python client from the release's tag, with trusted publishing", () => {
    const job = CI.slice(CI.indexOf("\n  pypi:"), CI.indexOf("\n  openvsx:"));
    expect(job).toContain("needs: release");
    expect(job).toContain("environment: pypi");
    expect(job).toContain("id-token: write");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(job).toContain("VERSION: ${{ needs.release.outputs.version || inputs.pypi_version }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(job).toContain("ref: v${{ env.VERSION }}");
    // By hand, only for a release already cut: the tag it names, never a branch.
    expect(job).toContain("github.event_name == 'workflow_dispatch' && inputs.pypi_version != ''");
    expect(CI).toMatch(/workflow_dispatch:\n {4}inputs:\n {6}pypi_version:/);
    expect(job).toContain("uv build packages/py/client --out-dir dist/py");
    expect(job).toContain("uv publish --trusted-publishing always");
    expect(job).not.toMatch(/PYPI_TOKEN|password:/);
  });

  it("releases on the weekly train and by hand, never on a push to main", () => {
    const job = CI.slice(CI.indexOf("\n  release:"), CI.indexOf("\n  image:"));
    // The nightly run and the Wednesday train are told apart by their crons.
    expect(CI).toContain('- cron: "17 3 * * *"');
    expect(CI).toContain('- cron: "0 16 * * 3"');
    expect(CI).toMatch(/ {6}release:\n {8}description: [^\n]+\n {8}type: boolean/);
    expect(job).toContain("github.ref == 'refs/heads/main'");
    expect(job).toContain("github.event.schedule == '0 16 * * 3'");
    expect(job).toContain("github.event_name == 'workflow_dispatch' && inputs.release");
    expect(job).not.toContain("github.event_name == 'push'");
    expect(job).toContain("group: release");
    // The gates the release needs run on the train, not only on pushes and pull requests.
    for (const gate of [
      "test",
      "python-client",
      "test-windows",
      "docker",
      "binaries",
      "darwin-cross",
    ]) {
      const at = CI.indexOf(`\n  ${gate}:\n`);
      expect(at, gate).toBeGreaterThan(-1);
      expect(CI.slice(at, CI.indexOf("\n    runs-on:", at)), gate).toContain(
        "if: github.event.schedule != '17 3 * * *'",
      );
    }
  });

  it("runs the Python client's checks and tests, against a server from this checkout", () => {
    const job = CI.slice(CI.indexOf("  python-client:"), CI.indexOf("  test-windows:"));
    expect(job).toContain("working-directory: packages/py/client");
    expect(job).toContain("bun install --frozen-lockfile");
    for (const step of [
      "uv sync --locked",
      "uv run ruff check .",
      "uv run mypy",
      "uv run pytest",
    ]) {
      expect(job).toContain(`run: ${step}`);
    }
  });

  it("runs the laptop packages' tests on Windows before releasing (F8.4, decision 9)", () => {
    const job = CI.slice(CI.indexOf("  test-windows:"), CI.indexOf("  docker:"));
    expect(job).toContain("runs-on: windows-latest");
    expect(job).toContain("bun install --frozen-lockfile");
    expect(job).toContain("bun run test:laptop");
  });

  it("boots the Docker kit with the image it built, and with the image a release published", () => {
    const docker = CI.slice(CI.indexOf("\n  docker:"), CI.indexOf("\n  binaries:"));
    expect(docker).toContain("sh scripts/docker-kit-smoke.sh");
    const job = CI.slice(CI.indexOf("\n  verify-kit:"));
    expect(job).toContain("needs: [release, image]");
    expect(job).toContain("if: needs.release.outputs.released == 'true'");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(job).toContain("ref: v${{ needs.release.outputs.version }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(job).toContain("EXPECT_VERSION: ${{ needs.release.outputs.version }}");
    expect(job).toContain("sh scripts/docker-kit-smoke.sh");
    // The last job in the file. It pulls as a user would: no registry login.
    expect(job).not.toContain("docker/login-action");
  });

  it("tests the Docker Sandboxes kit with this checkout's seshi, then publishes and verifies it", () => {
    const docker = CI.slice(CI.indexOf("\n  docker:"), CI.indexOf("\n  binaries:"));
    expect(docker).toContain("run: sh scripts/sandbox-kit-smoke.sh");
    expect(docker).toContain("SESHI_IMAGE: seshi-smoke");
    const publish = CI.slice(CI.indexOf("\n  sandbox-kit:"), CI.indexOf("\n  npm:"));
    expect(publish).toContain("needs: release");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(publish).toContain("ref: v${{ needs.release.outputs.version }}");
    expect(publish).toContain("file: deploy/sandbox/seshi-sandbox-kit/seshi-sandbox-kit.yaml");
    expect(publish).toContain("platforms: linux/amd64,linux/arm64");
    expect(publish).toContain("provenance: mode=min");
    const verify = CI.slice(CI.indexOf("\n  verify-sandbox-kit:"), CI.indexOf("\n  verify-kit:"));
    expect(verify).toContain("needs: [release, image, sandbox-kit]");
    expect(verify).toContain("runner: [ubuntu-latest, ubuntu-24.04-arm]");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(verify).toContain("ref: v${{ needs.release.outputs.version }}");
    expect(verify).toContain("sh scripts/sandbox-kit-smoke.sh");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(verify).toContain("-sandbox-kit:${{ needs.release.outputs.version }}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, meant literally
    expect(verify).toContain("EXPECT_VERSION: ${{ needs.release.outputs.version }}");
    expect(verify).not.toContain("docker/login-action");
  });

  it("calls only scripts that exist", () => {
    for (const script of new Set(CI.match(/scripts\/[\w/.-]+\.(ts|sh|ps1)/g) ?? [])) {
      expect(existsSync(join(ROOT, script)), script).toBe(true);
    }
    for (const name of CI.match(/bun run ([\w:-]+)/g) ?? []) {
      const script = name.replace("bun run ", "");
      if (script.includes(":") || ["build", "check", "typecheck", "test"].includes(script)) {
        const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
        expect(manifest.scripts, script).toHaveProperty(script);
      }
    }
  });

  it("publishes npm packages with provenance from the release's assets", () => {
    expect(CI).toContain("bun run release:npm --version");
    expect(CI).toContain("bun run release:publish-npm --provenance");
    expect(CI).toMatch(/gh release download "v\$\{\{ needs\.release\.outputs\.version \}\}"/);
  });
});
