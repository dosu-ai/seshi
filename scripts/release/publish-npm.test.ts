import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Exec, publishAll } from "./publish-npm";
import type { Fetch } from "./wait-npm";

const VERSION = "1.1.0";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** dist/npm as release:npm writes it: two platform packages, then two launchers. */
function distNpm(pins: Record<string, string> = { "p-linux": VERSION, "p-darwin": VERSION }) {
  const dir = mkdtempSync(join(tmpdir(), "publish-npm-"));
  dirs.push(dir);
  const pkgs = [
    { name: "p-linux" },
    { name: "p-darwin" },
    { name: "launcher", optionalDependencies: pins },
    { name: "bare", optionalDependencies: pins, optional: true },
  ];
  for (const { optional: _, ...manifest } of pkgs) {
    mkdirSync(join(dir, manifest.name));
    writeFileSync(
      join(dir, manifest.name, "package.json"),
      JSON.stringify({ ...manifest, version: VERSION }),
    );
  }
  writeFileSync(
    join(dir, "packages.json"),
    JSON.stringify(pkgs.map(({ name, optional }) => ({ name, dir: name, optional }))),
  );
  return dir;
}

/** A registry origin that lists a package once `npm publish` of it has run. */
function registry(alreadyPublished: string[] = []) {
  const published = new Set(alreadyPublished);
  const events: string[] = [];
  const headers = { get: () => "public, max-age=300" };
  const fetch: Fetch = async (url) => {
    const name = decodeURIComponent(url.split("/").at(-1)?.replace("?write=true", "") ?? "");
    const versions = published.has(name) ? { [VERSION]: {} } : {};
    return { status: 200, headers, json: async () => ({ versions }) };
  };
  const exec: Exec = async (argv) => {
    const name = argv[1].split("/").at(-1) ?? "";
    events.push(`publish ${name}`);
    published.add(name);
    return { code: 0, out: "", err: "" };
  };
  const waitFor = async (names: string[]) => {
    events.push(`wait ${names.join(",")}`);
  };
  return { fetch, exec, waitFor, events };
}

describe("publishAll", () => {
  it("waits for the platform packages before the first launcher, and only once", async () => {
    const reg = registry();
    const results = await publishAll({ dir: distNpm(), ...reg });
    expect(reg.events).toEqual([
      "publish p-linux",
      "publish p-darwin",
      "wait p-linux,p-darwin",
      "publish launcher",
      "publish bare",
    ]);
    expect(results.map((r) => r.action)).toEqual([
      "published",
      "published",
      "published",
      "published",
    ]);
  });

  it("reads the origin to skip what a previous run published", async () => {
    const reg = registry(["p-linux", "p-darwin"]);
    const results = await publishAll({ dir: distNpm(), ...reg });
    expect(results.map((r) => r.action)).toEqual(["skipped", "skipped", "published", "published"]);
    expect(reg.events).toEqual(["wait p-linux,p-darwin", "publish launcher", "publish bare"]);
  });

  it("does not wait on a dry run", async () => {
    const reg = registry();
    await publishAll({ dir: distNpm(), dryRun: true, ...reg });
    expect(reg.events.some((e) => e.startsWith("wait"))).toBe(false);
  });

  it("refuses a launcher that pins a platform package at another version", async () => {
    const reg = registry();
    await expect(
      publishAll({ dir: distNpm({ "p-linux": "1.0.0", "p-darwin": VERSION }), ...reg }),
    ).rejects.toThrow("launcher pins p-linux@1.0.0, not 1.1.0");
  });
});
