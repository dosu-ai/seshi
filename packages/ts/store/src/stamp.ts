import { randomBytes } from "node:crypto";
import { StoreError } from "./store";

// A gzip member's header (RFC 1952): magic, method, flags, mtime, extra flags, OS, then the
// optional fields the flags name, in this order.
const FHCRC = 0x02;
const FEXTRA = 0x04;
const FNAME = 0x08;
const FCOMMENT = 0x10;
const FIXED = 10;

/** The comment `stamped` writes: this prefix and 32 hex digits. */
const PREFIX = "seshi-write:";

interface Header {
  flags: number;
  /** The fixed header and FEXTRA and FNAME, as they were. */
  kept: Uint8Array[];
  /** Where the compressed data starts. */
  body: number;
}

function zeroEnd(bytes: Uint8Array, from: number): number {
  const end = bytes.indexOf(0, from);
  if (end < 0) throw new StoreError("not a gzip object: a header field runs past its end");
  return end + 1;
}

function header(bytes: Uint8Array): Header {
  if (bytes.length < FIXED || bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8) {
    throw new StoreError("not a gzip object");
  }
  const flags = bytes[3] as number;
  let at = FIXED;
  if (flags & FEXTRA) at += 2 + ((bytes[at] as number) | ((bytes[at + 1] as number) << 8));
  if (flags & FNAME) at = zeroEnd(bytes, at);
  const kept = [bytes.subarray(0, at)];
  if (flags & FCOMMENT) at = zeroEnd(bytes, at);
  if (flags & FHCRC) at += 2;
  if (at > bytes.length) throw new StoreError("not a gzip object: its header runs past its end");
  return { flags, kept, body: at };
}

function rebuilt(bytes: Uint8Array, comment: string | null): Uint8Array {
  const { flags, kept, body } = header(bytes);
  const parts = [...kept];
  if (comment !== null) parts.push(new TextEncoder().encode(`${comment}\0`));
  parts.push(bytes.subarray(body));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  // The header CRC would cover the old header: it is dropped, as gzip allows.
  out[3] = (flags & ~(FHCRC | FCOMMENT)) | (comment === null ? 0 : FCOMMENT);
  return out;
}

/** `gz` with a comment in its gzip header that no other write carries. Readers ignore the
 * comment, so the object reads the same; its bytes, and so its ETag, are its own. A delete
 * made with `If-Match` the ETag it saw then fails once anyone has written the object since,
 * even with the same content. Throws for bytes that are not gzip. */
export function stamped(gz: Uint8Array): Uint8Array {
  return rebuilt(gz, `${PREFIX}${randomBytes(16).toString("hex")}`);
}

/** `gz` without its header comment: the bytes `stamped` was given, whatever the stamp. */
export function unstamped(gz: Uint8Array): Uint8Array {
  return rebuilt(gz, null);
}
