import { createHash } from "node:crypto";
import {
  CHANGE_SCHEMA,
  type ChangeEntry,
  type SessionMetadata,
  type Trace,
  upgradeMetadata,
  upgradeTrace,
} from "@seshi/model";
import { decodeJson, encodeJson, gunzipJson, type JsonUpdate, readJson, updateJson } from "./json";
import { changeSuffix, keys } from "./layout";
import { stamped, unstamped } from "./stamp";
import {
  getBytes,
  isPreconditionFailed,
  type PutResult,
  retryPause,
  type Store,
  type StoredObject,
  StoreError,
  type UpdateOptions,
} from "./store";

export { decodeJson, gunzipJson, gzipJsonDeterministic } from "./json";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function md5(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("hex");
}

export function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** How old an unnamed trace object must be before the orphan sweep deletes it (F2.5): a
 * publish may be in flight. Here, not in `sweep.ts`, so publish can use it without a cycle. */
export const SWEEP_MIN_AGE_MS = 60 * 60 * 1000;

/** How many times a publish reads the object again after another writer's write made its
 * conditional one fail. */
const PUBLISH_TRIES = 8;

export type PublishOutcome = "written" | "exists";

/** How an occupied key is treated. `immutable` is for content-addressed keys (a trace): the first
 * object wins, since whatever differs in a later one (timestamps, lineage) is outside the hash and
 * the first writer's view is as good as any. `replace` is for keys whose object may change (a
 * trace a redaction backfill rewrites under its hash): the same content is kept, and different
 * content replaces it. */
export type PublishMode = "immutable" | "replace";

export interface Published {
  outcome: PublishOutcome;
  /** This publish made the object: there was none at the key. Only then may a writer that gives
   * up delete it, since one that was there is another publish's to name, even when this one
   * wrote its own content over it (`replace` mode). */
  created: boolean;
  /** The ETag of the object as this publish left it, when the store says. Another writer's
   * publish of the same key changes it, so a delete with `If-Match` it fails once anyone else
   * means to name the object (`deleteUnlessWrittenSince`). */
  etag?: string;
}

/** Write the gzip object `body` at `key` unless it is already there, and verify what landed.
 *
 * Every write is `stamped`: its bytes, and so its ETag, are its own. An object already there is
 * written again, its content as it was (or, in `replace` mode with different content, `body`)
 * with a stamp of its own, `If-Match` the ETag read. So a delete that judged the object (old and
 * unnamed for the sweep, unlisted for a writer that gave up) and is made `If-Match` the ETag it
 * judged fails after this publish, which will name the object (spec/layout.md, "The publish
 * protocol"). Verification is by the ETag when it is the bytes' MD5 (a single-part PUT on S3
 * without SSE-KMS or SSE-C, R2, MinIO, and `fs`), else by reading the object back. */
export async function publishObject(
  store: Store,
  key: string,
  body: Uint8Array,
  contentType: string,
  mode: PublishMode = "immutable",
): Promise<Published> {
  const content = unstamped(body);
  for (let attempt = 1; ; attempt++) {
    const current = await store.get(key);
    const same = current !== null && sameContent(current.body, content);
    const outcome: PublishOutcome =
      current !== null && (mode === "immutable" || same) ? "exists" : "written";
    const bytes = stamped(outcome === "exists" ? (current as StoredObject).body : body);
    let put: PutResult;
    try {
      put = await store.put(key, bytes, {
        contentType,
        ...(current ? { ifMatch: current.etag } : { ifNoneMatch: "*" }),
      });
    } catch (err) {
      if (isPreconditionFailed(err) && attempt < PUBLISH_TRIES) continue;
      throw err;
    }
    const kept = outcome === "exists" ? unstamped((current as StoredObject).body) : content;
    const after = await store.stat(key);
    if (!after || !(await matches(store, key, after.etag, md5(bytes), kept))) {
      throw new StoreError(`verification failed after writing ${key}`);
    }
    const etag = put.etag ?? (after.etag === md5(bytes) ? after.etag : undefined);
    const created = current === null;
    return etag === undefined ? { outcome, created } : { outcome, created, etag };
  }
}

function sameContent(stored: Uint8Array, content: Uint8Array): boolean {
  try {
    return sha256(unstamped(stored)) === sha256(content);
  } catch {
    return false; // not gzip: not this content
  }
}

/** Whether the object at `key` holds `content`: its ETag is the MD5 of the bytes just written,
 * or it reads back as `content`. An ETag that looks like an MD5 need not be one (S3's under
 * SSE-KMS or SSE-C is 32 hex digits of something else), so any other ETag means reading it back.
 * Another writer's stamp since changes the bytes and the ETag, not the content. */
async function matches(
  store: Store,
  key: string,
  etag: string | undefined,
  wantMd5: string,
  content: Uint8Array,
): Promise<boolean> {
  if (etag === wantMd5) return true;
  const got = await getBytes(store, key);
  return got !== null && sameContent(got, content);
}

/** Delete the object at `key` if it is still as `etag` says, that is unless anyone wrote it
 * since (a publish of the same content writes it again: `publishObject`). True when it was
 * deleted; false when it was written since, or there is no ETag to go by. */
export async function deleteUnlessWrittenSince(
  store: Store,
  key: string,
  etag: string | undefined,
): Promise<boolean> {
  if (etag === undefined) return false;
  try {
    await store.delete(key, { ifMatch: etag });
    return true;
  } catch (err) {
    if (isPreconditionFailed(err)) return false;
    throw err;
  }
}

/** A `metadata.json` as stored, decoded; one written before seshi 0.16 has its `agent` read
 * as `format`. Every reader of metadata decodes it with this. Throws for bytes that are not
 * JSON; does not check the shape. */
export function decodeMetadata(bytes: Uint8Array): SessionMetadata {
  return upgradeMetadata(decodeJson<SessionMetadata>(bytes));
}

/** A stored trace (gzipped JSON), decoded; one written before seshi 0.16 has its `agent` read
 * as `format`. Every reader of traces decodes them with this. Throws for bytes that are not
 * gzipped JSON; does not check the shape. */
export function decodeTrace(bytes: Uint8Array): Trace {
  return upgradeTrace(gunzipJson<Trace>(bytes));
}

export async function readMetadata(
  store: Store,
  owner: string,
  archive: string,
): Promise<SessionMetadata | null> {
  const bytes = await getBytes(store, keys.metadata(owner, archive));
  return bytes === null ? null : decodeMetadata(bytes);
}

/** Update a session's pointer with If-Match and retry on 412: `step` gets the pointer as it is
 * (null for a new session; one written before 0.16 with its `agent` read as `format`) and
 * returns the next one, or null to leave it alone. `step` may run more than once and must
 * depend only on what it is given. */
export async function updateMetadata(
  store: Store,
  owner: string,
  archive: string,
  step: (current: SessionMetadata | null) => SessionMetadata | null,
  options?: Omit<UpdateOptions, "contentType">,
): Promise<JsonUpdate<SessionMetadata>> {
  const result = await updateJson<SessionMetadata>(
    store,
    keys.metadata(owner, archive),
    (current) => step(current === null ? null : upgradeMetadata(current)),
    options,
  );
  return { ...result, value: result.value === null ? null : upgradeMetadata(result.value) };
}

/** Append one entry to the owner's change feed. The key is the entry's stamp, its session's
 * archive id, a random suffix and what changed (`keys.change`), so no two entries share one,
 * however close together they are written; an entry written twice is two entries, which readers
 * that read the current metadata take as one. */
export async function appendChange(
  store: Store,
  entry: Omit<ChangeEntry, "schema">,
): Promise<string> {
  const key = keys.change(
    entry.owner,
    entry.at,
    entry.archive_id,
    changeSuffix(),
    entry.kind,
    entry.content_hash,
  );
  await store.put(key, encodeJson({ schema: CHANGE_SCHEMA, ...entry }), {
    contentType: "application/json",
  });
  return key;
}

/** What a step of `updateMetadataWithChange` decides: the next pointer (null to leave it), and
 * the change entry that pointer needs (null for none). */
export interface ChangeUpdate {
  next: SessionMetadata | null;
  change: Omit<ChangeEntry, "schema"> | null;
}

export interface PointerWithChange<U extends ChangeUpdate = ChangeUpdate>
  extends JsonUpdate<SessionMetadata> {
  /** The last change entry's key, when one was written. */
  change: string | null;
  decided: U;
  attempts: U[];
}

/** Update a session's pointer as `updateMetadata` does, writing the change entry the update
 * needs first (decision 7 of 18: at least once). Each attempt reads the pointer, decides with
 * `step`, appends the entry it wants, then writes the pointer `If-Match` the ETag it read; a
 * `412` starts another attempt, with an entry of its own.
 *
 * The entry comes after the read the pointer write depends on. A reader that reads the entry and
 * then the metadata (Reading, in spec/layout.md) so reads the pointer this write replaces, or a
 * later one, never an earlier one. Since `step` wanted the change against that pointer, the
 * pointer does not show it yet, and the reader keeps the entry until the change lands (or it
 * ages out). An entry written before the read could be judged against an earlier pointer that
 * happened to show the same change, and taken as done before this write lands.
 *
 * A failure after the entry (the pointer update gives up, the process dies) leaves the entry
 * for a change that did not happen. `step` may run more than once and must depend only on what
 * it is given. `beforeWrite`, when given, runs for each attempt's decision just before its
 * pointer write. */
export async function updateMetadataWithChange<U extends ChangeUpdate>(
  store: Store,
  owner: string,
  archive: string,
  step: (current: SessionMetadata | null) => U,
  options: Omit<UpdateOptions, "contentType"> & {
    beforeWrite?: (decided: U) => Promise<void>;
  } = {},
): Promise<PointerWithChange<U>> {
  const key = keys.metadata(owner, archive);
  const retries = options.retries ?? 8;
  const attempts: U[] = [];
  let change: string | null = null;
  for (let attempt = 0; ; attempt++) {
    const current = await readJson<SessionMetadata>(store, key);
    const before = current === null ? null : upgradeMetadata(current.value);
    const decided = step(before);
    attempts.push(decided);
    if (decided.change) change = await appendChange(store, decided.change);
    if (decided.next === null) return { written: false, value: before, change, decided, attempts };
    await options.beforeWrite?.(decided);
    try {
      await store.put(key, encodeJson(decided.next), {
        contentType: "application/json",
        ...(current ? { ifMatch: current.etag } : { ifNoneMatch: "*" }),
      });
    } catch (err) {
      if (!isPreconditionFailed(err) || attempt >= retries) throw err;
      await (options.sleep ?? retryPause)(Math.min(200, 5 * 2 ** attempt) * (0.5 + Math.random()));
      continue;
    }
    return { written: true, value: upgradeMetadata(decided.next), change, decided, attempts };
  }
}

/** The boot-time write check: PUT then GET a fixed key, so a write-only policy without Delete
 * passes. */
export async function probe(store: Store, owner: string): Promise<void> {
  const key = keys.probe(owner);
  const body = encoder.encode(`${new Date().toISOString()}\n`);
  await store.put(key, body, { contentType: "text/plain" });
  const back = await getBytes(store, key);
  if (back === null || decoder.decode(back) !== decoder.decode(body)) {
    throw new StoreError(`probe mismatch at ${key}: wrote and read back different bytes`);
  }
}
