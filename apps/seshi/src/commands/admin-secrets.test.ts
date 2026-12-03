import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseAwsSecretUrl, SecretsTargetError, secretsTarget } from "./admin-secrets";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seshi-secrets-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const KEYS = { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" };

describe("--secrets-to file://", () => {
  it("writes a 0600 JSON file and merges later writes into it", async () => {
    const path = join(dir, "seshi-secrets.json");
    const target = secretsTarget(pathToFileURL(path).toString(), {});
    await target.check();
    await target.write({ admin_token: "a1", org_key: "o1" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    await target.write({ org_key: "o2" });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ admin_token: "a1", org_key: "o2" });
  });

  it("refuses a folder that is not there, and a file that is not a JSON object", async () => {
    await expect(
      secretsTarget(pathToFileURL(join(dir, "no", "x.json")).toString(), {}).check(),
    ).rejects.toThrow(SecretsTargetError);
    const path = join(dir, "x.json");
    writeFileSync(path, "[1]");
    await expect(secretsTarget(pathToFileURL(path).toString(), {}).check()).rejects.toThrow(
      /not a JSON object/,
    );
  });
});

describe("--secrets-to aws-sm://", () => {
  it("takes the region from the query, the ARN or AWS_REGION", () => {
    expect(parseAwsSecretUrl("aws-sm://seshi/admin?region=eu-west-1", {})).toEqual({
      id: "seshi/admin",
      region: "eu-west-1",
    });
    expect(
      parseAwsSecretUrl("aws-sm://arn:aws:secretsmanager:us-west-2:123456789012:secret:s-AbC", {}),
    ).toEqual({
      id: "arn:aws:secretsmanager:us-west-2:123456789012:secret:s-AbC",
      region: "us-west-2",
    });
    expect(parseAwsSecretUrl("aws-sm://s", { AWS_REGION: "us-east-2" }).region).toBe("us-east-2");
    expect(() => parseAwsSecretUrl("aws-sm://s", {})).toThrow(/no region/);
    expect(() =>
      parseAwsSecretUrl(
        "aws-sm://arn:aws:secretsmanager:us-west-2:1:secret:s?region=us-east-1",
        {},
      ),
    ).toThrow(/not the ARN's region/);
    expect(() => secretsTarget("vault://x", {})).toThrow(/not a target/);
  });

  function fakeSecretsManager(initial?: string) {
    let value = initial;
    let exists = true;
    const calls: { target: string; body: Record<string, unknown>; auth: string }[] = [];
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      const target = headers["x-amz-target"] ?? "";
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      calls.push({ target, body, auth: headers.authorization ?? "" });
      const notFound = () =>
        new Response(JSON.stringify({ __type: "ResourceNotFoundException", message: "nope" }), {
          status: 400,
        });
      if (!exists) return notFound();
      if (target === "secretsmanager.GetSecretValue") {
        return value === undefined ? notFound() : Response.json({ SecretString: value });
      }
      value = String(body.SecretString);
      return Response.json({ VersionId: "v" });
    };
    return {
      fetchImpl,
      calls,
      value: () => value,
      remove: () => {
        exists = false;
      },
    };
  }

  it("signs for secretsmanager and merges into the secret's JSON", async () => {
    const sm = fakeSecretsManager(JSON.stringify({ admin_token: "a1", other: "kept" }));
    const target = secretsTarget("aws-sm://seshi?region=us-east-1", KEYS, sm.fetchImpl);
    await target.check();
    await target.write({ org_key: "o1" });
    expect(JSON.parse(sm.value() ?? "")).toEqual({
      admin_token: "a1",
      other: "kept",
      org_key: "o1",
    });
    expect(sm.calls.at(-1)?.target).toBe("secretsmanager.PutSecretValue");
    expect(sm.calls.at(-1)?.auth).toContain("/us-east-1/secretsmanager/aws4_request");
  });

  it("starts from nothing for a secret with no value, and says when the secret is missing", async () => {
    const sm = fakeSecretsManager();
    const target = secretsTarget("aws-sm://seshi?region=us-east-1", KEYS, sm.fetchImpl);
    await target.check();
    expect(sm.value()).toBe("{}");
    await target.write({ admin_token: "a1" });
    expect(JSON.parse(sm.value() ?? "")).toEqual({ admin_token: "a1" });
    sm.remove();
    await expect(target.check()).rejects.toThrow(/create it first/);
  });

  it("fails the check when the secret cannot be written", async () => {
    const fetchImpl = async (_url: string, init?: RequestInit) => {
      const target = ((init?.headers ?? {}) as Record<string, string>)["x-amz-target"];
      return target === "secretsmanager.GetSecretValue"
        ? Response.json({ SecretString: "{}" })
        : new Response(JSON.stringify({ __type: "AccessDeniedException", message: "no" }), {
            status: 400,
          });
    };
    await expect(
      secretsTarget("aws-sm://seshi?region=us-east-1", KEYS, fetchImpl).check(),
    ).rejects.toThrow(/AccessDeniedException/);
  });

  it("will not replace a secret that holds something else", async () => {
    const sm = fakeSecretsManager("plain text");
    await expect(
      secretsTarget("aws-sm://seshi?region=us-east-1", KEYS, sm.fetchImpl).check(),
    ).rejects.toThrow(/not a JSON object/);
  });
});
