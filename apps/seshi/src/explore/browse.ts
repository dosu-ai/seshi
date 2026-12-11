import type {
  EventRole,
  SearchRequest,
  SearchResults,
  SessionEvents,
  SessionEventsRequest,
  SessionList,
  SessionListRequest,
} from "@seshi/model";
import type { SessionRef } from "../backend";
import { failureOf } from "../doctor/deps";
import { timeOrAge } from "../session-text";
import type { BrowseFilter, BrowseResult, BrowseRow } from "./types";

export interface BrowseSource {
  readonly mode: "server" | "serverless";
  readonly where: string;
  searchSessions(request: SessionListRequest): Promise<SessionList>;
  search(request: SearchRequest): Promise<SearchResults>;
  sessionEvents(ref: SessionRef, request: SessionEventsRequest): Promise<SessionEvents>;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export class BrowseApi {
  constructor(
    private readonly source: BrowseSource | undefined,
    private readonly options: {
      sourceError?: string;
      hasCapture?: (agent: string, sessionId: string) => boolean;
    } = {},
  ) {}

  async list(filter: BrowseFilter = {}): Promise<BrowseResult> {
    const server = this.source
      ? { mode: this.source.mode, where: this.source.where }
      : {
          mode: "none" as const,
          error: this.options.sourceError ?? "no server or bucket configured",
        };
    if (!this.source) {
      return {
        mode: filter.q ? "search" : "recent",
        server,
        sessions: [],
        error: server.error,
      };
    }

    const limit = Math.min(MAX_LIMIT, Math.max(1, filter.limit ?? DEFAULT_LIMIT));
    const q = filter.q?.trim() ?? "";
    const now = new Date();

    try {
      if (q) {
        const since =
          filter.since && filter.since !== "all"
            ? (timeOrAge(filter.since, now) ?? filter.since)
            : undefined;
        const res = await this.source.search({
          q,
          limit,
          ...(filter.agent ? { agent: filter.agent } : {}),
          ...(filter.repo ? { repo: filter.repo } : {}),
          ...(since ? { since } : {}),
          ...(filter.after ? { cursor: filter.after } : {}),
        });
        const sessions: BrowseRow[] = res.results.map((r) => ({
          owner: r.owner,
          archive_id: r.archive_id,
          agent: r.format,
          session_id: r.session_id,
          ...(r.repo ? { repo: r.repo } : {}),
          ...(r.project ? { project: r.project } : {}),
          ...(r.branch ? { branch: r.branch } : {}),
          ...(r.started_at ? { started_at: r.started_at } : {}),
          ...(r.ended_at ? { ended_at: r.ended_at } : {}),
          ...(r.models?.length ? { models: r.models } : {}),
          ...(r.labels && Object.keys(r.labels).length > 0 ? { labels: r.labels } : {}),
          ...(r.visibility ? { visibility: r.visibility } : {}),
          match_count: r.hits,
          snippets: r.matches.slice(0, 3).map((m) => ({
            seq: m.seq,
            role: m.role,
            ...(m.tool_name ? { tool_name: m.tool_name } : {}),
            text: m.snippet,
          })),
          has_capture: this.options.hasCapture?.(r.format, r.session_id) ?? false,
        }));
        return {
          mode: "search",
          q,
          server,
          sessions,
          ...(res.cursor ? { cursor: res.cursor } : {}),
          ...(res.index.caught_up_at ? { index_updated_at: res.index.caught_up_at } : {}),
        };
      }

      const rawSince = filter.since === "all" ? "1970-01-01T00:00:00Z" : (filter.since ?? "30d");
      const since = timeOrAge(rawSince, now) ?? rawSince;
      const res = await this.source.searchSessions({
        since,
        limit,
        ...(filter.agent ? { agent: filter.agent } : {}),
        ...(filter.repo ? { repo: filter.repo } : {}),
        ...(filter.after ? { after: filter.after } : {}),
      });
      const sessions: BrowseRow[] = res.sessions.map((s) => ({
        owner: s.owner,
        archive_id: s.archive_id,
        agent: s.format,
        session_id: s.session_id,
        ...(s.repo ? { repo: s.repo } : {}),
        ...(s.project ? { project: s.project } : {}),
        ...(s.branch ? { branch: s.branch } : {}),
        ...(s.started_at ? { started_at: s.started_at } : {}),
        ...(s.ended_at ? { ended_at: s.ended_at } : {}),
        ...(s.updated_at ? { updated_at: s.updated_at } : {}),
        ...(s.models?.length ? { models: s.models } : {}),
        ...(s.labels && Object.keys(s.labels).length > 0 ? { labels: s.labels } : {}),
        ...(s.visibility ? { visibility: s.visibility } : {}),
        has_capture: this.options.hasCapture?.(s.format, s.session_id) ?? false,
      }));
      return {
        mode: "recent",
        server,
        sessions,
        ...(res.cursor ? { cursor: res.cursor } : {}),
        ...(res.index?.caught_up_at ? { index_updated_at: res.index.caught_up_at } : {}),
      };
    } catch (err) {
      return {
        mode: q ? "search" : "recent",
        ...(q ? { q } : {}),
        server,
        sessions: [],
        error: failureOf(err).message,
      };
    }
  }

  async events(
    ref: SessionRef,
    options: { from?: number; to?: number; roles?: EventRole[]; full?: boolean } = {},
  ): Promise<(SessionEvents & { has_capture: boolean }) | undefined> {
    if (!this.source) return undefined;
    const from = Math.max(0, options.from ?? 0);
    const to = Math.max(from + 1, options.to ?? from + 100);
    try {
      const res = await this.source.sessionEvents(ref, {
        from,
        to,
        mode: (options.full ?? true) ? "full" : "condensed",
        ...(options.roles && options.roles.length > 0 ? { roles: options.roles } : {}),
      });
      return {
        ...res,
        has_capture: this.options.hasCapture?.(res.session.format, res.session.session_id) ?? false,
      };
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404) return undefined;
      throw err;
    }
  }
}
