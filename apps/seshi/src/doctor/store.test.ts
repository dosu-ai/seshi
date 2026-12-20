import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type ServerConfig, serverConfigSchema } from "@seshi/config";
import { describe, expect, it } from "vitest";
import { EXIT } from "../cli/exit";
import { main } from "../main";
import { storeServerChecks } from "./store";

function config(toml: string, env: Record<string, string> = {}): ServerConfig {
  return loadConfig(serverConfigSchema, {
    file: "seshi.toml",
    env,
    fs: { readFile: () => toml, mode: () => 0o100600 },
  }).config;
}

describe("storeServerChecks", () => {
  it("emits nothing for folder, GCS, or Azure stores", () => {
    expect(storeServerChecks(config(`[store]\nurl = "file:///tmp/seshi"\n`), {})).toEqual([]);
    expect(storeServerChecks(config(`[store]\nurl = "gs://acme/seshi"\n`), {})).toEqual([]);
  });

  it("reports the active AWS credential source and explicit region", () => {
    expect(
      storeServerChecks(config(`[store]\nurl = "s3://acme/seshi"\nregion = "us-west-2"\n`), {}),
    ).toEqual([
      {
        id: "store-credentials",
        title: "Store credentials",
        status: "ok",
        summary: "EC2 instance role (IMDSv2) (us-west-2)",
      },
    ]);

    expect(
      storeServerChecks(config(`[store]\nurl = "s3://acme/seshi"\n`), {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/task",
        AWS_REGION: "eu-central-1",
      }),
    ).toEqual([
      {
        id: "store-credentials",
        title: "Store credentials",
        status: "ok",
        summary: "ECS task role (AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) (eu-central-1)",
      },
    ]);
  });

  it("warns when an AWS S3 store omits region and would default to us-east-1", () => {
    const checks = storeServerChecks(config(`[store]\nurl = "s3://acme/seshi"\n`), {});
    expect(checks).toEqual([
      expect.objectContaining({
        id: "store-credentials",
        status: "warn",
        summary: "EC2 instance role (IMDSv2); region unset (defaulting to us-east-1)",
      }),
    ]);
  });

  it("fails on unsupported IRSA or incomplete env keys", () => {
    expect(
      storeServerChecks(config(`[store]\nurl = "s3://acme/seshi"\nregion = "us-east-1"\n`), {
        AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token",
      }),
    ).toEqual([
      expect.objectContaining({
        id: "store-credentials",
        status: "fail",
        summary: "AWS_WEB_IDENTITY_TOKEN_FILE (EKS IRSA)",
      }),
    ]);

    expect(
      storeServerChecks(config(`[store]\nurl = "s3://acme/seshi"\nregion = "us-east-1"\n`), {
        AWS_ACCESS_KEY_ID: "only-id",
      }),
    ).toEqual([
      expect.objectContaining({
        id: "store-credentials",
        status: "fail",
        summary: "incomplete environment keys",
      }),
    ]);
  });

  it("surfaces store-credentials failures through seshi doctor --config --json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seshi-doctor-store-"));
    try {
      const file = join(dir, "seshi.toml");
      writeFileSync(file, '[store]\nurl = "s3://acme/seshi"\nregion = "us-east-1"\n', {
        mode: 0o600,
      });
      for (const [env, expected] of [
        [{ AWS_ACCESS_KEY_ID: "only-id" }, "incomplete environment keys"],
        [
          { AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/token" },
          "AWS_WEB_IDENTITY_TOKEN_FILE (EKS IRSA)",
        ],
        [{ AWS_EC2_METADATA_DISABLED: "true" }, "none (AWS_EC2_METADATA_DISABLED=true)"],
      ] as const) {
        const out: string[] = [];
        const err: string[] = [];
        const code = await main(["doctor", "--config", file, "--json"], {
          stdout: (line) => out.push(line),
          stderr: (line) => err.push(line),
          env: { HOME: dir, ...env },
        });
        expect(code, err.join("\n")).toBe(EXIT.attention);
        expect(JSON.parse(out.join("\n")).server).toEqual([
          expect.objectContaining({
            id: "store-credentials",
            status: "fail",
            summary: expected,
          }),
        ]);
      }
      // Unrelated StoreError subclasses (e.g. LayoutError for a deployment mismatch) must still
      // fail with EXIT.config, not be misclassified as store-credentials.
      const bucketDir = join(dir, "bucket");
      writeFileSync(
        join(dir, "folder.toml"),
        `[store]\nurl = "file://${bucketDir}"\ndeployment_id = "other"\n`,
        { mode: 0o600 },
      );
      const { mkdirSync } = await import("node:fs");
      mkdirSync(bucketDir, { recursive: true });
      writeFileSync(
        join(bucketDir, "seshi.json"),
        JSON.stringify({ schema: "seshi/1", deployment_id: "existing" }),
      );
      const mismatchOut: string[] = [];
      const mismatchErr: string[] = [];
      const mismatchCode = await main(["doctor", "--config", join(dir, "folder.toml"), "--json"], {
        stdout: (line) => mismatchOut.push(line),
        stderr: (line) => mismatchErr.push(line),
        env: { HOME: dir },
      });
      expect(mismatchCode, mismatchOut.join("\n")).toBe(EXIT.config);
      expect(mismatchOut.join("\n")).not.toContain("store-credentials");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
