import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Fetch } from "@seshi/model";
import {
  type AwsCredentialSource,
  envAwsCredentials,
  roleCredentials,
  type SigningCredentials,
  sha256Hex,
  signRequest,
} from "@seshi/store";

/** What `seshi admin init --secrets-to` writes: one JSON object, merged into what the target
 * already holds, so `--rotate-org-key` replaces the org key and keeps the admin token. */
export interface InitSecrets {
  admin_token?: string;
  admin_id?: string;
  admin_owner?: string;
  org_key?: string;
  org_key_id?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

export class SecretsTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretsTargetError";
  }
}

export interface SecretsTarget {
  /** What the messages call it: the URL as given. */
  readonly url: string;
  /** Fails when the target cannot be written, before any token is made. */
  check(): Promise<void>;
  /** Merges `secrets` into what the target holds. */
  write(secrets: InitSecrets): Promise<void>;
}

export const SECRETS_TO_HELP =
  "--secrets-to file:///path (a JSON file, mode 0600) or aws-sm://<secret name or ARN>[?region=r] (AWS Secrets Manager; the secret must exist)";

/** The target `--secrets-to` names. */
export function secretsTarget(url: string, env: Env, fetchImpl: Fetch = fetch): SecretsTarget {
  if (url.startsWith("file://")) return fileTarget(url);
  if (url.startsWith("aws-sm://")) return awsSecretsManager(url, env, fetchImpl);
  throw new SecretsTargetError(
    `--secrets-to ${url}: not a target seshi writes to (${SECRETS_TO_HELP})`,
  );
}

function fileTarget(url: string): SecretsTarget {
  let path: string;
  try {
    path = fileURLToPath(url);
  } catch (err) {
    throw new SecretsTargetError(
      `--secrets-to ${url}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const read = (): Record<string, unknown> => {
    if (!existsSync(path)) return {};
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Falls through to the error below.
    }
    throw new SecretsTargetError(`${path} is there and is not a JSON object: move it away first`);
  };
  return {
    url,
    async check() {
      const dir = dirname(path);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) {
        throw new SecretsTargetError(`--secrets-to ${url}: ${dir} is not a folder`);
      }
      read();
      // The write makes a file beside it and renames it over the target: try both now.
      const probe = `${path}.${process.pid}.check`;
      try {
        writeFileSync(probe, "", { mode: 0o600 });
        rmSync(probe, { force: true });
        if (existsSync(path)) accessSync(path, constants.W_OK);
      } catch (err) {
        throw new SecretsTargetError(
          `--secrets-to ${url}: cannot write there: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    async write(secrets) {
      const next = `${JSON.stringify({ ...read(), ...secrets }, null, 2)}\n`;
      // Written whole and renamed, so a reader never sees half of it; 0600 from the start.
      const tmp = `${path}.${process.pid}.tmp`;
      writeFileSync(tmp, next, { mode: 0o600, flag: "w" });
      renameSync(tmp, path);
    },
  };
}

/** `aws-sm://<id>[?region=r]`: the id is a secret's name or ARN (which has colons, so this is
 * not parsed as a URL). The region is the query's, the ARN's, or AWS_REGION's. */
export function parseAwsSecretUrl(url: string, env: Env): { id: string; region: string } {
  const rest = url.slice("aws-sm://".length);
  const [idPart = "", query = ""] = rest.split("?", 2);
  let id: string;
  try {
    id = decodeURIComponent(idPart);
  } catch {
    throw new SecretsTargetError(`--secrets-to ${url}: the secret's name is not URL-encoded right`);
  }
  if (!id)
    throw new SecretsTargetError(`--secrets-to ${url}: name the secret: aws-sm://<name or ARN>`);
  const fromQuery = new URLSearchParams(query).get("region") ?? undefined;
  const fromArn = id.startsWith("arn:") ? id.split(":")[3] || undefined : undefined;
  if (fromQuery && fromArn && fromQuery !== fromArn) {
    throw new SecretsTargetError(
      `--secrets-to ${url}: ?region=${fromQuery} is not the ARN's region (${fromArn})`,
    );
  }
  const region = fromQuery ?? fromArn ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  if (!region) {
    throw new SecretsTargetError(
      `--secrets-to ${url}: no region (add ?region=…, use the secret's ARN, or set AWS_REGION)`,
    );
  }
  return { id, region };
}

interface AwsError {
  __type?: string;
  message?: string;
  Message?: string;
}

function awsSecretsManager(url: string, env: Env, fetchImpl: Fetch): SecretsTarget {
  const { id, region } = parseAwsSecretUrl(url, env);
  const endpoint = new URL(
    env.AWS_ENDPOINT_URL_SECRETS_MANAGER ||
      env.AWS_ENDPOINT_URL ||
      `https://secretsmanager.${region}.amazonaws.com/`,
  );
  let role: AwsCredentialSource | undefined;
  const credentials = async (): Promise<SigningCredentials> => {
    // Only AWS_* keys apply to Secrets Manager (not S3_*); check pairing strictly so a
    // half-set AWS_ACCESS_KEY_ID does not silently fall back to an instance role.
    const awsEnv = {
      AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
      AWS_SESSION_TOKEN: env.AWS_SESSION_TOKEN,
    };
    const fromEnv = envAwsCredentials(awsEnv);
    if (fromEnv) return fromEnv;
    role ??= roleCredentials(env, { fetch: fetchImpl });
    if (!role) {
      throw new SecretsTargetError(
        `--secrets-to ${url}: no AWS credentials (AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, an ECS task role, EKS Pod Identity, or an EC2 instance role)`,
      );
    }
    return role();
  };
  const call = async (
    action: "GetSecretValue" | "PutSecretValue",
    body: Record<string, unknown>,
  ): Promise<
    { ok: true; value: Record<string, unknown> } | { ok: false; error: AwsError; status: number }
  > => {
    const text = JSON.stringify(body);
    const headers = await signRequest({
      method: "POST",
      url: endpoint,
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": `secretsmanager.${action}`,
      },
      payloadHash: await sha256Hex(text),
      region,
      service: "secretsmanager",
      credentials: await credentials(),
    });
    let response: Response;
    try {
      response = await fetchImpl(endpoint.toString(), { method: "POST", headers, body: text });
    } catch (err) {
      throw new SecretsTargetError(
        `${action} ${id}: could not reach ${endpoint.host}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return response.ok
      ? { ok: true, value: answer }
      : { ok: false, error: answer, status: response.status };
  };
  const failure = (action: string, error: AwsError, status: number) =>
    new SecretsTargetError(
      `${action} ${id}: ${error.__type?.split("#").pop() ?? status}${
        error.message || error.Message ? `: ${error.message ?? error.Message}` : ""
      }`,
    );
  const read = async (): Promise<Record<string, unknown>> => {
    const got = await call("GetSecretValue", { SecretId: id });
    if (!got.ok) {
      // A secret made with no value yet answers ResourceNotFound for its AWSCURRENT version;
      // PutSecretValue then says whether the secret itself is there.
      if (got.error.__type?.endsWith("ResourceNotFoundException")) return {};
      throw failure("GetSecretValue", got.error, got.status);
    }
    const text = got.value.SecretString;
    if (typeof text !== "string" || !text.trim()) return {};
    try {
      const value = JSON.parse(text) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Falls through.
    }
    throw new SecretsTargetError(
      `${id} holds a value that is not a JSON object: seshi will not replace it (give an empty secret)`,
    );
  };
  const put = async (value: Record<string, unknown>) => {
    const answer = await call("PutSecretValue", {
      SecretId: id,
      SecretString: JSON.stringify(value),
    });
    if (!answer.ok) {
      if (answer.error.__type?.endsWith("ResourceNotFoundException")) {
        throw new SecretsTargetError(
          `${id} is not in Secrets Manager in ${region}: create it first (the OpenTofu modules in deploy/tofu do)`,
        );
      }
      throw failure("PutSecretValue", answer.error, answer.status);
    }
  };
  return {
    url,
    // Writes back what is there (or {}), so a missing secret, a missing PutSecretValue grant or
    // a KMS key that refuses fails here, before any token is made.
    async check() {
      await put(await read());
    },
    async write(secrets) {
      await put({ ...(await read()), ...secrets });
    },
  };
}
