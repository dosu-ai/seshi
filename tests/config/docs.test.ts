/** The example config and the config reference stay in step with the schema. */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { authSettings } from "@seshi/auth";
import {
  configJsonSchemas,
  isSettingName,
  loadConfig,
  serverConfigSchema,
  shapeOf,
} from "@seshi/config";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "..");

describe("seshi.example.toml", () => {
  it("is a valid server config", () => {
    const loaded = loadConfig(serverConfigSchema, {
      file: join(root, "seshi.example.toml"),
      resolveSecrets: false,
    });
    expect(loaded.config.store.url).toBe("s3://acme-sessions/prod");
    expect(loaded.config.sources.map((s) => s.id)).toEqual([
      "datadog-prod",
      "cursor-cloud",
      "eval-logs",
    ]);
  });
});

describe("docs/config*.md", () => {
  const doc = readdirSync(join(root, "docs"))
    .filter((name) => /^config(-[a-z]+)?\.md$/.test(name))
    .map((name) => readFileSync(join(root, "docs", name), "utf8"))
    .join("\n");
  const { server } = configJsonSchemas() as {
    server: { properties: Record<string, { properties?: Record<string, unknown> }> };
  };

  it("documents every section and every key of every table", () => {
    const missing: string[] = [];
    for (const [section, node] of Object.entries(server.properties)) {
      if (!doc.includes(section)) missing.push(section);
      for (const key of Object.keys(node.properties ?? {})) {
        if (!doc.includes(`\`${key}`) && !doc.includes(`${section}.${key}`)) {
          missing.push(`${section}.${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe(".env.example", () => {
  const lines = readFileSync(join(root, ".env.example"), "utf8").split("\n");
  const settings = lines
    .map((line) => /^(#\s*)?(SESHI_[A-Z0-9_]+)=(\S*)/.exec(line))
    .filter((match) => match !== null);

  it("names only settings, set or commented out", () => {
    const shape = shapeOf(serverConfigSchema);
    expect(settings.length).toBeGreaterThan(5);
    expect(
      settings.map((m) => m[2]).filter((name) => !isSettingName(shape, name as string)),
    ).toEqual([]);
  });

  it("is a config the server loads as it is", () => {
    const env = Object.fromEntries(
      settings.filter((m) => m[1] === undefined).map((m) => [m[2], m[3]]),
    );
    const { config } = loadConfig(serverConfigSchema, { env });
    expect(config.store.url).toBe("file:///data");
    expect(Object.keys(config.auth.tokens)).toEqual(["alice", "bob"]);
  });

  it("cannot be served unedited: its placeholder tokens are refused", () => {
    // The values are public in the repository; serve and `config check` read auth through
    // authSettings, so an unedited copy stops with a message instead of accepting them.
    const env = Object.fromEntries(
      settings.filter((m) => m[1] === undefined).map((m) => [m[2], m[3]]),
    );
    const { config } = loadConfig(serverConfigSchema, { env });
    expect(() => authSettings(config)).toThrow(/auth\.tokens\.alice is still the placeholder/);
  });

  it("keeps a file:// store on the volume compose.yaml mounts", () => {
    // compose passes .env to the container; a store outside the volume is lost on recreate.
    const store = settings.find((m) => m[1] === undefined && m[2] === "SESHI_STORE__URL");
    const path = new URL(store?.[3] as string).pathname;
    const compose = readFileSync(join(root, "compose.yaml"), "utf8");
    const mounts = [...compose.matchAll(/^\s*- [\w.-]+:(\/[^\s:]*)/gm)].map((m) => m[1] as string);
    expect(mounts).toContain("/data");
    expect(mounts.some((m) => path === m || path.startsWith(`${m}/`))).toBe(true);
  });
});
