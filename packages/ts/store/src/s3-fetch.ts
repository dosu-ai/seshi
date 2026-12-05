import { type Fetch, StoreError } from "@seshi/model";
import type { AwsCredentialSource } from "./aws-credentials";
import { BucketHttpError } from "./http-error";
import { encodeKeyPath, type SigningCredentials, sha256Hex, signRequest, uriEncode } from "./sigv4";
import { quote, unquote, xmlBlocks, xmlValues } from "./wire";

export interface FetchS3Options {
  bucket: string;
  region: string;
  /** `https://host[:port]`; absent for AWS, where the host is `<bucket>.s3.<region>.amazonaws.com`. */
  endpoint?: string;
  /** Keys, or where to get them before each request (a role's, which are renewed). */
  credentials: SigningCredentials | AwsCredentialSource;
  fetch?: Fetch;
}

export class S3HttpError extends BucketHttpError {
  constructor(status: number, code: string | undefined, message: string) {
    super(status, code, message);
    this.name = "S3HttpError";
  }
}

export class FetchS3Client {
  private readonly fetchImpl: Fetch;
  private readonly credentials: AwsCredentialSource;

  constructor(private readonly options: FetchS3Options) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    const { credentials } = options;
    this.credentials =
      typeof credentials === "function" ? credentials : () => Promise.resolve(credentials);
  }

  private url(key: string, query: Record<string, string | undefined> = {}): URL {
    const { bucket, region, endpoint } = this.options;
    const path = key ? `/${encodeKeyPath(key)}` : "/";
    const base = endpoint
      ? `${endpoint.replace(/\/+$/, "")}/${uriEncode(bucket)}${path}`
      : `https://${bucket}.s3.${region}.amazonaws.com${path}`;
    const url = new URL(base);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, v);
    return url;
  }

  private async send(
    method: string,
    url: URL,
    body?: Uint8Array,
    headers: Record<string, string> = {},
    extra: { decompress?: false } = {},
  ): Promise<Response> {
    const signed = await signRequest({
      method,
      url,
      headers,
      payloadHash: body ? await sha256Hex(body) : undefined,
      region: this.options.region,
      credentials: await this.credentials(),
    });
    return this.fetchImpl(url.toString(), {
      method,
      headers: signed,
      ...(body ? { body: body as BodyInit } : {}),
      // Bun's fetch option: hand over a `Content-Encoding` body as stored, not decoded.
      ...extra,
    } as RequestInit);
  }

  private static async fail(method: string, key: string, response: Response): Promise<never> {
    const text = await response.text().catch(() => "");
    const code = xmlValues(text, "Code")[0];
    const message = xmlValues(text, "Message")[0];
    throw new S3HttpError(
      response.status,
      code,
      `${method} ${key || "/"}: ${response.status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
    );
  }

  async get(key: string): Promise<{ body: Uint8Array; etag: string } | null> {
    const response = await this.send("GET", this.url(key));
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) return FetchS3Client.fail("GET", key, response);
    const etag = unquote(response.headers.get("etag")) ?? "";
    return { body: new Uint8Array(await response.arrayBuffer()), etag };
  }

  /** PUT, with `If-Match` / `If-None-Match` when given (S3 and R2 honour both on PUT); a
   * failed condition is a 412 (or S3's 409 `ConditionalRequestConflict` when two conditional
   * writes race), thrown as `S3HttpError`. */
  async put(
    key: string,
    body: Uint8Array,
    contentType: string,
    condition: { ifMatch?: string; ifNoneMatch?: "*" } = {},
  ): Promise<{ etag?: string }> {
    const headers: Record<string, string> = { "content-type": contentType };
    if (condition.ifMatch !== undefined) headers["if-match"] = quote(condition.ifMatch);
    if (condition.ifNoneMatch !== undefined) headers["if-none-match"] = condition.ifNoneMatch;
    const response = await this.send("PUT", this.url(key), body, headers);
    if (!response.ok) return FetchS3Client.fail("PUT", key, response);
    await response.body?.cancel();
    const etag = unquote(response.headers.get("etag"));
    return etag ? { etag } : {};
  }

  async head(key: string): Promise<{ size: number; etag?: string; modified?: string } | null> {
    const response = await this.send("HEAD", this.url(key));
    if (response.status === 404) return null;
    if (!response.ok) return FetchS3Client.fail("HEAD", key, response);
    const etag = unquote(response.headers.get("etag"));
    const at = Date.parse(response.headers.get("last-modified") ?? "");
    return {
      size: Number(response.headers.get("content-length") ?? 0),
      ...(etag ? { etag } : {}),
      ...(Number.isFinite(at) ? { modified: new Date(at).toISOString() } : {}),
    };
  }

  async delete(key: string, condition: { ifMatch?: string } = {}): Promise<void> {
    const headers: Record<string, string> = {};
    if (condition.ifMatch !== undefined) headers["if-match"] = quote(condition.ifMatch);
    const response = await this.send("DELETE", this.url(key), undefined, headers);
    if (!response.ok && response.status !== 404) {
      return FetchS3Client.fail("DELETE", key, response);
    }
    await response.body?.cancel();
  }

  private basePath(): string {
    const { bucket, endpoint } = this.options;
    if (!endpoint) return "";
    const endpointPath = new URL(endpoint.replace(/\/+$/, "")).pathname.replace(/\/+$/, "");
    return `${endpointPath}/${uriEncode(bucket)}`;
  }

  /** Build the URL for `key` and verify WHATWG URL parsing did not normalize or rewrite its path
   * (such as `.` or `..` segments), and that decoding the request path segments returns the exact
   * listed key. Throws `StoreError` otherwise. */
  verifiedUrl(key: string, query: Record<string, string | undefined> = {}): URL {
    if (!key) {
      throw new StoreError("refusing to address an empty object key");
    }
    let encoded: string;
    try {
      encoded = encodeKeyPath(key);
    } catch (err) {
      throw new StoreError(
        `refusing to address key ${JSON.stringify(key)}: key cannot be URI-encoded`,
        err,
      );
    }
    const base = this.basePath();
    const expectedPathname = `${base}/${encoded}`;
    const url = this.url(key, query);
    if (url.pathname !== expectedPathname || url.hash !== "") {
      throw new StoreError(
        `refusing to address key ${JSON.stringify(key)}: request path ${JSON.stringify(url.pathname)} does not match encoded key path ${JSON.stringify(expectedPathname)}`,
      );
    }
    const prefix = `${base}/`;
    if (!url.pathname.startsWith(prefix)) {
      throw new StoreError(
        `refusing to address key ${JSON.stringify(key)}: request path ${JSON.stringify(url.pathname)} escaped bucket prefix`,
      );
    }
    const pathKey = url.pathname.slice(prefix.length);
    let decoded: string;
    try {
      decoded = pathKey.split("/").map(decodeURIComponent).join("/");
    } catch (err) {
      throw new StoreError(
        `refusing to address key ${JSON.stringify(key)}: request path ${JSON.stringify(url.pathname)} failed to decode`,
        err,
      );
    }
    if (decoded !== key) {
      throw new StoreError(
        `refusing to address key ${JSON.stringify(key)}: decoded request path ${JSON.stringify(decoded)} does not match listed key`,
      );
    }
    return url;
  }

  async deleteVersion(key: string, versionId: string): Promise<"deleted" | "not_found"> {
    const url = this.verifiedUrl(key, { versionId });
    const response = await this.send("DELETE", url);
    if (response.status === 404) {
      await response.body?.cancel();
      return "not_found";
    }
    if (!response.ok) {
      return FetchS3Client.fail("DELETE", key, response);
    }
    await response.body?.cancel();
    return "deleted";
  }

  async listVersions(options: {
    prefix: string;
    maxKeys: number;
    keyMarker?: string;
    versionIdMarker?: string;
  }): Promise<VersionListing> {
    const url = this.url("", {
      versions: "",
      prefix: options.prefix,
      "max-keys": String(options.maxKeys),
      "key-marker": options.keyMarker,
      "version-id-marker": options.versionIdMarker,
    });
    const response = await this.send("GET", url);
    if (!response.ok) return FetchS3Client.fail("LIST_VERSIONS", options.prefix, response);
    const xml = await response.text();
    const label = options.prefix || "/";
    const root =
      /^\s*(?:<\?xml[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<ListVersionsResult(?:\s[^>]*)?>([\s\S]*)<\/ListVersionsResult>(?:\s*<!--[\s\S]*?-->)*\s*$/.exec(
        xml,
      );
    if (!root) {
      throw new StoreError(
        `invalid ListObjectVersions response for ${label}: incomplete or missing ListVersionsResult`,
      );
    }
    const body = root[1] as string;
    if (/<\/?ListVersionsResult\b/.test(body) || /<Error\b/.test(body)) {
      throw new StoreError(
        `invalid ListObjectVersions response for ${label}: unexpected nested root or Error element`,
      );
    }
    const versionBlocks = xmlBlocks(body, "Version");
    const markerBlocks = xmlBlocks(body, "DeleteMarker");
    const topLevel = body
      .replace(/<Version(?:\s[^>]*)?>[\s\S]*?<\/Version>/g, "")
      .replace(/<DeleteMarker(?:\s[^>]*)?>[\s\S]*?<\/DeleteMarker>/g, "");
    if (/<\/?(?:Version|DeleteMarker)\b/.test(topLevel)) {
      throw new StoreError(
        `invalid ListObjectVersions response for ${label}: unclosed or malformed Version or DeleteMarker element`,
      );
    }
    const truncatedValues = xmlValues(topLevel, "IsTruncated");
    if (
      truncatedValues.length !== 1 ||
      (truncatedValues[0] !== "true" && truncatedValues[0] !== "false")
    ) {
      throw new StoreError(
        `invalid ListObjectVersions response for ${label}: missing or invalid IsTruncated value`,
      );
    }
    const truncated = truncatedValues[0] === "true";
    const parseEntry = (block: string, deleteMarker: boolean): ListedVersion => {
      const kind = deleteMarker ? "DeleteMarker" : "Version";
      if (/<\/?(?:Version|DeleteMarker)\b/.test(block)) {
        throw new StoreError(
          `invalid ListObjectVersions response for ${label}: malformed ${kind} block`,
        );
      }
      const keyValues = xmlValues(block, "Key");
      const versionIdValues = xmlValues(block, "VersionId");
      const isLatestValues = xmlValues(block, "IsLatest");
      const key = keyValues.length === 1 ? keyValues[0] : undefined;
      const versionId = versionIdValues.length === 1 ? versionIdValues[0] : undefined;
      const isLatest = isLatestValues.length === 1 ? isLatestValues[0] : undefined;
      if (!key || !versionId) {
        throw new StoreError(
          `invalid ListObjectVersions response for ${label}: ${kind} missing Key or VersionId`,
        );
      }
      if (isLatest !== "true" && isLatest !== "false") {
        throw new StoreError(
          `invalid ListObjectVersions response for ${label}: ${kind} missing or invalid IsLatest`,
        );
      }
      return {
        key,
        versionId,
        isLatest: isLatest === "true",
        deleteMarker,
      };
    };
    const versions: ListedVersion[] = [
      ...versionBlocks.map((b) => parseEntry(b, false)),
      ...markerBlocks.map((b) => parseEntry(b, true)),
    ];
    const nextKeyMarker = xmlValues(topLevel, "NextKeyMarker")[0] || undefined;
    const nextVersionIdMarker = xmlValues(topLevel, "NextVersionIdMarker")[0] || undefined;
    if (truncated && (!nextKeyMarker || !nextVersionIdMarker)) {
      throw new StoreError(
        `incomplete ListObjectVersions response for ${label}: truncated page is missing NextKeyMarker or NextVersionIdMarker`,
      );
    }
    return {
      versions,
      truncated,
      ...(nextKeyMarker ? { nextKeyMarker } : {}),
      ...(nextVersionIdMarker ? { nextVersionIdMarker } : {}),
    };
  }

  async list(options: {
    prefix: string;
    maxKeys: number;
    startAfter?: string;
  }): Promise<{ keys: string[]; truncated: boolean }> {
    const url = this.url("", {
      "list-type": "2",
      prefix: options.prefix,
      "max-keys": String(options.maxKeys),
      "start-after": options.startAfter,
    });
    const response = await this.send("GET", url);
    if (!response.ok) return FetchS3Client.fail("LIST", options.prefix, response);
    const xml = await response.text();
    const keys = xmlBlocks(xml, "Contents").flatMap((c) => xmlValues(c, "Key"));
    return { keys, truncated: xmlValues(xml, "IsTruncated")[0] === "true" };
  }

  async listObjects(options: {
    prefix: string;
    maxKeys: number;
    startAfter?: string;
    continuationToken?: string;
  }): Promise<ObjectListing> {
    const url = this.url("", {
      "list-type": "2",
      prefix: options.prefix,
      "max-keys": String(options.maxKeys),
      "start-after": options.startAfter,
      "continuation-token": options.continuationToken,
    });
    const response = await this.send("GET", url);
    if (!response.ok) return FetchS3Client.fail("LIST", options.prefix, response);
    const xml = await response.text();
    const objects: ListedObject[] = [];
    for (const contents of xmlBlocks(xml, "Contents")) {
      const key = xmlValues(contents, "Key")[0];
      if (key === undefined) continue;
      const size = Number(xmlValues(contents, "Size")[0] ?? 0);
      const etag = unquote(xmlValues(contents, "ETag")[0] ?? null) ?? "";
      const modified = xmlValues(contents, "LastModified")[0];
      objects.push({
        key,
        size: Number.isFinite(size) && size >= 0 ? size : 0,
        etag,
        ...(modified ? { last_modified: modified } : {}),
      });
    }
    const next = xmlValues(xml, "NextContinuationToken")[0];
    return {
      objects,
      truncated: xmlValues(xml, "IsTruncated")[0] === "true",
      ...(next ? { next_token: next } : {}),
    };
  }

  /** GET an object, or the part of it from byte `start` (a `Range` request), only while its
   * ETag is still `ifMatch` when given. Null when there is no object; a changed object is S3's
   * 412, thrown as `S3HttpError`. A backend that ignores `Range` answers the whole object
   * (status 200, `start` 0), which the caller handles the same way. The object's user
   * metadata (`x-amz-meta-*`) comes back with its prefix removed and names lower-cased. The
   * body is the bytes as stored: a `Content-Encoding` is reported, not undone (Bun's fetch
   * would otherwise inflate it without limit). */
  async getObject(
    key: string,
    options: { start?: number; ifMatch?: string } = {},
  ): Promise<FetchedObject | null> {
    const headers: Record<string, string> = {};
    if (options.start !== undefined && options.start > 0) {
      headers.range = `bytes=${options.start}-`;
    }
    if (options.ifMatch !== undefined) headers["if-match"] = quote(options.ifMatch);
    const response = await this.send("GET", this.url(key), undefined, headers, {
      decompress: false,
    });
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) return FetchS3Client.fail("GET", key, response);
    const body = new Uint8Array(await response.arrayBuffer());
    const metadata: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (lower.startsWith("x-amz-meta-")) metadata[lower.slice("x-amz-meta-".length)] = value;
    });
    // `Content-Range: bytes <first>-<last>/<total>` on a 206.
    const range = /^bytes (\d+)-\d+\/(\d+|\*)$/.exec(response.headers.get("content-range") ?? "");
    const partial = response.status === 206 && range !== null;
    const start = partial ? Number(range[1]) : 0;
    const total = partial && range[2] !== "*" ? Number(range[2]) : start + body.length;
    const encoding = response.headers.get("content-encoding");
    return {
      body,
      etag: unquote(response.headers.get("etag")) ?? "",
      start,
      size: total,
      metadata,
      ...(encoding ? { content_encoding: encoding } : {}),
    };
  }
}

export interface ListedObject {
  /** The full bucket key. */
  key: string;
  size: number;
  /** Unquoted. */
  etag: string;
  /** ISO 8601, as S3 reports it. */
  last_modified?: string;
}

export interface ObjectListing {
  objects: ListedObject[];
  truncated: boolean;
  next_token?: string;
}

export interface ListedVersion {
  /** The full bucket key. */
  key: string;
  versionId: string;
  isLatest: boolean;
  deleteMarker: boolean;
}

export interface VersionListing {
  versions: ListedVersion[];
  truncated: boolean;
  nextKeyMarker?: string;
  nextVersionIdMarker?: string;
}

export interface FetchedObject {
  /** The bytes from `start` to the end of the object. */
  body: Uint8Array;
  /** Unquoted. */
  etag: string;
  /** The offset of `body`'s first byte in the object: 0 unless a range was honoured. */
  start: number;
  /** The whole object's size. */
  size: number;
  /** User metadata, `x-amz-meta-` removed, names lower-cased. */
  metadata: Record<string, string>;
  content_encoding?: string;
}
