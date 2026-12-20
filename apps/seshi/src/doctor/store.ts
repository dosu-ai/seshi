import type { ServerConfig } from "@seshi/config";
import { describeAwsCredentialSource, isAwsEndpoint } from "@seshi/store";
import type { CheckResult } from "./types";

/** `seshi doctor --config`'s store credential check: reports which credential source `S3Store`
 * resolved for `s3://` and `r2://` stores, and warns when an AWS S3 store omits `region`
 * (EC2 instances do not set `AWS_REGION`, so `seshi` would default to `us-east-1`). */
export function storeServerChecks(
  config: ServerConfig,
  env: Readonly<Record<string, string | undefined>>,
): CheckResult[] {
  const url = config.store.url;
  const scheme = url.startsWith("s3://") ? "s3" : url.startsWith("r2://") ? "r2" : undefined;
  if (!scheme) return [];
  const endpoint =
    config.store.endpoint ??
    (scheme === "r2" && (config.store.account_id ?? env.R2_ACCOUNT_ID)
      ? `https://${config.store.account_id ?? env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
      : (env.S3_ENDPOINT ?? env.AWS_ENDPOINT));
  const info = describeAwsCredentialSource({
    scheme,
    endpoint,
    hasConfigCredentials: config.store.credentials !== undefined,
    env,
  });
  const region = config.store.region ?? env.S3_REGION ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
  const aws = scheme === "s3" && isAwsEndpoint(endpoint);
  if (info.status === "fail") {
    return [
      {
        id: "store-credentials",
        title: "Store credentials",
        status: "fail",
        summary: info.source,
        ...(info.detail ? { detail: [info.detail] } : {}),
      },
    ];
  }
  if (aws && !region) {
    return [
      {
        id: "store-credentials",
        title: "Store credentials",
        status: "warn",
        summary: `${info.source}; region unset (defaulting to us-east-1)`,
        hint: "set store.region (or AWS_REGION) explicitly; EC2 hosts do not set AWS_REGION by default",
      },
    ];
  }
  return [
    {
      id: "store-credentials",
      title: "Store credentials",
      status: "ok",
      summary: region ? `${info.source} (${region})` : info.source,
    },
  ];
}
