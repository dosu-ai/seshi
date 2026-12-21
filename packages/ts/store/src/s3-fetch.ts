import { type Fetch, StoreError } from "@seshi/model";
import type { AwsCredentialSource } from "./aws-credentials";
import { BucketHttpError } from "./http-error";
import { encodeKeyPath, type SigningCredentials, sha256Hex, signRequest, uriEncode } from "./sigv4";
import { decodeXml, quote, unquote, xmlBlocks, xmlValues } from "./wire";

interface XmlElement {
  tag: string;
  children: XmlElement[];
  text: string;
  hasText: boolean;
}

const XML_LOCAL_NAME = /^[A-Za-z_][A-Za-z0-9._-]*$/;
const XML_ATTR_NAME = /^[A-Za-z_:][A-Za-z0-9._:-]*$/;
const STRICT_XML_ENTITY = /^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;

const LIST_VERSIONS_LEAF_TAGS = new Set([
  "Name",
  "Prefix",
  "KeyMarker",
  "VersionIdMarker",
  "NextKeyMarker",
  "NextVersionIdMarker",
  "MaxKeys",
  "Delimiter",
  "EncodingType",
  "IsTruncated",
]);

const VERSION_LEAF_TAGS = new Set([
  "Key",
  "VersionId",
  "IsLatest",
  "LastModified",
  "ETag",
  "Size",
  "StorageClass",
  "ChecksumAlgorithm",
  "ChecksumType",
]);

const DELETE_MARKER_LEAF_TAGS = new Set(["Key", "VersionId", "IsLatest", "LastModified"]);
const OWNER_LEAF_TAGS = new Set(["ID", "DisplayName"]);
const RESTORE_STATUS_LEAF_TAGS = new Set(["IsRestoreInProgress", "RestoreExpiryDate"]);

function isXmlSpace(ch: string | undefined): boolean {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function failXml(label: string, detail: string): never {
  throw new StoreError(`invalid ListObjectVersions response for ${label}: ${detail}`);
}

function validateStrictXmlText(rawText: string, label: string): void {
  let pos = rawText.indexOf("&");
  while (pos !== -1) {
    const match = STRICT_XML_ENTITY.exec(rawText.slice(pos));
    if (!match) {
      failXml(label, "malformed or undeclared entity reference in character data");
    }
    const entity = match[1] as string;
    if (entity[0] === "#") {
      const code =
        entity[1] === "x"
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
      if (
        !Number.isFinite(code) ||
        code <= 0 ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff)
      ) {
        failXml(label, `invalid numeric character reference ${JSON.stringify(match[0])}`);
      }
    }
    pos = rawText.indexOf("&", pos + match[0].length);
  }
}

/** Strict fail-closed XML parser for `ListObjectVersions`: rejects namespace-prefixed elements,
 * unbalanced or mismatched tags, duplicate attributes, unexpected XML constructs, and trailing
 * content. */
function parseStrictXml(xml: string, label: string): XmlElement {
  let i = xml.startsWith("\uFEFF") ? 1 : 0;
  const len = xml.length;
  while (i < len && isXmlSpace(xml[i])) i++;
  if (xml.startsWith("<?xml", i) && (isXmlSpace(xml[i + 5]) || xml[i + 5] === "?")) {
    const close = xml.indexOf("?>", i + 5);
    if (close === -1) failXml(label, "unclosed XML declaration");
    i = close + 2;
  }

  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;

  while (i < len) {
    if (xml[i] === "<") {
      if (xml.startsWith("<!--", i)) {
        const close = xml.indexOf("-->", i + 4);
        if (close === -1) failXml(label, "unclosed XML comment");
        if (xml.slice(i + 4, close).includes("--")) failXml(label, "invalid XML comment");
        i = close + 3;
        continue;
      }
      if (xml.startsWith("<?", i) || xml.startsWith("<!", i)) {
        failXml(label, "unexpected XML construct");
      }
      if (xml[i + 1] === "/") {
        let j = i + 2;
        const nameStart = j;
        while (j < len && !isXmlSpace(xml[j]) && xml[j] !== ">") j++;
        const name = xml.slice(nameStart, j);
        if (name.includes(":")) {
          failXml(label, `namespace-prefixed element </${name}> is not allowed`);
        }
        if (!XML_LOCAL_NAME.test(name)) {
          failXml(label, `malformed closing tag </${name}>`);
        }
        while (j < len && isXmlSpace(xml[j])) j++;
        if (xml[j] !== ">") failXml(label, `malformed closing tag </${name}>`);
        if (stack.length === 0) failXml(label, `unexpected closing tag </${name}>`);
        const top = stack.pop() as XmlElement;
        if (top.tag !== name) {
          failXml(label, `mismatched closing tag </${name}> for <${top.tag}>`);
        }
        i = j + 1;
        continue;
      }

      if (stack.length === 0 && root !== null) {
        failXml(label, "multiple root elements");
      }
      let j = i + 1;
      const nameStart = j;
      while (j < len && !isXmlSpace(xml[j]) && xml[j] !== ">" && xml[j] !== "/") j++;
      const name = xml.slice(nameStart, j);
      if (name.includes(":")) {
        failXml(label, `namespace-prefixed element <${name}> is not allowed`);
      }
      if (!XML_LOCAL_NAME.test(name)) {
        failXml(label, `malformed opening tag <${name}>`);
      }

      let selfClosing = false;
      const seenAttrs = new Set<string>();
      for (;;) {
        const hadSpace = j < len && isXmlSpace(xml[j]);
        while (j < len && isXmlSpace(xml[j])) j++;
        if (j >= len) failXml(label, `unclosed tag <${name}>`);
        if (xml[j] === ">") {
          j++;
          break;
        }
        if (xml[j] === "/" && xml[j + 1] === ">") {
          selfClosing = true;
          j += 2;
          break;
        }
        if (!hadSpace) failXml(label, `malformed attribute in <${name}>`);
        const attrStart = j;
        while (
          j < len &&
          !isXmlSpace(xml[j]) &&
          xml[j] !== "=" &&
          xml[j] !== ">" &&
          xml[j] !== "/"
        ) {
          j++;
        }
        const attrName = xml.slice(attrStart, j);
        if (!XML_ATTR_NAME.test(attrName)) {
          failXml(label, `malformed attribute name ${JSON.stringify(attrName)} in <${name}>`);
        }
        if (seenAttrs.has(attrName)) {
          failXml(label, `duplicate attribute ${JSON.stringify(attrName)} in <${name}>`);
        }
        seenAttrs.add(attrName);
        while (j < len && isXmlSpace(xml[j])) j++;
        if (xml[j] !== "=") failXml(label, `missing '=' for attribute ${attrName} in <${name}>`);
        j++;
        while (j < len && isXmlSpace(xml[j])) j++;
        const quoteChar = xml[j];
        if (quoteChar !== '"' && quoteChar !== "'") {
          failXml(label, `unquoted attribute value for ${attrName} in <${name}>`);
        }
        j++;
        while (j < len && xml[j] !== quoteChar) {
          if (xml[j] === "<") {
            failXml(label, `invalid '<' in attribute ${attrName} of <${name}>`);
          }
          j++;
        }
        if (j >= len) failXml(label, `unclosed attribute ${attrName} in <${name}>`);
        j++;
      }

      const node: XmlElement = { tag: name, children: [], text: "", hasText: false };
      if (stack.length === 0) {
        root = node;
      } else {
        (stack[stack.length - 1] as XmlElement).children.push(node);
      }
      if (!selfClosing) stack.push(node);
      i = j;
      continue;
    }

    const nextLt = xml.indexOf("<", i);
    const end = nextLt === -1 ? len : nextLt;
    const rawText = xml.slice(i, end);
    if (rawText.includes("]]>")) failXml(label, "unexpected ']]>' in character data");
    if (stack.length === 0) {
      if (rawText.trim() !== "") failXml(label, "unexpected text outside root element");
    } else {
      const parent = stack[stack.length - 1] as XmlElement;
      if (rawText.trim() !== "") parent.hasText = true;
      validateStrictXmlText(rawText, label);
      parent.text += decodeXml(rawText);
    }
    i = end;
  }

  if (stack.length > 0) {
    failXml(label, `unclosed tag <${(stack[stack.length - 1] as XmlElement).tag}>`);
  }
  if (root === null) failXml(label, "incomplete or missing ListVersionsResult");
  return root;
}

function readLeaf(el: XmlElement, label: string): string {
  if (el.children.length > 0) {
    failXml(
      label,
      `unexpected child element <${(el.children[0] as XmlElement).tag}> inside <${el.tag}>`,
    );
  }
  return el.text;
}

function validateLeafContainer(
  el: XmlElement,
  allowedLeaves: ReadonlySet<string>,
  label: string,
): void {
  if (el.hasText) failXml(label, `unexpected text in <${el.tag}>`);
  const seen = new Set<string>();
  for (const child of el.children) {
    if (!allowedLeaves.has(child.tag)) {
      failXml(label, `unexpected element <${child.tag}> in <${el.tag}>`);
    }
    if (seen.has(child.tag)) {
      failXml(label, `duplicate element <${child.tag}> in <${el.tag}>`);
    }
    seen.add(child.tag);
    readLeaf(child, label);
  }
}

/** `xml` when it is a well-formed ListObjectsV2 answer; throws `StoreError` otherwise, so a
 * 200 from something else (a proxy's HTML page, say) or a cut-off or broken answer is never
 * read as fewer keys than the bucket holds. */
function listBucketXml(xml: string, prefix: string): string {
  const label = prefix || "/";
  let root: XmlElement;
  try {
    root = parseStrictXml(xml, label);
  } catch (err) {
    throw new StoreError(`invalid ListObjectsV2 response for ${label}: not well-formed XML`, err);
  }
  if (root.tag !== "ListBucketResult") {
    throw new StoreError(
      `invalid ListObjectsV2 response for ${label}: root element <${root.tag}>, not <ListBucketResult>`,
    );
  }
  return xml;
}

function parseListVersionsXml(xml: string, label: string): VersionListing {
  const root = parseStrictXml(xml, label);
  if (root.tag !== "ListVersionsResult") {
    failXml(label, `unexpected root element <${root.tag}>`);
  }
  if (root.hasText) {
    failXml(label, "unexpected text in ListVersionsResult");
  }

  const topLeaves = new Map<string, string>();
  const versions: ListedVersion[] = [];

  for (const child of root.children) {
    if (child.tag === "Version" || child.tag === "DeleteMarker") {
      const deleteMarker = child.tag === "DeleteMarker";
      if (child.hasText) failXml(label, `unexpected text in <${child.tag}>`);
      const allowedLeaves = deleteMarker ? DELETE_MARKER_LEAF_TAGS : VERSION_LEAF_TAGS;
      const fields = new Map<string, string>();
      const seenContainers = new Set<string>();
      for (const sub of child.children) {
        if (sub.tag === "Owner") {
          if (seenContainers.has("Owner")) {
            failXml(label, `duplicate element <Owner> in <${child.tag}>`);
          }
          seenContainers.add("Owner");
          validateLeafContainer(sub, OWNER_LEAF_TAGS, label);
          continue;
        }
        if (!deleteMarker && sub.tag === "RestoreStatus") {
          if (seenContainers.has("RestoreStatus")) {
            failXml(label, `duplicate element <RestoreStatus> in <${child.tag}>`);
          }
          seenContainers.add("RestoreStatus");
          validateLeafContainer(sub, RESTORE_STATUS_LEAF_TAGS, label);
          continue;
        }
        // Providers add their own scalar fields (MinIO puts ETag, Size and StorageClass on delete
        // markers; Ceph RGW adds Type). Accept any unprefixed leaf; only the fields purge acts on
        // are required and checked.
        const value = readLeaf(sub, label);
        if (!allowedLeaves.has(sub.tag) || sub.tag === "ChecksumAlgorithm") continue;
        if (fields.has(sub.tag)) {
          failXml(label, `duplicate element <${sub.tag}> in <${child.tag}>`);
        }
        fields.set(sub.tag, value);
      }
      const key = fields.get("Key");
      const versionId = fields.get("VersionId");
      const isLatest = fields.get("IsLatest");
      if (!key || !versionId) {
        failXml(label, `${child.tag} missing Key or VersionId`);
      }
      if (isLatest !== "true" && isLatest !== "false") {
        failXml(label, `${child.tag} missing or invalid IsLatest`);
      }
      versions.push({
        key,
        versionId,
        isLatest: isLatest === "true",
        deleteMarker,
      });
      continue;
    }

    if (!LIST_VERSIONS_LEAF_TAGS.has(child.tag)) {
      failXml(label, `unexpected element <${child.tag}> in ListVersionsResult`);
    }
    if (topLeaves.has(child.tag)) {
      failXml(label, `duplicate element <${child.tag}> in ListVersionsResult`);
    }
    topLeaves.set(child.tag, readLeaf(child, label));
  }

  if ((topLeaves.get("Delimiter") ?? "") !== "") {
    failXml(label, "unexpected Delimiter in ListVersionsResult");
  }
  if ((topLeaves.get("EncodingType") ?? "") !== "") {
    failXml(label, "unexpected EncodingType in ListVersionsResult");
  }
  const truncatedValue = topLeaves.get("IsTruncated");
  if (truncatedValue !== "true" && truncatedValue !== "false") {
    failXml(label, "missing or invalid IsTruncated value");
  }
  const truncated = truncatedValue === "true";
  const nextKeyMarker = topLeaves.get("NextKeyMarker") || undefined;
  const nextVersionIdMarker = topLeaves.get("NextVersionIdMarker") || undefined;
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
    return parseListVersionsXml(xml, label);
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
    const xml = listBucketXml(await response.text(), options.prefix);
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
    const xml = listBucketXml(await response.text(), options.prefix);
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
