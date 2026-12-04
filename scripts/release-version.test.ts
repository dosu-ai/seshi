import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  KIT_COMPOSE_FILE,
  PYTHON_VERSION_FILE,
  SANDBOX_KIT_FILE,
  setVersion,
  syncKitImage,
  syncLock,
  syncPythonVersion,
  syncSandboxKitVersion,
  syncTofuPins,
  VERSIONED,
} from "./release-version";

const KIT =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose variable syntax, meant literally
  "services:\n  seshi:\n    image: ${KIT_IMAGE_REPOSITORY:-ghcr.io/dosu-ai/seshi}:${KIT_IMAGE_TAG:-0.9.0}\n";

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

const TOFU = 'variable "image_tag" {\n  default = "0.9.0" # seshi-release\n}\n';

const LOCK = `{
  "workspaces": {
    "packages/ts/model": {
      "name": "@seshi/model",
      "version": "0.9.0",
    },
    "packages/ts/kit": {
      "name": "@seshi/kit",
    },
  },
}
`;

describe("syncLock", () => {
  it("sets the version of the named workspaces only", () => {
    const synced = syncLock(LOCK, ["@seshi/model"], "1.2.3");
    expect(synced).toContain('"name": "@seshi/model",\n      "version": "1.2.3"');
    expect(synced.replace("1.2.3", "0.9.0")).toBe(LOCK);
  });
});

describe("setVersion", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "seshi-release-"));
    mkdirSync(join(root, "packages/ts/model"), { recursive: true });
    writeFileSync(
      join(root, "packages/ts/model/package.json"),
      JSON.stringify({ name: "@seshi/model", version: "0.9.0" }),
    );
    mkdirSync(join(root, "integrations/cursor/extension"), { recursive: true });
    writeFileSync(
      join(root, "integrations/cursor/extension/package.json"),
      JSON.stringify({ name: "seshi-cursor", version: "0.9.0" }),
    );
    writeFileSync(join(root, "bun.lock"), LOCK);
    mkdirSync(join(root, "packages/py/client/src/seshi"), { recursive: true });
    writeFileSync(join(root, PYTHON_VERSION_FILE), '"""The release."""\n\n__version__ = "0.9.0"\n');
    mkdirSync(join(root, "deploy/compose"), { recursive: true });
    writeFileSync(join(root, KIT_COMPOSE_FILE), KIT);
    mkdirSync(join(root, "deploy/sandbox/seshi-sandbox-kit"), { recursive: true });
    writeFileSync(join(root, SANDBOX_KIT_FILE), SANDBOX_KIT);
    mkdirSync(join(root, "deploy/tofu/aws/fargate"), { recursive: true });
    writeFileSync(join(root, "deploy/tofu/aws/fargate/variables.tf"), TOFU);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("writes the version into the manifest and the lockfile", async () => {
    await setVersion(root, "1.0.0");
    const manifest = JSON.parse(readFileSync(join(root, "packages/ts/model/package.json"), "utf8"));
    expect(manifest.version).toBe("1.0.0");
    const extension = JSON.parse(
      readFileSync(join(root, "integrations/cursor/extension/package.json"), "utf8"),
    );
    expect(extension.version).toBe("1.0.0");
    expect(readFileSync(join(root, "bun.lock"), "utf8")).toContain('"version": "1.0.0"');
    expect(readFileSync(join(root, PYTHON_VERSION_FILE), "utf8")).toBe(
      '"""The release."""\n\n__version__ = "1.0.0"\n',
    );
    expect(readFileSync(join(root, KIT_COMPOSE_FILE), "utf8")).toBe(KIT.replace("0.9.0", "1.0.0"));
    expect(readFileSync(join(root, SANDBOX_KIT_FILE), "utf8")).toBe(
      SANDBOX_KIT.replace("0.9.0", "1.0.0").replace("0\\.9\\.0", "1\\.0\\.0"),
    );
    expect(readFileSync(join(root, "deploy/tofu/aws/fargate/variables.tf"), "utf8")).toBe(
      TOFU.replace("0.9.0", "1.0.0"),
    );
  });

  it("refuses something that is not a version", async () => {
    await expect(setVersion(root, "v1")).rejects.toThrow(/not a version/);
  });

  it("names the Python client's version file, which holds the same version", () => {
    const root = resolve(import.meta.dirname, "..");
    const python = readFileSync(join(root, PYTHON_VERSION_FILE), "utf8");
    const model = JSON.parse(readFileSync(join(root, "packages/ts/model/package.json"), "utf8"));
    expect(syncPythonVersion(python, model.version)).toBe(python);
    expect(() => syncPythonVersion("VERSION = 1\n", "1.0.0")).toThrow(/no __version__ line/);
  });

  it("names the Docker kit's compose file, which pins the same version", () => {
    const root = resolve(import.meta.dirname, "..");
    const kit = readFileSync(join(root, KIT_COMPOSE_FILE), "utf8");
    const model = JSON.parse(readFileSync(join(root, "packages/ts/model/package.json"), "utf8"));
    expect(syncKitImage(kit, model.version)).toBe(kit);
    expect(() => syncKitImage("image: seshi:1.0.0\n", "1.0.0")).toThrow(/0 KIT_IMAGE_TAG pins/);
    expect(() => syncKitImage(`${KIT}${KIT}`, "1.0.0")).toThrow(/2 KIT_IMAGE_TAG pins/);
    // The name before the KIT_ prefix is not a pin.
    expect(() =>
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose variable syntax, meant literally
      syncKitImage("image: ghcr.io/dosu-ai/seshi:${IMAGE_TAG:-0.9.0}\n", "1.0.0"),
    ).toThrow(/0 KIT_IMAGE_TAG pins/);
  });

  it("moves the OpenTofu pins to the release: example module refs and module image defaults", () => {
    const example = [
      'source = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/bucket?ref=v0.9.0"',
      'source = "git::https://github.com/acme/other.git//modules/x?ref=v0.9.0"',
      'default = "0.9.0" # seshi-release',
      'default = "0.11.0"',
      "",
    ].join("\n");
    const synced = syncTofuPins(example, "1.2.3");
    expect(synced.pins).toBe(2);
    expect(synced.text).toBe(
      [
        'source = "git::https://github.com/dosu-ai/seshi.git//deploy/tofu/aws/bucket?ref=v1.2.3"',
        'source = "git::https://github.com/acme/other.git//modules/x?ref=v0.9.0"',
        'default = "1.2.3" # seshi-release',
        'default = "0.11.0"',
        "",
      ].join("\n"),
    );
  });

  it("names the Docker Sandboxes kit's descriptor, which installs the same version", () => {
    const root = resolve(import.meta.dirname, "..");
    const kit = readFileSync(join(root, SANDBOX_KIT_FILE), "utf8");
    const model = JSON.parse(readFileSync(join(root, "packages/ts/model/package.json"), "utf8"));
    expect(syncSandboxKitVersion(kit, model.version)).toBe(kit);
    expect(() => syncSandboxKitVersion("args: {}\n", "1.0.0")).toThrow(/0 version defaults/);
    expect(() => syncSandboxKitVersion(`${SANDBOX_KIT}${SANDBOX_KIT}`, "1.0.0")).toThrow(
      /2 version defaults/,
    );
    // The pattern moves with the default, so the kit offers its own release and no other.
    expect(() =>
      syncSandboxKitVersion(SANDBOX_KIT.replace(/^ +pattern: .*\n/m, ""), "1.0.0"),
    ).toThrow(/0 version patterns/);
    expect(syncSandboxKitVersion(SANDBOX_KIT, "1.2.3-rc.1")).toContain(
      "pattern: '^1\\.2\\.3-rc\\.1$'",
    );
  });

  it("names folders that exist in this repository and hold a version", () => {
    for (const pkg of VERSIONED) {
      const manifest = JSON.parse(
        readFileSync(resolve(import.meta.dirname, "..", pkg, "package.json"), "utf8"),
      );
      expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/);
    }
  });
});
