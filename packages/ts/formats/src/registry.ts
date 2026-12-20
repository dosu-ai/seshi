import { NORMALIZER_VERSION } from "@letta-ai/trajectory";
import type {
  Chunk,
  FormatAdapter,
  FormatSplit,
  LlmCall,
  NormalizedRecord,
  NormalizeHints,
  Normalizer,
  PullRequestLink,
} from "@seshi/model";
import { pullRequestsInRecords, VERSION } from "@seshi/model";
import { asTranscript } from "./calls";
import { detectFormat } from "./detect";

/** What wrote a trace: this release and the `@letta-ai/trajectory` release installed. Not what
 * makes a session stale, which is each format's own version (`TRAJECTORY_VERSION`). */
export const NORMALIZER = {
  name: "@dosu/seshi",
  version: `${VERSION}+trajectory.${NORMALIZER_VERSION}`,
} as const;

const FIRST_VERSION = "1";

export function compareNormalizerVersions(a: string, b: string): number {
  const numbers = (v: string) => (v.match(/\d+/g) ?? []).map((n) => Number.parseInt(n, 10));
  const x = numbers(a);
  const y = numbers(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

const EMPTY_CONVERSATION_CODES = new Set(["missing_user_records", "missing_assistant_records"]);

export type NormalizeOutcome =
  | {
      records: NormalizedRecord[];
      llm_calls?: LlmCall[];
      pull_requests?: PullRequestLink[];
      empty?: false;
    }
  | { records: []; empty: true };

export class NormalizeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "NormalizeError";
    this.code = code;
  }
}

export interface NormalizeInput {
  source: string;
  transcript: string;
  chunk?: Chunk;
  hints?: NormalizeHints;
}

export interface NormalizeOptions {
  postprocess?: (records: NormalizedRecord[]) => NormalizedRecord[];
}

export class FormatRegistry {
  private readonly adapters: ReadonlyMap<string, FormatAdapter>;

  constructor(adapters: readonly FormatAdapter[]) {
    const byName = new Map<string, FormatAdapter>();
    for (const adapter of adapters) {
      if (byName.has(adapter.source)) {
        throw new Error(`two format adapters are named '${adapter.source}'`);
      }
      byName.set(adapter.source, adapter);
    }
    this.adapters = byName;
  }

  get sources(): string[] {
    return [...this.adapters.keys()];
  }

  has(source: string): boolean {
    return this.adapters.has(source);
  }

  versionOf(source: string): string | undefined {
    const adapter = this.adapters.get(source);
    return adapter ? (adapter.version ?? FIRST_VERSION) : undefined;
  }

  normalizerFor(source: string): Normalizer {
    const format_version = this.versionOf(source);
    return format_version ? { ...NORMALIZER, format_version } : { ...NORMALIZER };
  }

  isStale(source: string, builtWith: string | undefined): boolean {
    const current = this.versionOf(source);
    if (current === undefined) return false;
    return builtWith === undefined || compareNormalizerVersions(builtWith, current) < 0;
  }

  get(source: string): FormatAdapter | undefined {
    return this.adapters.get(source);
  }

  isChunkable(source: string): boolean {
    return this.adapters.get(source)?.chunkable !== false;
  }

  /** The session `transcript`, a log in `source`, says started it. */
  parentOf(source: string, transcript: string): string | undefined {
    return this.adapters.get(source)?.parent?.(transcript);
  }

  detect(sample: string): string | null {
    return detectFormat([...this.adapters.values()], sample);
  }

  /** A whole document split into its own session and those it embeds (`FormatAdapter.split`);
   * `undefined` for one that embeds none, or a format that cannot. Throws `NormalizeError` for a
   * document the format refuses. */
  split(source: string, transcript: string, sessionKey: string): FormatSplit | undefined {
    const adapter = this.adapters.get(source);
    if (!adapter?.split) return undefined;
    try {
      return adapter.split(transcript, sessionKey);
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const message = err instanceof Error ? err.message : String(err);
      throw new NormalizeError(typeof code === "string" ? code : "normalize_failed", message);
    }
  }

  normalize(input: NormalizeInput, options: NormalizeOptions = {}): NormalizeOutcome {
    const { source, transcript, chunk, hints } = input;
    if (transcript.trim() === "") return { records: [], empty: true };
    try {
      const adapter = this.adapters.get(source);
      if (!adapter) throw new NormalizeError("unsupported_source", `no format named '${source}'`);
      const {
        records: raw,
        llm_calls,
        pull_requests: recorded,
      } = asTranscript(adapter.normalize(transcript, chunk, hints));
      // The URLs tool results print, read before any redaction (a repository whose tool calls
      // are redacted still records them); what a trace keeps is filtered after.
      const pull_requests = [...(recorded ?? []), ...pullRequestsInRecords(raw)];
      const records = options.postprocess ? options.postprocess(raw) : raw;
      if (chunk && records.length === 0) return { records: [], empty: true };
      return {
        records,
        ...(llm_calls && llm_calls.length > 0 ? { llm_calls } : {}),
        ...(pull_requests.length > 0 ? { pull_requests } : {}),
      };
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code === "string" && EMPTY_CONVERSATION_CODES.has(code)) {
        return { records: [], empty: true };
      }
      const message = err instanceof Error ? err.message : String(err);
      throw new NormalizeError(typeof code === "string" ? code : "normalize_failed", message);
    }
  }
}
