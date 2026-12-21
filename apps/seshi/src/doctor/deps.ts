import type { CaptureState, Decision, SessionState, SpoolItem } from "@seshi/capture";
import type { ReviewDecision } from "@seshi/client";
import type {
  ChangeEntry,
  NormalizedRecord,
  SearchResults,
  SessionMetadata,
  StoredTrace,
} from "@seshi/model";
import { classify } from "../cli/failures";
import type { Failure } from "./types";

/** One session's entries in its owner's change feed: read from `since` until an entry stamped
 * after `until` or the feed's end, keeping those of `archive`, and at most `max` entries read. */
export interface ChangesRead {
  since: string;
  until: string;
  archive: string;
  max: number;
}

export interface ChangesFound {
  entries: { key: string; entry: ChangeEntry }[];
  /** False when `max` entries were read before the feed passed `until` or ended: the session
   * may have entries past them. */
  complete: boolean;
}

export interface ServerView {
  mode: "server" | "serverless";
  where: string;
  getSession(format: string, sessionId: string): Promise<SessionMetadata | null>;
  pointer?(format: string, sessionId: string): Promise<SessionMetadata | null>;
  getTrace(format: string, sessionId: string, hash: string): Promise<StoredTrace | null>;
  reviews(format: string, sessionId: string): Promise<ReviewDecision[] | null>;
  changes?(read: ChangesRead): Promise<ChangesFound>;
  search(q: string, format: string): Promise<SearchResults>;
}

export interface AgentInfo {
  name: string;
  format: string;
  encoding: "jsonl" | "json";
  chunkable: boolean;
  identify(path: string): string | undefined;
  locate?(sessionId: string): string | undefined;
  /** The file uploaded in place of the session's transcript, when the agent composes one. */
  uploaded?(sessionId: string): string | undefined;
  /** The agent's pass for `capture.redact_tool_calls`, which the uploader runs before
   * pre-redaction on a session the org lists. */
  redactToolCalls?(text: string): string;
}

export interface FileReader {
  stat(path: string): { size: number; mtimeMs: number } | null;
  read(path: string, end: number): string;
}

export interface Normalizer {
  records(format: string, text: string): NormalizedRecord[];
  version(format: string): string | undefined;
  stale(format: string, builtWith: string | undefined): boolean;
}

export interface Residue {
  index: number;
  rules: string[];
}

export interface Redaction {
  rule_set: string;
  origin: string;
  transcript(text: string, encoding: "jsonl" | "json"): string;
  records(records: readonly NormalizedRecord[]): NormalizedRecord[];
  residue(records: readonly NormalizedRecord[]): Residue[];
  /** A short value (a label's) as these rules store it: the server redacts label values. */
  text(value: string): string;
}

export interface DoctorDeps {
  now(): Date;
  state(): CaptureState;
  judge(state: CaptureState, agent: string, id: string, entry: SessionState | undefined): Decision;
  /** What is wrong with the labels the CLI config and the session's repo config give. */
  labelProblems?(entry: SessionState | undefined): string[];
  agent(name: string): AgentInfo | undefined;
  files: FileReader;
  spool(): SpoolItem[];
  log(): string[];
  uploaderRunning(): boolean;
  server?: ServerView;
  serverError?: Failure & { exit?: number };
  normalizer: Normalizer;
  redaction: Redaction;
}

export function failureOf(err: unknown): Failure & { exit?: number } {
  try {
    const known = classify(err);
    if (known) return { code: known.code, message: known.message, exit: known.exit };
  } catch {}
  const message = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error && err.name !== "Error" ? err.name : "error";
  return { code: name, message };
}

export async function attempt<T>(
  run: () => Promise<T> | T,
): Promise<{ value: T; error?: undefined } | { value?: undefined; error: Failure }> {
  try {
    return { value: await run() };
  } catch (err) {
    const { exit: _exit, ...failure } = failureOf(err);
    return { error: failure };
  }
}
