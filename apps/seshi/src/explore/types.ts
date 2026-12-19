import type { InsightPanel } from "@seshi/search";
import type { CheckResult, CheckStatus, SessionEvidence } from "../doctor/types";

export type ListStatus = CheckStatus | "pending";

export interface SessionSummary {
  agent: string;
  session_id: string;
  folder?: string;
  first_seen: string;
  last_seen?: string;
  decision: { capture: boolean; glyph: string; level?: string; reason: string };
  last_status?: string;
  worst: ListStatus;
  worst_check?: { id: string; title: string; summary: string };
  checked_at?: string;
}

export interface SessionList {
  since: string;
  server: { mode: "server" | "serverless" | "none"; where?: string; error?: string };
  sessions: SessionSummary[];
  pending: number;
  state_error?: string;
}

export interface SessionDetail {
  evidence: SessionEvidence;
  checks: CheckResult[];
  worst: CheckStatus;
  glyph: string;
  timeline: TimelineEvent[];
}

export type TimelineKind =
  | "seen"
  | "spool"
  | "log"
  | "upload"
  | "error"
  | "change"
  | "review"
  | "toggle"
  | "pause"
  | "retraction"
  | "rebuild";

export interface TimelineEvent {
  at: string;
  kind: TimelineKind;
  text: string;
}

export type RowState =
  | "same"
  | "differs"
  | "dropped"
  | "missing"
  | "unsent"
  | "frozen"
  | "stored-only"
  | "local";

export interface RecordRow {
  index: number;
  state: RowState;
  local?: unknown;
  stored?: unknown;
  trace?: number;
  markers?: Record<string, number>;
  withheld?: string;
}

export interface Pipeline {
  transcript: {
    bytes?: number;
    sent_bytes?: number;
    server_offset?: number;
    frozen_offset?: number;
    error?: string;
  };
  records: { count?: number; error?: string };
  redacted: {
    records: number;
    markers: Record<string, number>;
    withheld: number;
    rule_set: string;
    origin: string;
  };
  sent: {
    records?: number;
    filtered?: boolean;
    last_status?: string;
  };
  stored: {
    records?: number;
    traces: number;
    dropped_prefix?: number;
    stub: boolean;
    withheld_calls?: number;
    status?: string;
  };
}

export interface RecordsView {
  pipeline: Pipeline;
  marks: { dropped_until?: number; frozen_at?: number; sent_until?: number; stub: boolean };
  total: number;
  matching: number;
  offset: number;
  rows: RecordRow[];
  states: Partial<Record<RowState, number>>;
}

export type RowFilter = "all" | "mismatch" | "redacted" | "local" | "stored";

/** One panel of the Insights page: the statement it ran, and its answer or why there is none. */
export interface InsightPanelView {
  sql: string;
  /** The same statement as a `seshi sql` command, quoted for a POSIX shell. */
  command: string;
  columns?: string[];
  rows?: unknown[][];
  /** The answer stopped at a limit: the panel shows what came back and says so. */
  truncated?: boolean;
  error?: string;
}

/** The windows the Insights page offers, in days. */
export const INSIGHT_DAYS = [7, 30, 90] as const;

export interface InsightsView {
  days: number;
  /** Where the answers come from, in words. */
  where: string;
  /** Why no panel could run: no backend, or the index refused its schema. */
  error?: string;
  /** Who the answers were given as (`sql`'s scope), and when the index last caught up. */
  as?: string;
  role?: string;
  index_updated_at?: string;
  panels: Partial<Record<InsightPanel, InsightPanelView>>;
}

export interface BrowseFilter {
  q?: string;
  agent?: string;
  repo?: string;
  since?: string;
  limit?: number;
  after?: string;
}

export interface BrowseSnippet {
  seq: number;
  role: string;
  tool_name?: string;
  text: string;
}

export interface BrowseRow {
  owner: string;
  archive_id: string;
  agent: string;
  session_id: string;
  repo?: string;
  project?: string;
  branch?: string;
  started_at?: string;
  ended_at?: string;
  updated_at?: string;
  models?: string[];
  labels?: Record<string, string>;
  visibility?: string;
  match_count?: number;
  snippets?: BrowseSnippet[];
  has_capture: boolean;
}

export interface BrowseResult {
  mode: "recent" | "search";
  q?: string;
  server: { mode: "server" | "serverless" | "none"; where?: string; error?: string };
  sessions: BrowseRow[];
  cursor?: string;
  index_updated_at?: string;
  error?: string;
}
