import type { Fetch } from "@seshi/model";
import { type AwsCredentialSource, AwsCredentialsError, roleCredentials } from "./aws-credentials";
import { renewAt, renewing } from "./renewing";
import { S3HttpError } from "./s3-fetch";
import { type SigningCredentials, sha256Hex, signRequest } from "./sigv4";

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

/** Call `AssumeRole` and return the role's temporary keys. A refusal (no permission, a wrong
 * external id) is an `S3HttpError` with STS's error code. */
export async function assumeRole(options: AssumeRoleOptions): Promise<AssumedCredentials> {
  const region = options.region ?? "us-east-1";
  const endpoint =
    options.endpoint ??
    (options.region ? `https://sts.${options.region}.amazonaws.com` : "https://sts.amazonaws.com");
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
  const response = await fetchImpl(url.toString(), {
    method: "POST",
    headers,
    body: body as BodyInit,
  });
  const text = await response.text();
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
  env?: Readonly<Record<string, string | undefined>>;
  fetch?: Fetch;
  now?: () => Date;
}

/** A renewing AWS credential source that calls STS `AssumeRole` for `roleArn` and caches the
 * temporary keys until five minutes before expiry. */
export function assumedRoleCredentials(
  options: AssumedRoleCredentialsOptions,
): AwsCredentialSource {
  const now = options.now ?? (() => new Date());
  const env = options.env ?? process.env;
  const sessionName = options.sessionName ?? "seshi-sql";
  let ambientRole: AwsCredentialSource | undefined;
  const resolveBase = async (): Promise<SigningCredentials> => {
    if (options.baseCredentials) {
      return typeof options.baseCredentials === "function"
        ? await options.baseCredentials()
        : options.baseCredentials;
    }
    const accessKeyId = env.S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = env.S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
    if (accessKeyId && secretAccessKey) {
      const sessionToken = env.S3_SESSION_TOKEN ?? env.AWS_SESSION_TOKEN;
      return {
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
      };
    }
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
    const fresh = await assumeRole({
      roleArn: options.roleArn,
      sessionName,
      ...(options.externalId !== undefined ? { externalId: options.externalId } : {}),
      ...(options.durationSeconds !== undefined
        ? { durationSeconds: options.durationSeconds }
        : {}),
      credentials: await resolveBase(),
      ...(options.region ? { region: options.region } : {}),
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      now,
    });
    const at = now().getTime();
    return {
      value: {
        accessKeyId: fresh.accessKeyId,
        secretAccessKey: fresh.secretAccessKey,
        sessionToken: fresh.sessionToken,
      },
      renewAt: renewAt(at, fresh.expiration.getTime() - at),
    };
  }, now);
}
