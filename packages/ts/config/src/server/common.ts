import * as z from "zod";

export const VISIBILITIES = ["org", "owner"] as const;
export const visibility = z.enum(VISIBILITIES);
export type Visibility = z.output<typeof visibility>;

export const STORE_URL = /^(?:file:\/\/\/?.*|\/.*|(?:s3|r2|az|gs):\/\/[^/\s]+(?:\/.*)?)$/;

export const storeUrl = z
  .string()
  .regex(
    STORE_URL,
    "a store URL: s3://bucket/prefix, r2://bucket/prefix, az://container/prefix, gs://bucket/prefix or file:///path",
  );

export const httpUrl = z.url({ protocol: /^https?$/, error: "an http:// or https:// URL" });

/** True for a plain http:// URL to a host other than this machine (localhost, *.localhost,
 * 127.0.0.0/8, ::1): what is sent there, a key included, crosses the network unencrypted. */
export function insecureRemoteUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return !(
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(host)
  );
}

export const sourceId = z
  .string()
  .max(63)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    "lower-case letters and digits, words joined by single -, up to 63 characters",
  );
