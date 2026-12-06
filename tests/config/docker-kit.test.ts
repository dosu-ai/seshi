/** The Docker kit (deploy/compose/) against the config schema: its .env.example names only
 * settings and boots unedited, its own variables never look like settings (the server refuses
 * an unknown SESHI_* name, and the container reads the same .env), and its defaults stay
 * hardened and pinned. scripts/docker-kit-smoke.sh boots it for real. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { authSettings } from "@seshi/auth";
import {
  bucketCredentials,
  isSettingName,
  loadConfig,
  serverConfigSchema,
  shapeOf,
} from "@seshi/config";
import { describe, expect, it } from "vitest";

const kit = join(import.meta.dirname, "..", "..", "deploy", "compose");
const read = (name: string) => readFileSync(join(kit, name), "utf8");
const COMPOSE_FILES = ["compose.yaml", "compose.bucket.yaml", "compose.tls.yaml"];

type Service = {
  image?: string;
  build?: unknown;
  read_only?: boolean;
  tmpfs?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  volumes?: string[];
  environment?: Record<string, string>;
  command?: string[];
  mem_limit?: string;
  restart?: string;
  healthcheck?: Record<string, unknown>;
  logging?: { driver?: string };
};
type Compose = { services: Record<string, Service> };
const parse = (name: string) => Bun.YAML.parse(read(name)) as Compose;
// Non-SESHI_* runtime variables the seshi service may set in its compose environment.
const ALLOWED_RUNTIME_ENV = new Set(["TMPDIR"]);

const envLines = read(".env.example").split("\n");
const settings = envLines
  .map((line) => /^(#\s*)?(SESHI_[A-Z0-9_]+)=(\S*)/.exec(line))
  .filter((match) => match !== null);
const kitNames = envLines
  .map((line) => /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
  .filter((name): name is string => name !== undefined && !name.startsWith("SESHI_"));
const setEnv = Object.fromEntries(
  settings.filter((m) => m[1] === undefined).map((m) => [m[2], m[3]]),
);

describe("deploy/compose/.env.example", () => {
  it("names only settings, set or commented out", () => {
    const shape = shapeOf(serverConfigSchema);
    expect(settings.length).toBeGreaterThan(5);
    expect(
      settings.map((m) => m[2]).filter((name) => !isSettingName(shape, name as string)),
    ).toEqual([]);
  });

  it("boots unedited: a file store on the volume, and no placeholder the server refuses", () => {
    const { config } = loadConfig(serverConfigSchema, { env: setEnv });
    expect(config.store.url).toBe("file:///data");
    expect(() => authSettings(config)).not.toThrow();
  });

  it("documents every variable the compose files read, and only those", () => {
    const used = new Set<string>();
    for (const file of COMPOSE_FILES) {
      for (const m of read(file).matchAll(/\$\{([A-Z][A-Z0-9_]*)/g)) used.add(m[1] as string);
    }
    // The kit's names never start with SESHI_: the container would refuse them. They start with
    // KIT_, so a generic name exported in the shell (Compose prefers it to .env) is not read.
    expect([...used].filter((name) => !name.startsWith("KIT_"))).toEqual([]);
    expect([...used].filter((name) => !kitNames.includes(name))).toEqual([]);
    expect(kitNames.filter((name) => !name.startsWith("COMPOSE_") && !used.has(name))).toEqual([]);
  });

  it("keeps a file:// store on a volume compose.yaml mounts", () => {
    const path = new URL(setEnv.SESHI_STORE__URL as string).pathname;
    const mounts = (parse("compose.yaml").services.seshi?.volumes ?? []).map(
      (v) => v.split(":")[1] as string,
    );
    expect(mounts.some((m) => path === m || path.startsWith(`${m}/`))).toBe(true);
  });
});

describe("deploy/compose compose files", () => {
  it("set only settings (and TMPDIR) in the seshi service's environment", () => {
    const shape = shapeOf(serverConfigSchema);
    for (const file of COMPOSE_FILES) {
      const env = Object.keys(parse(file).services.seshi?.environment ?? {});
      expect(
        env.filter((name) => !ALLOWED_RUNTIME_ENV.has(name) && !isSettingName(shape, name)),
        file,
      ).toEqual([]);
    }
  });

  it("run the published image, pinned to one release, with a hardened default", () => {
    const seshi = parse("compose.yaml").services.seshi as Service;
    expect(seshi.build).toBeUndefined();
    expect(seshi.image).toMatch(
      /^\$\{KIT_IMAGE_REPOSITORY:-ghcr\.io\/dosu-ai\/seshi\}:\$\{KIT_IMAGE_TAG:-\d+\.\d+\.\d+\}$/,
    );
    expect(seshi.read_only).toBe(true);
    expect(seshi.cap_drop).toContain("ALL");
    expect(seshi.security_opt).toContain("no-new-privileges:true");
  });

  it("mounts TMPDIR on an exec tmpfs for native search addons while keeping /tmp noexec", () => {
    const seshi = parse("compose.yaml").services.seshi as Service;
    const tmpdir = seshi.environment?.TMPDIR;
    expect(tmpdir).toBeTruthy();
    expect(tmpdir).not.toBe("/tmp");

    const mounts = new Map(
      (seshi.tmpfs ?? []).map((entry) => {
        const idx = entry.indexOf(":");
        if (idx === -1) return [entry, [] as string[]];
        return [entry.slice(0, idx), entry.slice(idx + 1).split(",")];
      }),
    );

    const tmpOpts = mounts.get("/tmp");
    expect(tmpOpts).toBeDefined();
    expect(tmpOpts).not.toContain("exec");
    expect(tmpOpts).toContain("noexec");
    expect(tmpOpts?.some((o) => o.startsWith("size="))).toBe(true);

    const tmpdirOpts = mounts.get(tmpdir as string);
    expect(tmpdirOpts).toBeDefined();
    expect(tmpdirOpts).toContain("exec");
    expect(tmpdirOpts).not.toContain("noexec");
    expect(tmpdirOpts).toContain("nosuid");
    expect(tmpdirOpts).toContain("nodev");
    // Sized, and the server's own: uid 1000, mode 0700, not a shared 1777.
    expect(tmpdirOpts?.some((o) => o.startsWith("size="))).toBe(true);
    expect(tmpdirOpts).toContain("uid=1000");
    expect(tmpdirOpts).toContain("mode=0700");
  });

  it("caps the server's memory, restarts it, and probes it gently", () => {
    const seshi = parse("compose.yaml").services.seshi as Service;
    expect(seshi.mem_limit).toMatch(/^\$\{KIT_MEMORY_LIMIT:-\d+[gm]\}$/);
    expect(seshi.restart).toBe("unless-stopped");
    // A large upload blocks the server for a while; a 10 s probe marked it unhealthy mid-upload.
    expect(seshi.healthcheck).toMatchObject({ interval: "30s", start_interval: "2s" });
    expect(seshi.healthcheck?.start_period).toBeDefined();
  });

  it("rotate every service's logs", () => {
    for (const file of COMPOSE_FILES) {
      for (const [name, service] of Object.entries(parse(file).services)) {
        if (file !== "compose.yaml" && name === "seshi") continue;
        expect(service.logging?.driver, `${file}: ${name}`).toBe("local");
      }
    }
  });

  it("drop every capability in the bundled bucket's services", () => {
    const { services } = parse("compose.bucket.yaml");
    for (const name of ["bucket", "bucket-init"]) {
      expect(services[name]?.cap_drop, name).toEqual(["ALL"]);
      expect(services[name]?.security_opt, name).toContain("no-new-privileges:true");
    }
  });

  it("clears every other bucket credential (plain, __FILE and __ENV) in compose.bucket.yaml", () => {
    const bucketEnv = parse("compose.bucket.yaml").services.seshi?.environment ?? {};
    const fields = Object.keys(bucketCredentials.shape);
    const s3Pair = new Set(["access_key_id", "secret_access_key"]);

    for (const field of fields) {
      const prefix = `SESHI_STORE__CREDENTIALS__${field.toUpperCase()}`;
      expect(bucketEnv[`${prefix}__FILE`], `${prefix}__FILE`).toBe("");
      expect(bucketEnv[`${prefix}__ENV`], `${prefix}__ENV`).toBe("");
      if (!s3Pair.has(field)) {
        expect(bucketEnv[prefix], prefix).toBe("");
      }
    }

    // Stale credentials for any cloud (including __FILE/__ENV references to missing paths) must
    // be neutralized when compose.bucket.yaml overlays .env.
    const stale: Record<string, string> = {};
    for (const field of fields) {
      const prefix = `SESHI_STORE__CREDENTIALS__${field.toUpperCase()}`;
      stale[prefix] = "stale-value";
      stale[`${prefix}__FILE`] = "/nonexistent/secret";
      stale[`${prefix}__ENV`] = "NONEXISTENT_ENV";
    }
    const overlay = Object.fromEntries(
      Object.entries(bucketEnv).map(([k, v]) => [
        k,
        v
          .replace(/\$\{KIT_BUCKET_ACCESS_KEY:[^}]*\}/g, "rustfs-access")
          .replace(/\$\{KIT_BUCKET_SECRET_KEY:[^}]*\}/g, "rustfs-secret"),
      ]),
    );
    const { config } = loadConfig(serverConfigSchema, { env: { ...setEnv, ...stale, ...overlay } });
    expect(config.store.url).toBe("s3://seshi/sessions");
    expect(config.store.credentials?.access_key_id?.reveal()).toBe("rustfs-access");
    expect(config.store.credentials?.secret_access_key?.reveal()).toBe("rustfs-secret");
  });

  it("publish no seshi port beside Caddy, so plain HTTP cannot bypass it", () => {
    expect(parse("compose.tls.yaml").services.seshi).toEqual({ ports: [] });
    expect(read("compose.tls.yaml")).toContain("ports: !reset []");
  });

  it("send HSTS from Caddy", () => {
    const command = parse("compose.tls.yaml").services.caddy?.command ?? [];
    const at = command.indexOf("--header-down");
    expect(command[at + 1]).toMatch(/^Strict-Transport-Security: max-age=\d+/);
  });

  it("pin every third-party image by digest", () => {
    for (const file of COMPOSE_FILES) {
      for (const [name, service] of Object.entries(parse(file).services)) {
        if (name === "seshi" || service.image === undefined) continue;
        expect(service.image, `${file}: ${name}`).toMatch(/:[\w.-]+@sha256:[0-9a-f]{64}$/);
      }
    }
    // And the image README.md's backup command runs.
    const backup = read("README.md").match(/\bdebian:[\w.@:-]+/g) ?? [];
    expect(backup.length).toBeGreaterThan(0);
    for (const image of backup) expect(image).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("pin the seshi image tag to the workspace release version", () => {
    const model = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "..", "packages/ts/model/package.json"), "utf8"),
    );
    expect(read("compose.yaml")).toContain(`:\${KIT_IMAGE_TAG:-${model.version}}`);
  });
});
