import { createHash } from "node:crypto";
import { type FormatRegistry, NormalizeError } from "@seshi/formats";
import {
  type AppliedEnvelope,
  DEFAULT_MAX_TOOL_CHARS,
  type DroppedPrefix,
  EMPTY_PREFIX_SHA256,
  type Envelope,
  Forbidden,
  type FormatSplit,
  IngestRejected,
  isStub,
  type Labels,
  type LlmCall,
  MAX_LABELS,
  type NormalizedRecord,
  type NormalizedState,
  type Normalizer,
  OffsetMismatch,
  PrefixHash,
  type PullRequestLink,
  prefixSha256,
  type ReceivedSpan,
  type RedactionSummary,
  SessionConflict,
  SessionExcluded,
  type SessionMetadata,
  SessionRejected,
  type ShippedState,
  type SpanPart,
  type SpanResource,
  StoreError,
  type StoreSessionResult,
  VERSION,
  type Visibility,
} from "@seshi/model";
import {
  type RecordRedaction,
  type RedactionRules,
  type Redactor,
  redactionRules,
  redactLlmCalls,
  ruleRedactor,
  withToolCallsRedacted,
} from "@seshi/redact";
import {
  archiveId,
  ensureLayout,
  isPreconditionFailed,
  listReviews,
  readMetadata,
  type Store,
  writeDropped,
  writeFailed,
  writeReview,
} from "@seshi/store";
import { copiedPrefix, planShipment } from "./continuation";
import {
  checkEnvelope,
  hasCaller,
  isLogEnvelope,
  type LogEnvelope,
  type SpanEnvelope,
  validScope,
} from "./envelope";
import { type FilterSetting, filterRulesFor, isFiltered } from "./filter";
import {
  getSession,
  getTrace,
  type IngestMetadata,
  type IngestResult,
  ingest,
  recordProgress,
  type StubInput,
  type WithheldCallIds,
  type WriteContext,
} from "./ingest";
import { DEFAULT_LIMITS, type Limits } from "./limits";
import { collectGarbage } from "./memory";
import { storedLinks } from "./pull-requests";
import { redactSpanPart } from "./spans";
import {
  type AssembledSession,
  type Authorization,
  type Authorizer,
  type HealthCounters,
  mayAddToSession,
  mayReplace,
  noHealth,
  noReview,
  permissiveAuthorizer,
  type ReviewDecision,
  type Reviewer,
  type ReviewNote,
  retractSecretMatches,
  type SpanAssembler,
  type SpanBatchResult,
} from "./stages";

export interface PipelineOptions {
  store: Store;
  formats: FormatRegistry;
  client?: string;
  now?: () => Date;
  /** The redaction stage; `ruleRedactor(redaction)` when omitted. */
  redactor?: Redactor;
  /** The operator's rules, added to the built-in ones, when no `redactor` is given. */
  redaction?: RedactionRules;
  /** The session filter (X4.10): config's `[filter]`, or the rules per source id
   * (`(id) => filterFor(config, id)`); `DEFAULT_FILTER` when omitted. */
  filter?: FilterSetting;
  /** Size caps, config's `[limits]`; `DEFAULT_LIMITS` when omitted. */
  limits?: Readonly<Limits>;
  /** A new session's whole jsonl log longer than this is written in pieces of at most this
   * many bytes, as an uploader sends it in chunks (`PIECE_BYTES` when omitted). */
  pieceBytes?: number;
  /** Stage 1; `permissiveAuthorizer()` when omitted. */
  authorizer?: Authorizer;
  /** Stage 5; `noReview()` when omitted. */
  reviewer?: Reviewer;
  /** Where span batches go; without one a span batch is refused (`unsupported_payload`). */
  assembler?: SpanAssembler;
  /** Source health; `noHealth()` when omitted. */
  health?: HealthCounters;
  /** The visibility of a new session whose envelope sets none (X5.10): the source's setting,
   * then the server's `default_visibility` (`(id) => visibilityFor(config, id)`); `org` when
   * omitted. The request and the token's default are the envelope's `visibility`. */
  visibility?: VisibilitySetting;
  /** The labels a source puts on every session it stores, by source id (`[[sources]]`
   * `labels`): they win over the envelope's own. */
  sourceLabels?: (sourceId: string) => Labels | undefined;
  /** The org's exclude list (`[capture] exclude`, as it runs now): the entry that names a
   * session's `repo`, if one does. Such a session is refused (`SessionExcluded`, 403
   * `excluded`) before anything of it is read: from a laptop, any source, any caller. */
  excludedRepo?: (repo: string) => string | undefined;
  /** The org's tool-call redaction list (`[capture] redact_tool_calls`, as it runs now): the
   * entry that names a session's `repo`, if one does. Such a session's records are stored with
   * every tool call's input and result replaced (`withToolCallsRedacted`), whoever sent it. */
  toolCallsRedactedFor?: (repo: string) => string | undefined;
  /** Where drop and failure records go (`sources/<id>/{dropped,failed}/`); `store` when
   * omitted. A serverless laptop keeps them in a folder of its own (F11.10). */
  records?: Store;
  /** Write the bucket's layout marker on the first write when there is none (true). A
   * serverless laptop never claims a bucket: without a marker its writes fail (F11.11). */
  createLayout?: boolean;
}

export type VisibilitySetting = Visibility | ((sourceId: string) => Visibility);

export interface FailedResult {
  status: "failed";
  code: string;
  message: string;
  /** The failure record's key under `sources/<id>/failed/`. */
  record: string;
}

export type SubmitResult = StoreSessionResult | FailedResult | SpanBatchResult;

export interface SubmitOptions {
  /** What a permanent failure does: `throw` it to the caller, or `record` it under
   * `sources/<id>/failed/` and answer `failed`. By default uploads and hooks throw and every
   * other source records (`hasCaller`). */
  onFailure?: "throw" | "record";
  /** The session's retraction secret (F9.7), as the caller sent it with a `replace`. An org-key
   * caller (`claimed`, X5.12) replaces a session only with it (`mayReplace`); never stored. */
  retractSecret?: string;
  /** A source that matched the session's place itself against the org's tool-call redaction
   * list (every repository of a Cursor Cloud agent, not only the envelope's `repo`): the entry.
   * Server-side only; nothing a client sends sets it. */
  redactToolCalls?: string;
}

const NOTHING: ShippedState = {
  records_total: 0,
  prefix_sha256: EMPTY_PREFIX_SHA256,
  bytes_total: 0,
};

const PLAN_ATTEMPTS = 3;

/** The size of the pieces a long whole log is written in: an uploader's default chunk. Only one
 * piece is ever normalized at a time, so a write's memory follows this, not the log's size. */
export const PIECE_BYTES = 8 * 1024 * 1024;

/** One piece of a whole log: its text is `text.slice(start, end)`, `offset` bytes in. */
interface Piece {
  start: number;
  end: number;
  offset: number;
}

/** A log cut into pieces of at most `max` bytes, each ending at a line end (a line longer than
 * `max` is a piece of its own); `undefined` when it fits in one piece. */
export function piecesOf(text: string, max: number): Piece[] | undefined {
  const pieces: Piece[] = [];
  let start = 0;
  let offset = 0;
  while (start < text.length) {
    let end = start;
    let bytes = 0;
    while (end < text.length) {
      const newline = text.indexOf("\n", end);
      const next = newline === -1 ? text.length : newline + 1;
      const line = utf8Length(text.slice(end, next));
      if (bytes > 0 && bytes + line > max) break;
      bytes += line;
      end = next;
    }
    pieces.push({ start, end, offset });
    offset += bytes;
    start = end;
  }
  return pieces.length > 1 ? pieces : undefined;
}

/** The idempotency key of a piece before a log's last one: derived from the envelope's, so a
 * resend finds the pieces already written. The last piece carries the envelope's own key. */
/** A piece's idempotency key: the envelope's, the piece's place and where it is cut, so a resend
 * cut elsewhere (another piece size) finds none of them and goes whole. */
function pieceKey(key: string, index: number, piece: Piece): string {
  const at = `${key}\n${index}\n${piece.offset}\n${piece.end - piece.start}`;
  return `piece#${createHash("sha256").update(at).digest("hex")}`;
}

/** A piece found the session not as `inPieces` left it: the log goes whole instead. */
class PiecesOverrun extends Error {}

class StalePlan extends Error {
  constructor() {
    super("the session changed while this envelope was written");
    this.name = "StalePlan";
  }
}

function rewrittenByBackfill(existing: SessionMetadata | null, planned: SessionMetadata): boolean {
  return (
    existing?.head !== planned.head ||
    existing?.repo !== planned.repo ||
    existing?.parent_session_id !== planned.parent_session_id ||
    existing?.redaction?.rule_set !== planned.redaction?.rule_set
  );
}

function isPermanent(err: unknown): err is { code: string; message: string } {
  return (
    err instanceof SessionRejected ||
    err instanceof OffsetMismatch ||
    err instanceof SessionConflict ||
    err instanceof Forbidden
  );
}

function isProtocolAnswer(err: unknown): boolean {
  return err instanceof OffsetMismatch;
}

const RECORDED_MESSAGE_LENGTH = 300;

/** A failure's message as a failure record keeps it: never content (X4.8). An adapter's or the
 * trace validator's message can quote what it could not read (`unknown role "…"`, a JSON parse
 * error naming the token), so double-quoted text is elided and the message is capped. */
export function recordedMessage(message: string): string {
  const scrubbed = message.replace(/"(?:[^"\\]|\\.)*"/g, '"…"');
  return scrubbed.length > RECORDED_MESSAGE_LENGTH
    ? `${scrubbed.slice(0, RECORDED_MESSAGE_LENGTH - 1)}…`
    : scrubbed;
}

function utf8Length(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function shippedOf(normalized: NormalizedState): ShippedState {
  return {
    records_total: normalized.records,
    prefix_sha256: normalized.prefix_sha256,
    bytes_total: normalized.bytes,
  };
}

function stateOf(records: readonly NormalizedRecord[], bytes: number): NormalizedState {
  const hash = PrefixHash.of(records);
  return {
    bytes,
    records: records.length,
    prefix_sha256: hash.digest(),
    hash_state: hash.export(),
  };
}

/** A recorded branch name, or undefined for the detached (`HEAD`) and empty values agents
 * record. */
function recordedBranch(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const branch = value.trim();
  return branch && branch !== "HEAD" ? branch : undefined;
}

function metaOf(records: readonly NormalizedRecord[]): NormalizedRecord | undefined {
  return records[0]?.role === "meta" ? records[0] : undefined;
}

/** What the envelope says about where and with what the session ran, for its trace and
 * session: the uploader's hints only fill what the log leaves out (`ingest`). */
function scopeOf(
  envelope: Envelope,
): Pick<IngestMetadata, "repo" | "commit" | "path_in_repo" | "client" | "hints"> {
  const { harness_version, model, ...scope } = validScope(envelope);
  const hints = {
    ...(harness_version !== undefined ? { agent_version: harness_version } : {}),
    ...(model !== undefined ? { model } : {}),
  };
  return { ...scope, ...(Object.keys(hints).length > 0 ? { hints } : {}) };
}

function stubMeta(envelope: Envelope): NormalizedRecord {
  return { role: "meta", source: envelope.format } as NormalizedRecord;
}

function replayed(applied: AppliedEnvelope, session: SessionMetadata): StoreSessionResult {
  const shipped: ShippedState = {
    records_total: applied.records_total,
    prefix_sha256: applied.prefix_sha256,
    bytes_total: applied.bytes_total,
  };
  if ((applied.status === "stored" || applied.status === "duplicate") && applied.content_hash) {
    return {
      status: applied.status,
      archive_id: session.archive_id,
      content_hash: applied.content_hash,
      session_id: session.session_id,
      records: applied.records ?? 0,
      events: applied.events ?? 0,
      ...shipped,
    };
  }
  return { status: applied.status === "dropped" ? "dropped" : "unchanged", ...shipped };
}

function callsFor(
  records: readonly NormalizedRecord[],
  calls: readonly LlmCall[] | undefined,
): LlmCall[] | undefined {
  if (!calls || calls.length === 0) return undefined;
  const named = new Set(
    records.map((r) => (r as { llm_call?: string }).llm_call).filter((id) => id !== undefined),
  );
  const kept = calls.filter((c) => named.has(c.id));
  return kept.length > 0 ? kept : undefined;
}

function withCounts(
  summary: RedactionSummary,
  extra: Readonly<Record<string, number>>,
): RedactionSummary {
  if (Object.keys(extra).length === 0) return summary;
  const counts = { ...summary.counts };
  for (const [rule, n] of Object.entries(extra)) counts[rule] = (counts[rule] ?? 0) + n;
  return { ...summary, counts };
}

/** Whether a part's ids are OTLP's: lowercase hex, 16 bytes of trace id and 8 of span id. */
function hasBucketSafeSpanIds(part: SpanPart): boolean {
  return /^[0-9a-f]{32}$/.test(part.trace_id) && /^[0-9a-f]{16}$/.test(part.span_id);
}

interface LogCut {
  records: number;
  bytes: number;
}

interface KeptPart {
  from: number;
  before: RecordRedaction;
  kept: RecordRedaction;
  normalized: NormalizedState;
}

function keptPartFrom(
  redactor: Redactor,
  raw: readonly NormalizedRecord[],
  from: number,
  bytes: number,
  before: RecordRedaction = redactor.redact(raw.slice(0, from)),
): KeptPart {
  const kept = redactor.redact(raw.slice(from), before.withheld);
  return { from, before, kept, normalized: stateOf([...before.records, ...kept.records], bytes) };
}

interface DroppedStartEnd extends LogCut {
  before?: RecordRedaction;
}

function droppedStartEnd(
  redactor: Redactor,
  raw: readonly NormalizedRecord[],
  dropped: DroppedPrefix,
  recordsBeforeCut: WholeOptions["recordsBeforeCut"],
): DroppedStartEnd {
  if (dropped.records > 0 && dropped.records <= raw.length) {
    const before = redactor.redact(raw.slice(0, dropped.records));
    if (prefixSha256(before.records, dropped.records) === dropped.prefix_sha256) {
      return { records: dropped.records, bytes: dropped.bytes, before };
    }
  }
  const cut = dropped.bytes > 0 ? recordsBeforeCut?.(dropped.bytes) : undefined;
  if (cut) return { records: Math.min(cut.records, raw.length), bytes: cut.bytes };
  return { records: Math.min(dropped.records, raw.length), bytes: dropped.bytes };
}

function droppedStartOf(session: SessionMetadata, stub: boolean): DroppedPrefix | undefined {
  return session.dropped_prefix ?? (stub ? session.normalized : undefined);
}

interface WholeOptions {
  replace: boolean;
  rebuild?: boolean;
  retract_secret?: string;
  llm_calls?: readonly LlmCall[];
  /** The pull requests the upload showed, read before redaction. */
  pull_requests?: readonly PullRequestLink[];
  arrived?: RedactionSummary;
  recordsBeforeCut?: (bytes: number) => LogCut | undefined;
}

function countsNotIn(
  total: RedactionSummary,
  stored: RedactionSummary | undefined,
): Record<string, number> {
  if (!stored || stored.rule_set !== total.rule_set) return { ...total.counts };
  const out: Record<string, number> = {};
  for (const [rule, n] of Object.entries(total.counts)) {
    const left = n - (stored.counts[rule] ?? 0);
    if (left > 0) out[rule] = left;
  }
  return out;
}

interface Run {
  /** The redactor and reviewer this write started with: a reload that swaps them mid-write
   * does not mix two config generations in one write. */
  redactor: Redactor;
  reviewer: Reviewer;
  envelope: Envelope;
  auth: Authorization;
  owner: string;
  archive: string;
  session: SessionMetadata | null;
}

interface Plan {
  write: NormalizedRecord[];
  continuation?: { from_record: number; prefix_sha256: string };
  replace?: boolean;
  normalized: NormalizedState;
  withheld: WithheldCallIds;
  summary: RedactionSummary;
  llm_calls?: readonly LlmCall[];
  /** The pull requests the upload showed, read before redaction: recorded on the trace. */
  pull_requests?: readonly PullRequestLink[];
  project?: string;
  branch?: string;
  guard: (existing: SessionMetadata | null) => void;
  sessionNormalizer?: Normalizer;
  dropped_prefix?: DroppedPrefix;
}

/** One trace of a write split past `[limits]`: what it writes, what it continues, and where
 * the session's log stands once it is in. */
interface Slice {
  records: NormalizedRecord[];
  continuation?: { from_record: number; prefix_sha256: string };
  normalized: NormalizedState;
}

/** The JSON bytes of `record` as one element of the records array `ingest` measures. */
function recordBytes(record: NormalizedRecord): number {
  return utf8Length(JSON.stringify(record));
}

/**
 * `write` (the plan's records as review left them) as several traces when one would be past
 * `limits` (`max_records`, `max_records_bytes`), which `ingest` refuses with `too_large`: the
 * first as the plan writes it (its continuation, if any), each next a continuation of the one
 * before, led by the session's meta record as a chunk's trace is. Together they are what one
 * trace would have held, so the session reads the same. Each but the last leaves the session's
 * log at the records it covers, its prefix hash, and `bytes` 0: a chunk sent meanwhile is
 * answered `offset_mismatch` with `expected: 0`, and the whole log sent again extends from
 * there, should the write stop part way.
 *
 * No cut parts records that name the same LLM call, so each call is stored in one trace and
 * counted once. The first trace of a session's first write holds a user record and an
 * assistant record, as any session's first trace must.
 *
 * Undefined when one trace holds it, or when it cannot be split: a single record past the bytes
 * (`ingest` then refuses it as before), a call's records past them together, a first trace that
 * would not be a conversation, or a continuation whose prefix hash cannot be resumed here
 * (`base`, the hash state at `plan.continuation.from_record`).
 */
export function sliceWrite(
  plan: Pick<Plan, "write" | "continuation" | "normalized">,
  write: readonly NormalizedRecord[],
  base: PrefixHash | undefined,
  limits: Pick<Limits, "max_records" | "max_records_bytes">,
): Slice[] | undefined {
  const sizes = write.map(recordBytes);
  const total = sizes.reduce((n, b) => n + b, 0) + Math.max(write.length - 1, 0) + 2;
  if (write.length <= limits.max_records && total <= limits.max_records_bytes) return undefined;
  const meta = metaOf(write);
  // A continuation's lead meta record is written again but not counted in the session's log;
  // a first write's is its first record.
  const lead = plan.continuation && meta ? 1 : 0;
  const hash = plan.continuation ? base : PrefixHash.empty();
  if (!hash || hash.records !== (plan.continuation?.from_record ?? 0)) return undefined;
  const leadBytes = meta ? (sizes[0] as number) : 0;
  const slices: Slice[] = [];
  let start = lead;
  while (start < write.length) {
    // The first slice of a first write starts with its own meta record; every other slice is a
    // continuation that repeats it.
    const repeats = meta !== undefined && (slices.length > 0 || lead === 1);
    const room = {
      records: limits.max_records - (repeats ? 1 : 0),
      bytes: limits.max_records_bytes - 2 - (repeats ? leadBytes + 1 : 0),
    };
    let end = start;
    let bytes = 0;
    while (end < write.length && end - start < room.records) {
      const next = bytes + (end > start ? 1 : 0) + (sizes[end] as number);
      if (next > room.bytes) break;
      bytes = next;
      end++;
    }
    // Not between two records of one LLM call.
    const callOf = (i: number) => (write[i] as { llm_call?: string } | undefined)?.llm_call;
    while (
      end > start &&
      end < write.length &&
      callOf(end) !== undefined &&
      callOf(end) === callOf(end - 1)
    ) {
      end--;
    }
    if (end === start) return undefined;
    if (slices.length === 0 && !plan.continuation) {
      const roles = new Set(write.slice(start, end).map((r) => r.role));
      if (!roles.has("user") || !roles.has("assistant")) {
        return undefined;
      }
    }
    const continuation =
      slices.length === 0
        ? plan.continuation
        : { from_record: hash.records, prefix_sha256: hash.digest() };
    for (let i = start; i < end; i++) hash.append(plan.write[i]);
    slices.push({
      records: [...(repeats ? [meta] : []), ...write.slice(start, end)],
      ...(continuation ? { continuation } : {}),
      normalized: {
        bytes: 0,
        records: hash.records,
        prefix_sha256: hash.digest(),
        hash_state: hash.export(),
      },
    });
    start = end;
  }
  // The split must end where the plan does, or it is not the plan's write.
  if (hash.records !== plan.normalized.records || hash.digest() !== plan.normalized.prefix_sha256) {
    return undefined;
  }
  const last = slices.at(-1) as Slice;
  last.normalized = plan.normalized;
  return slices;
}

interface Outcome {
  result: StoreSessionResult;
  replay?: boolean;
}

export class Pipeline {
  readonly store: Store;
  readonly records: Store;
  readonly formats: FormatRegistry;
  private readonly client: string;
  private readonly createLayout: boolean;
  private readonly now: () => Date;
  private redactor: Redactor;
  private readonly filter: FilterSetting | undefined;
  private readonly limits: Readonly<Limits>;
  private readonly pieceBytes: number;
  private readonly authorizer: Authorizer;
  private reviewer: Reviewer;
  private readonly assembler: SpanAssembler | undefined;
  readonly health: HealthCounters;
  private readonly visibility: VisibilitySetting;
  private readonly sourceLabels: ((sourceId: string) => Labels | undefined) | undefined;
  private readonly excludedRepo: ((repo: string) => string | undefined) | undefined;
  private readonly toolCallsRedactedFor: ((repo: string) => string | undefined) | undefined;
  private layoutChecked: Promise<unknown> | undefined;

  constructor(options: PipelineOptions) {
    this.store = options.store;
    this.records = options.records ?? options.store;
    this.createLayout = options.createLayout ?? true;
    this.formats = options.formats;
    this.client = options.client ?? `seshi/${VERSION}`;
    this.now = options.now ?? (() => new Date());
    this.redactor = options.redactor ?? ruleRedactor(options.redaction ?? redactionRules());
    this.filter = options.filter;
    this.limits = options.limits ?? DEFAULT_LIMITS;
    this.pieceBytes = options.pieceBytes ?? PIECE_BYTES;
    this.authorizer = options.authorizer ?? permissiveAuthorizer();
    this.reviewer = options.reviewer ?? noReview();
    this.assembler = options.assembler;
    this.health = options.health ?? noHealth();
    this.visibility = options.visibility ?? "org";
    this.sourceLabels = options.sourceLabels;
    this.excludedRepo = options.excludedRepo;
    this.toolCallsRedactedFor = options.toolCallsRedactedFor;
  }

  /** The redactor this envelope's write uses, chosen once for every path it takes (a log, a span
   * batch, an assembled session): the rules, with the tool-call pass first when the org's list
   * names the session (the source's own match, else its `repo`). A subagent's session there is
   * all its parent's tool call. */
  private redactorFor(
    envelope: Envelope,
    options: SubmitOptions,
    storedRepo?: string,
    base = this.redactor,
  ): Redactor {
    const repo = envelope.repo;
    const entry =
      options.redactToolCalls ??
      (repo === undefined ? undefined : this.toolCallsRedactedFor?.(repo)) ??
      (storedRepo && storedRepo !== repo ? this.toolCallsRedactedFor?.(storedRepo) : undefined);
    if (entry === undefined) return base;
    return withToolCallsRedacted(base, {
      subagent: envelope.parent_session_id !== undefined,
      grok: envelope.format === "grok",
    });
  }

  /** Refuse a session in a repository the org's exclude list names: nothing of it is stored. */
  private checkExcluded(envelope: Envelope): void {
    const repo = envelope.repo;
    if (repo === undefined || this.excludedRepo?.(repo) === undefined) return;
    throw new SessionExcluded();
  }

  /** The rules new writes redact with (a config reload). A write already going finishes with
   * the rules it started with. */
  setRedaction(rules: RedactionRules): void {
    this.redactor = ruleRedactor(rules);
  }

  /** The model review new writes go through (a config reload); `noReview()` for none. */
  setReviewer(reviewer: Reviewer | undefined): void {
    this.reviewer = reviewer ?? noReview();
  }

  private layout(): Promise<unknown> {
    this.layoutChecked ??= ensureLayout(this.store, {
      createdBy: this.client,
      create: this.createLayout,
    }).catch((err) => {
      this.layoutChecked = undefined;
      throw err;
    });
    return this.layoutChecked;
  }

  async submit(envelope: Envelope, options: SubmitOptions = {}): Promise<SubmitResult> {
    try {
      checkEnvelope(envelope);
      this.checkExcluded(envelope);
      const auth = await this.authorizer.authorize(envelope);
      const split = isLogEnvelope(envelope) ? this.split(envelope) : undefined;
      if (split) return await this.submitSplit(envelope as LogEnvelope, auth, split, options);
      if (!isLogEnvelope(envelope)) {
        return await this.spans(
          envelope as SpanEnvelope,
          auth,
          this.redactorFor(envelope, options),
        );
      }
      const { result, replay } = await this.log(envelope, auth, options);
      this.health.count(envelope.source_id, replay ? "duplicate" : result.status);
      return result;
    } catch (err) {
      return this.failed(envelope, err, options);
    }
  }

  /** A whole document that embeds other sessions (an ATIF document's subagents), split into
   * its own and theirs (`FormatRegistry.split`); `undefined` for one that embeds none, a chunk,
   * and an upload over the size cap, which the log path refuses. */
  private split(envelope: LogEnvelope): FormatSplit | undefined {
    const { payload } = envelope;
    if (payload.offset > 0 || !this.formats.has(envelope.format)) return undefined;
    if (utf8Length(payload.text) > this.limits.max_upload_bytes) return undefined;
    try {
      return this.formats.split(envelope.format, payload.text, envelope.session_key);
    } catch (err) {
      if (err instanceof NormalizeError) {
        throw new SessionRejected(`normalize_${err.code}`, err.message);
      }
      throw err;
    }
  }

  /** The document's own session, then each session it embeds as a session of its own: an
   * envelope like the document's, with the embedded session's key and transcript, its parent's
   * key as `parent_session_id`, and an idempotency key derived from the document's, so a resend
   * is answered as the first time. They are written parents first, and the answer is the
   * document's own session's. A session whose parent was not stored (failed, filtered, dropped by
   * review) is not written, nor are its own subagents. An embedded session's failure is recorded
   * (X4.8) and does not fail the upload, whose own session is stored: a session already filed
   * under its key with another parent, or none, is one, so that a document never writes into a
   * session another document's subagent or an unrelated upload owns. */
  private async submitSplit(
    envelope: LogEnvelope,
    auth: Authorization,
    split: FormatSplit,
    options: SubmitOptions,
  ): Promise<SubmitResult> {
    const own: LogEnvelope = {
      ...envelope,
      payload: { ...envelope.payload, text: split.transcript },
    };
    const result = await this.submit(own, options);
    const written = new Set<string>();
    if (result.status === "stored" || result.status === "unchanged") {
      written.add(envelope.session_key);
    }
    const { fork_of: _fork, shipped: _shipped, ...rest } = envelope;
    for (const sub of split.sessions) {
      if (!written.has(sub.parent_session_id)) continue;
      const child: LogEnvelope = {
        ...rest,
        session_key: sub.session_key,
        parent_session_id: sub.parent_session_id,
        idempotency_key: `subagent#${createHash("sha256")
          .update(`${envelope.idempotency_key}\n${sub.session_key}`)
          .digest("hex")}`,
        payload: { ...envelope.payload, text: sub.transcript },
      };
      const recorded: SubmitOptions = { ...options, onFailure: "record" };
      const existing = await readMetadata(
        this.store,
        auth.owner,
        archiveId(auth.owner, child.format, child.session_key),
      );
      if (
        existing !== null &&
        !isStub(existing) &&
        existing.parent_session_id !== sub.parent_session_id
      ) {
        await this.failed(
          child,
          new SessionConflict(
            `session ${child.session_key} is not a subagent of ${sub.parent_session_id}`,
          ),
          recorded,
        );
        continue;
      }
      let answer: SubmitResult;
      try {
        answer = await this.submit(child, recorded);
      } catch (err) {
        // Refused for good (a redacted session, one over the size cap, an excluded repository):
        // not written. Anything else (the store) fails the upload, which a resend retries.
        if (err instanceof IngestRejected || err instanceof SessionExcluded) continue;
        throw err;
      }
      if (answer.status === "stored" || answer.status === "unchanged") {
        written.add(sub.session_key);
      }
    }
    return result;
  }

  /** A session the span assembler rebuilt, through the filter, review and the write. The
   * assembler is the session's writer and rebuilds the whole session every time, so what does
   * not extend the stored trace replaces it. The idempotency key is the assembled records'
   * digest, not the batch's: the same assembly published twice is applied once. A permanent
   * failure is recorded, as for any source with no caller to tell (X4.8). */
  async publishAssembled(
    input: AssembledSession,
    options: SubmitOptions = {},
  ): Promise<StoreSessionResult | FailedResult> {
    const envelope: Envelope = {
      ...input.envelope,
      idempotency_key: `assembled#${prefixSha256(input.records, input.records.length)}`,
    };
    try {
      checkEnvelope(envelope);
      this.checkExcluded(envelope);
      const auth = await this.authorizer.authorize(envelope);
      const outcome = await this.planned(
        envelope,
        auth,
        (run) =>
          this.whole(run, input.records, 0, {
            replace: true,
            ...(input.llm_calls ? { llm_calls: input.llm_calls } : {}),
            ...(input.redaction ? { arrived: input.redaction } : {}),
          }),
        options,
      );
      this.health.count(envelope.source_id, outcome.replay ? "duplicate" : outcome.result.status);
      return outcome.result;
    } catch (err) {
      return this.failed(envelope, err, options);
    }
  }

  private async failed(
    envelope: Envelope,
    err: unknown,
    options: SubmitOptions,
  ): Promise<FailedResult> {
    if (!isPermanent(err)) throw err;
    const respond = options.onFailure ?? (hasCaller(envelope) ? "throw" : "record");
    if (err instanceof SessionExcluded) this.health.count(envelope.source_id, "excluded");
    else if (!isProtocolAnswer(err)) {
      this.health.count(envelope.source_id, respond === "throw" ? "rejected" : "failed");
    }
    if (respond === "throw") throw err;
    const message = recordedMessage(err.message);
    const record = await writeFailed(this.records, {
      at: this.now().toISOString(),
      source: envelope.source_id,
      source_kind: envelope.source,
      owner: envelope.owner,
      session_key: envelope.session_key,
      idempotency_key: envelope.idempotency_key,
      ...(envelope.provenance ? { provenance: envelope.provenance } : {}),
      code: err.code,
      message,
    });
    return { status: "failed", code: err.code, message, record };
  }

  private async spans(
    envelope: SpanEnvelope,
    auth: Authorization,
    redactor: Redactor,
  ): Promise<SpanBatchResult> {
    if (!this.assembler) {
      throw new SessionRejected(
        "unsupported_payload",
        "this deployment has no span assembler; span batches cannot be taken",
      );
    }
    if (!this.formats.has(envelope.format)) this.unsupported(envelope.format);
    const adapter = this.formats.get(envelope.format)?.spans;
    if (!adapter) {
      throw new SessionRejected(
        "unsupported_payload",
        `format ${envelope.format} takes logs, not span batches`,
      );
    }
    const { spans, resource = [] } = envelope.payload;
    const parts: { part: SpanPart; redaction: RedactionSummary }[] = [];
    let rejected = 0;
    for (const span of spans as unknown as ReceivedSpan[]) {
      let part: SpanPart;
      try {
        part = adapter.normalize(span, resource as unknown as SpanResource);
      } catch {
        rejected++;
        continue;
      }
      if (!hasBucketSafeSpanIds(part)) {
        rejected++;
        continue;
      }
      const redacted = redactSpanPart(redactor, part);
      parts.push({ part: redacted.part, redaction: redacted.summary });
    }
    if (parts.length === 0) {
      throw new SessionRejected(
        spans.length === 0 ? "empty" : "bad_spans",
        spans.length === 0 ? "the batch has no spans" : "no span in the batch could be read",
      );
    }
    const archive_id = archiveId(auth.owner, envelope.format, envelope.session_key);
    const { payload: _payload, ...about } = envelope;
    return this.assembler.accept({
      envelope: about,
      authorization: auth,
      archive_id,
      parts,
      ...(rejected > 0 ? { rejected } : {}),
    });
  }

  private unsupported(format: string): never {
    throw new SessionRejected(
      "unsupported_agent",
      `no normalizer for '${format}' (one of ${this.formats.sources.join(", ")})`,
    );
  }

  private async log(
    envelope: LogEnvelope,
    auth: Authorization,
    options: SubmitOptions,
  ): Promise<Outcome> {
    const { payload } = envelope;
    if (!this.formats.has(envelope.format)) this.unsupported(envelope.format);
    const max = this.limits.max_upload_bytes;
    if (utf8Length(payload.text) > max) {
      throw new IngestRejected("too_large", `upload exceeds ${max} bytes`);
    }
    if (payload.offset > 0) {
      if (payload.encoding !== "jsonl") {
        throw new SessionRejected("bad_chunk", "only a jsonl log can be sent in chunks");
      }
      if (!this.formats.isChunkable(envelope.format)) {
        throw new SessionRejected(
          "bad_chunk",
          `a ${envelope.format} document cannot be sent in chunks`,
        );
      }
      if (!payload.text.endsWith("\n")) {
        throw new SessionRejected("bad_chunk", "a chunk must end at a line boundary");
      }
      if (envelope.rebuild === true) {
        throw new SessionRejected("bad_chunk", "a rebuild sends the whole log, at offset 0");
      }
      return this.planned(
        envelope,
        auth,
        (run) => this.chunk(run, payload.text, payload.offset),
        options,
      );
    }
    if (!/\S/.test(payload.text)) throw new SessionRejected("empty", "transcript is empty");
    const parent = envelope.parent_session_id ?? this.parentOf(envelope.format, payload.text);
    if (parent !== undefined) envelope = { ...envelope, parent_session_id: parent };
    const pieces = this.piecesFor(envelope);
    if (pieces) {
      const outcome = await this.inPieces(envelope, auth, options, pieces);
      if (outcome) return outcome;
    }
    const { records, llm_calls, pull_requests } = this.normalize(
      envelope.format,
      payload.text,
      envelope.session_key,
    );
    return this.planned(
      envelope,
      auth,
      (run) =>
        this.whole(run, records, utf8Length(payload.text), {
          replace: envelope.replace === true,
          ...(envelope.rebuild === true ? { rebuild: true } : {}),
          ...(options.retractSecret !== undefined ? { retract_secret: options.retractSecret } : {}),
          ...(llm_calls ? { llm_calls } : {}),
          ...(pull_requests ? { pull_requests } : {}),
          recordsBeforeCut: (bytes) => this.recordsBeforeCut(envelope, bytes),
        }),
      options,
    );
  }

  /** The pieces a whole log is written in, or `undefined` when it goes in one write: only a
   * jsonl log in a format that takes chunks, ending at a line end, longer than one piece, and not
   * a rebuild or a fork (which read the stored session, or its parent's, against the whole log). */
  private piecesFor(envelope: LogEnvelope): Piece[] | undefined {
    const { payload } = envelope;
    if (payload.encoding !== "jsonl" || !this.formats.isChunkable(envelope.format))
      return undefined;
    if (envelope.rebuild === true || envelope.fork_of !== undefined || envelope.shipped) {
      return undefined;
    }
    // A model review judges the session whole, as its writer sent it, not a piece at a time.
    if (this.reviewer !== noReview()) return undefined;
    // A string of n UTF-16 units is at most 3n UTF-8 bytes: a short one is never cut.
    if (!payload.text.endsWith("\n") || payload.text.length * 3 <= this.pieceBytes) {
      return undefined;
    }
    return piecesOf(payload.text, this.pieceBytes);
  }

  /** A long whole log of a new session, written as an uploader that sends it in chunks would:
   * the first piece as a whole log (so the filter judges it, and it carries the meta record),
   * then each later piece as a chunk at its offset. Only one piece is normalized at a time. Each
   * piece is applied under its own idempotency key and the last under the envelope's, so a resend
   * after a failure part way carries on after the last piece written, and one after success is
   * answered as the first time. `undefined` (write the log whole) for a session already stored
   * that no earlier send of this log started, and for a first piece the filter turns away, which
   * the whole log may pass. The answer is the last piece's, as a chunked upload's last chunk's:
   * its trace is the session's head, and its totals are the whole log's. */
  private async inPieces(
    envelope: LogEnvelope,
    auth: Authorization,
    options: SubmitOptions,
    pieces: Piece[],
  ): Promise<Outcome | undefined> {
    await this.layout();
    const archive = archiveId(auth.owner, envelope.format, envelope.session_key);
    const session = await readMetadata(this.store, auth.owner, archive);
    const last = pieces.length - 1;
    const keys = pieces.map((piece, i) =>
      i === last ? envelope.idempotency_key : pieceKey(envelope.idempotency_key, i, piece),
    );
    let from = 0;
    if (session !== null) {
      const applied = new Set(session.applied?.map((a) => a.idempotency_key));
      const written = keys.findLastIndex((key) => applied.has(key));
      if (written < 0) return undefined;
      from = Math.min(written + 1, last);
    }
    let outcome: Outcome | undefined;
    let stored: Outcome | undefined;
    for (let i = from; i <= last; i++) {
      // The runtime would keep the last piece's garbage, and the upload's own copies before the
      // first, until the heap grew: collected here, a write's peak follows what is in use.
      collectGarbage();
      const piece = pieces[i] as Piece;
      const text = envelope.payload.text.slice(piece.start, piece.end);
      const part: LogEnvelope = {
        ...envelope,
        idempotency_key: keys[i] as string,
        payload: { ...envelope.payload, text, offset: piece.offset },
      };
      try {
        outcome =
          i === 0
            ? await this.firstPiece(part, auth, options)
            : await this.planned(part, auth, (run) => this.chunk(run, text, piece.offset), options);
      } catch (err) {
        // Another write moved the session meanwhile (a newer send of the log, or one that made
        // it first): the whole log goes, and is compared with what the session holds now.
        if (err instanceof PiecesOverrun || err instanceof OffsetMismatch) return undefined;
        throw err;
      }
      if (i === 0 && outcome.result.status === "filtered") return undefined;
      if (outcome.result.status === "stored") stored = outcome;
    }
    // A last piece that wrote nothing (only lines the session does not keep) answers with the
    // last trace the log wrote, and the whole log's totals.
    if (outcome && stored && outcome.result.status !== "stored") {
      const { records_total, prefix_sha256, bytes_total } = outcome.result as StoreSessionResult;
      return {
        ...outcome,
        result: { ...stored.result, records_total, prefix_sha256, bytes_total },
      };
    }
    return outcome;
  }

  /** A long log's first piece, written as a whole log of a new session. */
  private firstPiece(
    envelope: LogEnvelope,
    auth: Authorization,
    options: SubmitOptions,
  ): Promise<Outcome> {
    const { payload } = envelope;
    const { records, llm_calls, pull_requests } = this.normalize(
      envelope.format,
      payload.text,
      envelope.session_key,
    );
    return this.planned(
      envelope,
      auth,
      (run) => {
        // Made by another write since `inPieces` read it: not this log's first piece to write.
        if (run.session !== null) throw new PiecesOverrun();
        return this.whole(run, records, utf8Length(payload.text), {
          replace: envelope.replace === true,
          ...(llm_calls ? { llm_calls } : {}),
          ...(pull_requests ? { pull_requests } : {}),
        });
      },
      options,
    );
  }

  private recordsBeforeCut(envelope: LogEnvelope, bytes: number): LogCut | undefined {
    const { payload } = envelope;
    const cuttable = payload.encoding === "jsonl" && this.formats.isChunkable(envelope.format);
    if (!cuttable) return undefined;
    const encoded = new TextEncoder().encode(payload.text);
    let cut = Math.min(bytes, encoded.length);
    while (cut < encoded.length && encoded[cut - 1] !== 0x0a) cut++;
    const text = new TextDecoder().decode(encoded.subarray(0, cut));
    if (text.trim() === "") return { records: 0, bytes: cut };
    try {
      const { records } = this.normalize(envelope.format, text, envelope.session_key);
      return { records: records.length, bytes: cut };
    } catch (err) {
      if (err instanceof SessionRejected) return undefined;
      throw err;
    }
  }

  private async planned(
    envelope: Envelope,
    auth: Authorization,
    body: (run: Run) => Promise<StoreSessionResult>,
    options: SubmitOptions,
  ): Promise<Outcome> {
    await this.layout();
    const owner = auth.owner;
    const archive = archiveId(owner, envelope.format, envelope.session_key);
    const { reviewer, redactor: base } = this;
    for (let attempt = 1; ; attempt++) {
      const session = await readMetadata(this.store, owner, archive);
      if (session?.status === "redacted") {
        throw new IngestRejected("redacted", "session was redacted; it will not be stored again");
      }
      const applied = session?.applied?.find((a) => a.idempotency_key === envelope.idempotency_key);
      if (session && applied) return { result: replayed(applied, session), replay: true };
      if (session && !mayAddToSession(auth, session.owner_basis)) {
        throw new Forbidden(
          "an org-key caller cannot write to a session whose owner was verified; that person's own token can",
        );
      }
      // Use the same session snapshot for redaction and the guarded write, including retries.
      const parent = envelope.parent_session_id ?? session?.parent_session_id;
      const effective =
        parent === undefined ? envelope : { ...envelope, parent_session_id: parent };
      const redactor = this.redactorFor(effective, options, session?.repo, base);
      try {
        return {
          result: await body({
            redactor,
            reviewer,
            envelope: effective,
            auth,
            owner,
            archive,
            session,
          }),
        };
      } catch (err) {
        if (!(err instanceof StalePlan)) throw err;
        if (attempt >= PLAN_ATTEMPTS) {
          throw new StoreError("the session kept changing while this envelope was written");
        }
      }
    }
  }

  /** The parent a log names, a log its format cannot read refused as `normalize` refuses it. */
  private parentOf(format: string, text: string): string | undefined {
    try {
      return this.formats.parentOf(format, text);
    } catch (err) {
      if (err instanceof NormalizeError) {
        throw new SessionRejected(`normalize_${err.code}`, err.message);
      }
      throw err;
    }
  }

  /** `[limits] max_tool_chars` as normalization takes it: `null` for no cap. */
  private maxToolChars(): number | null {
    const max = this.limits.max_tool_chars ?? DEFAULT_MAX_TOOL_CHARS;
    return max === 0 ? null : max;
  }

  private normalize(
    format: string,
    text: string,
    sessionId: string,
    offset = 0,
    after?: string,
  ): { records: NormalizedRecord[]; llm_calls?: LlmCall[]; pull_requests?: PullRequestLink[] } {
    try {
      const outcome = this.formats.normalize({
        source: format,
        transcript: text,
        ...(offset > 0 ? { chunk: { offset, session_id: sessionId } } : {}),
        hints: {
          // A log with no times of its own carries on from the session's last stored record.
          ...(offset > 0 && after ? { after: new Date(after) } : {}),
          max_tool_chars: this.maxToolChars(),
        },
      });
      return outcome.empty ? { records: outcome.records } : outcome;
    } catch (err) {
      if (err instanceof NormalizeError) {
        throw new SessionRejected(`normalize_${err.code}`, err.message);
      }
      throw err;
    }
  }

  private async chunk(run: Run, text: string, offset: number): Promise<StoreSessionResult> {
    const { session, envelope } = run;
    if (!session?.normalized) {
      throw new OffsetMismatch(offset, 0);
    }
    const state = session.normalized;
    if (offset !== state.bytes) throw new OffsetMismatch(offset, state.bytes);
    const guard = (existing: SessionMetadata | null) => {
      const at = existing?.normalized?.bytes ?? 0;
      if (at !== offset) throw new OffsetMismatch(offset, at);
      if (rewrittenByBackfill(existing, session)) throw new StalePlan();
    };
    const {
      records: raw,
      llm_calls,
      pull_requests,
    } = this.normalize(envelope.format, text, envelope.session_key, offset, session.active_at);
    const redacted = run.redactor.redact(raw, session.withheld_calls ?? {});
    const bytes = offset + utf8Length(text);
    if (redacted.records.length === 0) {
      const normalized = { ...state, bytes };
      return this.progress(run, normalized, redacted.withheld, "unchanged", guard);
    }
    const hash = PrefixHash.resume(state.hash_state);
    for (const record of redacted.records) hash.append(record);
    const normalized: NormalizedState = {
      bytes,
      records: hash.records,
      prefix_sha256: hash.digest(),
      hash_state: hash.export(),
    };
    const meta = session.head ? await this.headMeta(run, session.head) : stubMeta(envelope);
    const sessionNormalizer = this.chunkSessionNormalizer(session, envelope.format);
    return this.commit(run, {
      sessionNormalizer,
      write: [...(meta ? [meta] : []), ...redacted.records],
      continuation: { from_record: state.records, prefix_sha256: state.prefix_sha256 },
      normalized,
      withheld: redacted.withheld,
      summary: redacted.summary,
      ...(llm_calls ? { llm_calls } : {}),
      ...(pull_requests ? { pull_requests } : {}),
      project: envelope.project ?? session.project,
      branch: envelope.branch ?? session.branch,
      guard,
    });
  }

  private chunkSessionNormalizer(session: SessionMetadata, format: string): Normalizer {
    const current = this.formats.normalizerFor(format);
    const builtWith = session.normalizer?.format_version;
    const prefixStaysStale = session.head !== undefined && this.formats.isStale(format, builtWith);
    return prefixStaysStale
      ? {
          name: current.name,
          version: current.version,
          ...(builtWith ? { format_version: builtWith } : {}),
        }
      : current;
  }

  private async headMeta(run: Run, head: string): Promise<NormalizedRecord | undefined> {
    const trace = await getTrace(this.store, run.owner, run.archive, head);
    if (trace === null) {
      const now = await readMetadata(this.store, run.owner, run.archive);
      if (now?.head !== head) throw new StalePlan();
      return undefined;
    }
    return metaOf(trace.records as NormalizedRecord[]);
  }

  private async whole(
    run: Run,
    raw: readonly NormalizedRecord[],
    bytes: number,
    options: WholeOptions,
  ): Promise<StoreSessionResult> {
    const { session, envelope } = run;
    const expectedHead = session?.head;
    const expectedPrefix = session?.normalized?.prefix_sha256;
    const guard = (existing: SessionMetadata | null) => {
      if (
        existing?.head !== expectedHead ||
        existing?.repo !== session?.repo ||
        existing?.parent_session_id !== session?.parent_session_id ||
        existing?.normalized?.prefix_sha256 !== expectedPrefix
      ) {
        throw new StalePlan();
      }
    };
    const meta = metaOf(raw);
    const branch = recordedBranch((meta as { git_branch?: unknown } | undefined)?.git_branch);
    const common = {
      llm_calls: options.llm_calls,
      pull_requests: options.pull_requests,
      project: envelope.project,
      branch: branch ?? envelope.branch,
      guard,
    };

    const stub = session !== null && isStub(session) && session.normalized !== undefined;
    if (session && (session.head || stub)) {
      const base =
        session.normalized ??
        (envelope.shipped
          ? { records: envelope.shipped.records, prefix_sha256: envelope.shipped.prefix_sha256 }
          : undefined);
      if (!options.rebuild && base && base.records > 0 && base.records <= raw.length) {
        const before = run.redactor.redact(raw.slice(0, base.records));
        if (prefixSha256(before.records, base.records) === base.prefix_sha256) {
          const { kept, normalized } = keptPartFrom(run.redactor, raw, base.records, bytes, before);
          if (kept.records.length === 0) {
            return this.progress(run, normalized, kept.withheld, "unchanged", guard);
          }
          const lead = stub
            ? [stubMeta(envelope)]
            : meta
              ? [before.records[0] as NormalizedRecord]
              : [];
          return this.commit(run, {
            ...common,
            ...(stub ? { branch: envelope.branch } : {}),
            write: [...lead, ...kept.records],
            continuation: { from_record: base.records, prefix_sha256: base.prefix_sha256 },
            normalized,
            withheld: kept.withheld,
            summary: this.summaryOf(kept.summary, options, session, false),
          });
        }
      }
      if (!options.replace && !options.rebuild) {
        throw new SessionConflict(
          "the upload does not extend the stored session (its records do not start with what is stored); send it with replace to rewrite the session",
        );
      }
      const proven = retractSecretMatches(options.retract_secret, session.retract_hash);
      if (!mayReplace(run.auth, session.writer, session.owner_basis, proven)) {
        throw new Forbidden(
          run.auth.owner_basis === "claimed" &&
            (session.owner_basis ?? "claimed") === "claimed" &&
            !proven
            ? "with the org key, only the machine that uploaded a session may replace it: send its retraction secret (X-Seshi-Retract), or use an admin token"
            : `only the session's original writer or an admin may ${options.rebuild ? "rebuild" : "replace"} it`,
        );
      }
      const dropped = droppedStartOf(session, stub);
      if (dropped && (dropped.records > 0 || dropped.bytes > 0)) {
        const past = this.pastDropped(run, raw, bytes, dropped, options, common);
        if (past) return past;
      }
      const all = run.redactor.redact(raw);
      return this.commit(run, {
        ...common,
        write: all.records,
        replace: true,
        normalized: stateOf(all.records, bytes),
        withheld: all.withheld,
        summary: this.summaryOf(all.summary, options, session, true),
      });
    }

    const all = run.redactor.redact(raw);
    const records = all.records;
    const copied = await this.forkCopy(run, records);
    const plan = copied ? planShipment(records, copied) : { records, fresh: records };
    if (isFiltered(plan.fresh, filterRulesFor(this.filter, envelope.source_id))) {
      return { status: "filtered", ...NOTHING };
    }
    return this.commit(run, {
      ...common,
      write: plan.records,
      ...(plan.continuation ? { continuation: plan.continuation } : {}),
      normalized: stateOf(records, bytes),
      withheld: all.withheld,
      summary: this.summaryOf(all.summary, options, session, true),
    });
  }

  private pastDropped(
    run: Run,
    raw: readonly NormalizedRecord[],
    bytes: number,
    dropped: DroppedPrefix,
    options: WholeOptions,
    common: {
      llm_calls: readonly LlmCall[] | undefined;
      pull_requests: readonly PullRequestLink[] | undefined;
      project: string | undefined;
      guard: (existing: SessionMetadata | null) => void;
    },
  ): Promise<StoreSessionResult> | undefined {
    const { session, envelope } = run;
    const end = droppedStartEnd(run.redactor, raw, dropped, options.recordsBeforeCut);
    if (end.records === 0) return undefined;
    const { from, before, kept, normalized } = keptPartFrom(
      run.redactor,
      raw,
      end.records,
      bytes,
      end.before,
    );
    const prefixHash = prefixSha256(before.records, from);
    if (kept.records.length === 0 && session?.head !== undefined) {
      return Promise.resolve({
        status: "dropped",
        ...shippedOf(session.normalized as NormalizedState),
      });
    }
    if (kept.records.length === 0) {
      return this.progress(run, normalized, kept.withheld, "unchanged", common.guard);
    }
    return this.commit(run, {
      ...common,
      branch: envelope.branch,
      write: [stubMeta(envelope), ...kept.records],
      continuation: { from_record: from, prefix_sha256: prefixHash },
      ...(session?.head !== undefined ? { replace: true } : {}),
      normalized,
      withheld: kept.withheld,
      summary: this.summaryOf(kept.summary, options, session, true),
      dropped_prefix: { bytes: end.bytes, records: from, prefix_sha256: prefixHash },
    });
  }

  private summaryOf(
    pass: RedactionSummary,
    options: WholeOptions,
    session: SessionMetadata | null,
    whole: boolean,
  ): RedactionSummary {
    if (!options.arrived) return pass;
    const counts: Record<string, number> = { ...pass.counts };
    const add = (more: Readonly<Record<string, number>>) => {
      for (const [rule, n] of Object.entries(more))
        if (n > 0) counts[rule] = (counts[rule] ?? 0) + n;
    };
    add(whole ? options.arrived.counts : countsNotIn(options.arrived, session?.redaction));
    return { rule_set: pass.rule_set, counts };
  }

  private async forkCopy(run: Run, records: NormalizedRecord[]) {
    const forkOf = run.envelope.fork_of;
    if (!forkOf) return undefined;
    const parent = await getSession(this.store, run.owner, run.envelope.format, forkOf);
    if (!parent?.head) return undefined;
    const trace = await getTrace(this.store, run.owner, parent.archive_id, parent.head);
    return copiedPrefix(records, (trace?.records as NormalizedRecord[] | undefined) ?? null);
  }

  private async commit(run: Run, plan: Plan): Promise<StoreSessionResult> {
    const { envelope, session } = run;
    const lead = metaOf(plan.write) ? 1 : 0;
    const judged = plan.write.slice(lead);
    const { payload: _payload, ...about } = envelope;
    const decision = await run.reviewer.review({
      envelope: about,
      owner: run.owner,
      archive_id: run.archive,
      session,
      meta: lead ? plan.write[0] : undefined,
      records: judged,
    });
    if (decision.action === "drop") {
      await writeDropped(this.records, {
        at: this.now().toISOString(),
        source: envelope.source_id,
        source_kind: envelope.source,
        owner: run.owner,
        session_key: envelope.session_key,
        idempotency_key: envelope.idempotency_key,
        ...(envelope.provenance ? { provenance: envelope.provenance } : {}),
        reason: decision.reason,
        policy: decision.policy,
        policy_hash: decision.policy_hash,
        decision_model: decision.decision_model,
        ...(decision.redactor_model ? { redactor_model: decision.redactor_model } : {}),
        ...(decision.failure ? { failure: decision.failure } : {}),
        ...(decision.scores ? { scores: decision.scores } : {}),
      });
      if (plan.replace) {
        if (!session?.normalized) return { status: "dropped", ...NOTHING };
        return this.progress(
          run,
          session.normalized,
          session.withheld_calls ?? {},
          "dropped",
          plan.guard,
        );
      }
      return this.progress(run, plan.normalized, plan.withheld, "dropped", plan.guard, {
        session_id: envelope.session_key,
        format: envelope.format,
        ...this.who(run),
        ...(envelope.retract_hash ? { retract_hash: envelope.retract_hash } : {}),
      });
    }
    let write = plan.write;
    if (decision.action === "redact") {
      if (decision.records.length !== judged.length) {
        throw new Error(
          `the reviewer returned ${decision.records.length} records for ${judged.length}`,
        );
      }
      write = [...plan.write.slice(0, lead), ...decision.records];
    }
    const calls = redactLlmCalls(run.redactor, callsFor(write, plan.llm_calls));
    const summary = withCounts(plan.summary, calls.counts);
    const note = "note" in decision ? decision.note : undefined;
    // As one trace first: ingest refuses one past `[limits]` before it writes anything, and
    // only then is the write measured and split.
    const one: Slice = {
      records: write,
      ...(plan.continuation ? { continuation: plan.continuation } : {}),
      normalized: plan.normalized,
    };
    let slices = [one];
    let written: { final: IngestResult; records: number; events: number; stored: boolean };
    try {
      written = await this.writeSlices(run, plan, slices, write, calls.calls, summary);
    } catch (err) {
      if (!(err instanceof IngestRejected && err.code === "too_large")) throw err;
      const split = sliceWrite(plan, write, this.resumedHash(run, plan), this.limits);
      if (!split) throw err;
      slices = split;
      written = await this.writeSlices(run, plan, slices, write, calls.calls, summary);
    }
    const { final, records, events, stored } = written;
    if (final.status === "stored" && note) {
      await this.writeNote(run, final.content_hash, decision, note);
    }
    return {
      ...final,
      ...(slices.length > 1 ? { status: stored ? "stored" : final.status, records, events } : {}),
      ...shippedOf(plan.normalized),
    };
  }

  /** `slices` written in order, each its own trace; what the last answered, and what all of
   * them wrote. */
  private async writeSlices(
    run: Run,
    plan: Plan,
    slices: readonly Slice[],
    write: readonly NormalizedRecord[],
    allCalls: LlmCall[] | undefined,
    summary: RedactionSummary | undefined,
  ): Promise<{ final: IngestResult; records: number; events: number; stored: boolean }> {
    const { envelope } = run;
    const pull_requests = storedLinks(plan.pull_requests, write, run.redactor);
    let result: IngestResult | undefined;
    let records = 0;
    let events = 0;
    let stored = false;
    for (const [i, slice] of slices.entries()) {
      const first = i === 0;
      const last = i === slices.length - 1;
      // A slice after the first goes on from the one before it, and only from it.
      const after = result?.content_hash;
      const from = slice.continuation?.prefix_sha256;
      const guard = first
        ? plan.guard
        : (existing: SessionMetadata | null) => {
            if (
              existing?.head !== after ||
              existing?.normalized?.prefix_sha256 !== from ||
              existing?.redaction?.rule_set !== summary?.rule_set
            ) {
              throw new StalePlan();
            }
          };
      const sliceCalls = callsFor(slice.records, allCalls);
      result = await ingest({
        store: this.store,
        owner: run.owner,
        records: slice.records,
        metadata: {
          session_id: envelope.session_key,
          format: envelope.format,
          project: plan.project,
          branch: plan.branch,
          ...scopeOf(envelope),
          ...this.labelsOf(run),
          parent_session_id: envelope.parent_session_id,
          ...(slice.continuation ? { continuation: slice.continuation } : {}),
          normalizer: this.formats.normalizerFor(envelope.format),
          ...(last && pull_requests.length > 0 ? { pull_requests } : {}),
        },
        ...(plan.sessionNormalizer ? { session_normalizer: plan.sessionNormalizer } : {}),
        normalized: slice.normalized,
        // The envelope is applied, and its withheld calls kept, only once all of it is in: a
        // resend after a stop part way writes the rest rather than replay a partial answer.
        ...(last ? { withheld_calls: plan.withheld } : {}),
        ...(last
          ? {
              applied: {
                idempotency_key: envelope.idempotency_key,
                ...(slices.length > 1 ? { earlier: { records, events } } : {}),
              },
            }
          : {}),
        replace: first ? plan.replace : undefined,
        guard,
        layout_checked: true,
        client: this.client,
        now: this.now,
        limits: this.limits,
        ...(sliceCalls ? { llm_calls: sliceCalls } : {}),
        // Every trace names the rules it was redacted under; the counts go in once.
        ...(summary
          ? { redaction: first ? summary : { rule_set: summary.rule_set, counts: {} } }
          : {}),
        ...(envelope.retract_hash ? { retract_hash: envelope.retract_hash } : {}),
        ...(first && plan.dropped_prefix ? { dropped_prefix: plan.dropped_prefix } : {}),
        ...this.context(run),
      });
      records += result.records;
      events += result.events;
      if (result.status === "stored") stored = true;
    }
    return { final: result as IngestResult, records, events, stored };
  }

  /** The prefix hash of the session's log where `plan` continues it, resumed from the state the
   * session keeps (`normalized.hash_state`), for a write split into several traces; undefined
   * when the plan starts the session's log, or the session keeps no state for that point. */
  private resumedHash(run: Run, plan: Plan): PrefixHash | undefined {
    const at = plan.continuation;
    const state = run.session?.normalized;
    if (!at || !state?.hash_state) return undefined;
    if (state.records !== at.from_record || state.prefix_sha256 !== at.prefix_sha256) {
      return undefined;
    }
    try {
      return PrefixHash.resume(state.hash_state);
    } catch {
      return undefined;
    }
  }

  private async progress(
    run: Run,
    normalized: NormalizedState,
    withheld: WithheldCallIds,
    status: "unchanged" | "dropped",
    guard: (existing: SessionMetadata | null) => void,
    createStubIfMissing?: StubInput,
  ): Promise<StoreSessionResult> {
    await recordProgress({
      store: this.store,
      owner: run.owner,
      archive_id: run.archive,
      normalized,
      withheld_calls: withheld,
      applied: { idempotency_key: run.envelope.idempotency_key, status },
      guard,
      now: this.now,
      ...(createStubIfMissing ? { createStubIfMissing } : {}),
      scope: { repo: run.envelope.repo, parent_session_id: run.envelope.parent_session_id },
    });
    return { status, ...shippedOf(normalized) };
  }

  /** The session's labels: the envelope's, with its source's over them, each value redacted as
   * the session's text is (an `env` label can carry anything). Past the limit, the envelope's
   * own give way. */
  private labelsOf(run: Run): { labels?: Labels } {
    const { envelope, redactor } = run;
    const source = this.sourceLabels?.(envelope.source_id) ?? {};
    const labels: Labels = { ...source };
    for (const [key, value] of Object.entries(envelope.labels ?? {})) {
      if (key in labels || Object.keys(labels).length >= MAX_LABELS) continue;
      labels[key] = value;
    }
    for (const [key, value] of Object.entries(labels)) {
      labels[key] = redactor.redactText?.(value).text ?? value;
    }
    return Object.keys(labels).length > 0 ? { labels } : {};
  }

  private who(run: Run): Pick<WriteContext, "writer" | "owner_basis" | "visibility"> {
    const { envelope, auth } = run;
    const visibility =
      envelope.visibility ??
      (typeof this.visibility === "function"
        ? this.visibility(envelope.source_id)
        : this.visibility);
    return { writer: auth.writer, owner_basis: auth.owner_basis, visibility };
  }

  private context(run: Run): WriteContext {
    const { envelope } = run;
    return {
      ...this.who(run),
      ...(envelope.claims ? { claims: envelope.claims } : {}),
      provenance: {
        source: envelope.source,
        source_id: envelope.source_id,
        format: envelope.format,
        ...(envelope.provenance ? { location: envelope.provenance } : {}),
      },
    };
  }

  private async writeNote(
    run: Run,
    contentHash: string,
    decision: Exclude<ReviewDecision, { action: "drop" }>,
    note: ReviewNote,
  ): Promise<void> {
    const kind = decision.action === "skipped" ? "skipped" : decision.action;
    let n = (await listReviews(this.store, run.owner, run.archive)).length;
    for (let attempt = 0; attempt < 5; attempt++, n++) {
      try {
        await writeReview(this.store, run.owner, run.archive, {
          n,
          at: this.now().toISOString(),
          content_hash: contentHash,
          decision: kind,
          ...note,
        });
        return;
      } catch (err) {
        if (!isPreconditionFailed(err) || attempt === 4) throw err;
      }
    }
  }
}
