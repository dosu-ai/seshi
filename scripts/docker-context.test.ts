import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { isIgnored, parseDockerignore, repositoryRules } from "./docker-context";

const ROOT = resolve(import.meta.dirname, "..");

describe("parseDockerignore / isIgnored", () => {
  const rules = parseDockerignore(
    [
      "# a comment",
      "**/node_modules",
      "**/testdata",
      "**/*.test.ts",
      "docs",
      "scripts/*",
      "!scripts/build-binary.ts",
      "*.md",
      "dist",
      "!dist/docker",
    ].join("\n"),
  );

  it("follows Docker's matching: folders, ** across segments, * within one, ! and last wins", () => {
    expect(isIgnored(rules, "packages/ts/review/testdata/labelled/fixtures.json")).toBe(true);
    expect(isIgnored(rules, "testdata/x.json")).toBe(true);
    expect(isIgnored(rules, "node_modules/zod/index.js")).toBe(true);
    expect(isIgnored(rules, "packages/ts/store/src/open.test.ts")).toBe(true);
    expect(isIgnored(rules, "docs/config.md")).toBe(true);
    expect(isIgnored(rules, "scripts/check-layers.ts")).toBe(true);
    expect(isIgnored(rules, "scripts/build-binary.ts")).toBe(false);
    expect(isIgnored(rules, "README.md")).toBe(true);
    // `*.md` is anchored at the root: one segment only.
    expect(isIgnored(rules, "packages/ts/review/README.md")).toBe(false);
    expect(isIgnored(rules, "dist/seshi")).toBe(true);
    expect(isIgnored(rules, "dist/docker/linux-amd64/seshi")).toBe(false);
    expect(isIgnored(rules, "packages/ts/review/src/eval.ts")).toBe(false);
    expect(isIgnored(rules, "packages/ts/review/src/labelled-fixtures.json")).toBe(false);
  });
});

describe("the image build context", () => {
  it("holds the extension pins and the prebuilt binaries, -sql ones too", () => {
    const rules = repositoryRules(ROOT);
    expect(isIgnored(rules, "scripts/duckdb-extensions.json")).toBe(false);
    expect(isIgnored(rules, "dist/docker/linux-amd64/seshi")).toBe(false);
    expect(isIgnored(rules, "dist/docker/linux-amd64-sql/duckdb/lib/libduckdb.so")).toBe(false);
  });

  // The -sql entry imports everything the server entry and main.ts do, and DuckDB.
  it.each(["main.ts", "main-server-sql.ts"])(
    "holds every workspace file the seshi binary built from %s imports",
    async (entry) => {
      // The Dockerfile's build stage compiles the server entry from the docker-ignored context,
      // with node_modules installed inside the image. Bundling here lists the same inputs
      // without compiling. Native packages for other platforms are not installed here.
      const result = await Bun.build({
        entrypoints: [resolve(ROOT, "apps/seshi/src", entry)],
        target: "bun",
        conditions: ["bun"],
        external: ["@lancedb/lancedb-*", "@duckdb/node-bindings-*"],
        metafile: true,
        throw: false,
      });
      expect(result.logs.filter((l) => l.level === "error").map(String)).toEqual([]);
      const inputs = Object.keys(result.metafile?.inputs ?? {})
        .map((p) => relative(ROOT, resolve(ROOT, p)).split(sep).join("/"))
        .filter((p) => !p.startsWith("node_modules/") && !p.includes("/node_modules/"));
      expect(inputs.length).toBeGreaterThan(50);
      expect(inputs).toContain("packages/ts/review/src/labelled-fixtures.json");
      const rules = repositoryRules(ROOT);
      expect(inputs.filter((p) => isIgnored(rules, p))).toEqual([]);
    },
  );
});

describe("apps/seshi/Dockerfile", () => {
  const dockerfile = readFileSync(resolve(ROOT, "apps/seshi/Dockerfile"), "utf8");
  const lines = dockerfile.split(/\r?\n/);

  it("pins BuildKit syntax by digest and fails on build check warnings", () => {
    expect(lines[0]).toMatch(/^# syntax=docker\/dockerfile:\d+\.\d+@sha256:[0-9a-f]{64}$/);
    expect(lines[1]).toBe("# check=error=true");
  });

  it("pins every external base image by tag and digest, matching .bun-version", () => {
    const fromRefs = lines
      .map((line) => /^FROM\s+(?:--platform=\S+\s+)?(\S+)/.exec(line)?.[1])
      .filter(
        (ref): ref is string => ref !== undefined && ref !== "scratch" && !ref.startsWith("$"),
      );
    expect(fromRefs.length).toBeGreaterThanOrEqual(2);
    for (const ref of fromRefs) {
      expect(ref).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
    }
    const bunVersion = readFileSync(resolve(ROOT, ".bun-version"), "utf8").trim();
    expect(fromRefs).toContainEqual(
      expect.stringMatching(
        new RegExp(`^oven/bun:${bunVersion.replaceAll(".", "\\.")}-slim@sha256:[0-9a-f]{64}$`),
      ),
    );
  });

  it("runs as numeric 1000:999, declares SIGTERM, and leaks no anonymous VOLUME", () => {
    expect(lines).toContain("USER 1000:999");
    expect(lines).toContain("STOPSIGNAL SIGTERM");
    expect(lines.filter((line) => /^VOLUME\b/.test(line))).toEqual([]);
  });
});
