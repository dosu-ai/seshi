import type { SessionEvents } from "@seshi/model";
import type {
  BrowseFilter,
  BrowseResult,
  InsightsView,
  RecordsView,
  RowFilter,
  SessionDetail,
  SessionList,
} from "../types";
import type { ConversationTarget } from "./conversation";

let token = "";

export function setToken(value: string): void {
  token = value;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function get<T>(path: string): Promise<T> {
  const response = await fetch(path, {
    headers: { "X-Seshi-Token": token },
    cache: "no-store",
    credentials: "omit",
  });
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {}
    throw new ApiError(response.status, message);
  }
  return (await response.json()) as T;
}

const sessionPath = (agent: string, id: string) =>
  `/api/sessions/${encodeURIComponent(agent)}/${encodeURIComponent(id)}`;

export type ReadRecords = (
  offset: number,
  limit: number,
  filter: RowFilter,
) => Promise<RecordsView>;

export interface OpenedSession {
  detail: SessionDetail;
  records: ReadRecords;
}

export const api = {
  browse: (filter: BrowseFilter = {}) => {
    const query = new URLSearchParams();
    if (filter.q) query.set("q", filter.q);
    if (filter.agent) query.set("agent", filter.agent);
    if (filter.repo) query.set("repo", filter.repo);
    if (filter.since) query.set("since", filter.since);
    if (filter.after) query.set("after", filter.after);
    if (filter.limit !== undefined) query.set("limit", String(filter.limit));
    const qs = query.toString();
    return get<BrowseResult>(`/api/browse${qs ? `?${qs}` : ""}`);
  },
  archiveEvents: (target: ConversationTarget, from: number, to: number, roles?: string[]) => {
    const query = new URLSearchParams({ from: String(from), to: String(to) });
    if (roles && roles.length > 0) query.set("roles", roles.join(","));
    if (target.kind === "archive") {
      return get<SessionEvents & { has_capture: boolean }>(
        `/api/archive/o/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.archiveId)}/events?${query}`,
      );
    }
    if (target.owner) query.set("owner", target.owner);
    return get<SessionEvents & { has_capture: boolean }>(
      `/api/archive/s/${encodeURIComponent(target.agent)}/${encodeURIComponent(target.sessionId)}/events?${query}`,
    );
  },
  insights: (days: number, agent: string, repo: string) => {
    const query = new URLSearchParams({ days: String(days) });
    if (agent) query.set("agent", agent);
    if (repo) query.set("repo", repo);
    return get<InsightsView>(`/api/insights?${query}`);
  },
  list: (refresh = false) => get<SessionList>(`/api/sessions${refresh ? "?refresh=1" : ""}`),
  open: async (agent: string, id: string, fresh = false): Promise<OpenedSession> => {
    const path = sessionPath(agent, id);
    const detail = await get<SessionDetail>(`${path}${fresh ? "?fresh=1" : ""}`);
    const records: ReadRecords = (offset, limit, filter) =>
      get<RecordsView>(`${path}/records?offset=${offset}&limit=${limit}&filter=${filter}`);
    return { detail, records };
  },
};
