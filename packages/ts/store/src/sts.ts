import type { Fetch } from "@seshi/model";
import {
  type AwsCredentialSource,
  AwsCredentialsError,
  envAwsCredentials,
  roleCredentials,
} from "./aws-credentials";
import { renewAt, renewing } from "./renewing";
import { S3HttpError } from "./s3-fetch";
import { type SigningCredentials, sha256Hex, signRequest } from "./sigv4";

const STS_TIMEOUT_MS = 10_000;

export interface AssumeRoleOptions {
  roleArn: string;
  sessionName: string;
  externalId?: string;
  /** How long the keys last, in seconds; 3600 by default (STS allows 900 to the role's max). */
  durationSeconds?: number;
  credentials: SigningCredentials;
  /** The STS region; the regional endpoint is used when set, the global one otherwise. */
  region?: string;
  endpoint?: string;
  /** How long STS has to answer; 10 s by default. */
  timeoutMs?: number;
  fetch?: Fetch;
  now?: () => Date;
}

export interface AssumedCredentials extends SigningCredentials {
  sessionToken: string;
  expiration: Date;
}

function xmlValue(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return match?.[1]
    ?.replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

const AWS_REGION_RE = /^[a-z0-9-]+$/i;

function defaultStsEndpoint(region: string | undefined): string {
  if (!region) return "https://sts.amazonaws.com";
  if (!AWS_REGION_RE.test(region)) {
    throw new AwsCredentialsError(`invalid AWS region for STS endpoint: ${region}`);
  }
  const suffix = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
  return `https://sts.${region}.${suffix}`;
}

function isGlobalStsEndpoint(endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  try {
    return new URL(endpoint).hostname === "sts.amazonaws.com";
  } catch {
    return false;
  }
}

/** Call `AssumeRole` and return the role's temporary keys. A refusal (no permission, a wrong
 * external id) is an `S3HttpError` with STS's error code. */
export async function assumeRole(options: AssumeRoleOptions): Promise<AssumedCredentials> {
  const endpoint = options.endpoint ?? defaultStsEndpoint(options.region);
  // AWS's global STS endpoint (sts.amazonaws.com) only accepts SigV4 scope us-east-1.
  const region = isGlobalStsEndpoint(endpoint) ? "us-east-1" : (options.region ?? "us-east-1");
  const url = new URL(`${endpoint.replace(/\/+$/, "")}/`);
  const form = new URLSearchParams({
    Action: "AssumeRole",
    Version: "2011-06-15",
    RoleArn: options.roleArn,
    RoleSessionName: options.sessionName,
    DurationSeconds: String(options.durationSeconds ?? 3600),
  });
  if (options.externalId !== undefined) form.set("ExternalId", options.externalId);
  const body = new TextEncoder().encode(form.toString());
  const headers = await signRequest({
    method: "POST",
    url,
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    payloadHash: await sha256Hex(body),
    region,
    credentials: options.credentials,
    service: "sts",
    ...(options.now ? { date: options.now() } : {}),
  });
  const fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url.toString(), {
      method: "POST",
      headers,
      body: body as BodyInit,
      signal: AbortSignal.timeout(options.timeoutMs ?? STS_TIMEOUT_MS),
    });
    text = await response.text();
  } catch (err) {
    throw new AwsCredentialsError(
      `AssumeRole ${options.roleArn} via ${url.origin} failed: ${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
  if (!response.ok) {
    const code = xmlValue(text, "Code");
    const message = xmlValue(text, "Message");
    throw new S3HttpError(
      response.status,
      code,
      `AssumeRole ${options.roleArn}: ${response.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
    );
  }
  const accessKeyId = xmlValue(text, "AccessKeyId");
  const secretAccessKey = xmlValue(text, "SecretAccessKey");
  const sessionToken = xmlValue(text, "SessionToken");
  const expiration = xmlValue(text, "Expiration");
  const expires = expiration ? new Date(expiration) : undefined;
  if (!accessKeyId || !secretAccessKey || !sessionToken || !expires || Number.isNaN(+expires)) {
    throw new S3HttpError(response.status, undefined, "AssumeRole answered without credentials");
  }
  return { accessKeyId, secretAccessKey, sessionToken, expiration: expires };
}

export interface AssumedRoleCredentialsOptions {
  roleArn: string;
  sessionName?: string;
  externalId?: string;
  durationSeconds?: number;
  /** Credentials used to sign the STS AssumeRole call; falls back to `S3_*`/`AWS_*` env vars,
   * then ECS container credentials / EC2 IMDSv2 (`roleCredentials`). */
  baseCredentials?: SigningCredentials | AwsCredentialSource;
  region?: string;
  endpoint?: string;
  /** How long STS has to answer; 10 s by default. */
  timeoutMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: Fetch;
  now?: () => Date;
}

/** A renewing AWS credential source that calls STS `AssumeRole` for `roleArn` and caches the
 * temporary keys until five minutes before expiry. STS failures throw `AwsCredentialsError`
 * (never `S3HttpError`) so a bucket store does not mistake them for a bucket denial. */
export function assumedRoleCredentials(
  options: AssumedRoleCredentialsOptions,
): AwsCredentialSource {
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  const sessionName = options.sessionName ?? "seshi-sql";
  const endpoint = options.endpoint || env.AWS_ENDPOINT_URL_STS || undefined;
  const region = isGlobalStsEndpoint(endpoint)
    ? "us-east-1"
    : options.region || env.AWS_REGION || env.AWS_DEFAULT_REGION || undefined;
  let ambientRole: AwsCredentialSource | undefined;
  const resolveBase = async (): Promise<SigningCredentials> => {
    if (options.baseCredentials) {
      return typeof options.baseCredentials === "function"
        ? await options.baseCredentials()
        : options.baseCredentials;
    }
    const fromEnv = envAwsCredentials(env);
    if (fromEnv) return fromEnv;
    ambientRole ??= roleCredentials(env, {
      ...(options.fetch ? { fetch: options.fetch } : {}),
      now,
    });
    if (!ambientRole) {
      throw new AwsCredentialsError(
        `AssumeRole ${options.roleArn}: no base AWS credentials (AWS_* / S3_* in the environment, ECS task role, or EC2 instance role)`,
      );
    }
    return ambientRole();
  };
  return renewing(async () => {
    let fresh: AssumedCredentials;
    try {
      fresh = await assumeRole({
        roleArn: options.roleArn,
        sessionName,
        ...(options.externalId !== undefined ? { externalId: options.externalId } : {}),
        ...(options.durationSeconds !== undefined
          ? { durationSeconds: options.durationSeconds }
          : {}),
        credentials: await resolveBase(),
        ...(region ? { region } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.fetch ? { fetch: options.fetch } : {}),
        now,
      });
    } catch (err) {
      if (err instanceof AwsCredentialsError) throw err;
      throw new AwsCredentialsError(err instanceof Error ? err.message : String(err), err);
    }
    const at = now().getTime();
    return {
      value: {
        accessKeyId: fresh.accessKeyId,
        secretAccessKey: fresh.secretAccessKey,
        sessionToken: fresh.sessionToken,
      },
      renewAt: renewAt(at, fresh.expiration.getTime() - at),
      expiresAt: fresh.expiration.getTime(),
    };
  }, now);
}
