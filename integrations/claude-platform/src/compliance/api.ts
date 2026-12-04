/** The part of Anthropic's Compliance API the poller reads: the remote session list and a
 * session's messages (`/v1/compliance/apps/sessions/remote`). Needs a Compliance Access Key
 * with `read:compliance_user_data`, which only Claude Enterprise organizations have. */

import type { ComplianceMessage } from "./format";

export const COMPLIANCE_API_URL = "https://api.anthropic.com";
export const COMPLIANCE_API_VERSION = "2026-10-21";

/** One session of the remote session list. */
export interface RemoteSession {
  id: string;
  organization_uuid?: string;
  user?: { id?: string; email_address?: string | null } | null;
  agent_id?: string | null;
  started_by_user?: { id?: string; email_address?: string | null } | null;
  status?: string;
  created_at?: string;
  updated_at?: string;
  product_surface?: string | null;
  claude_project_id?: string | null;
  scheduled_task_id?: string | null;
}

export class ComplianceApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ComplianceApiError";
  }
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface ComplianceApiOptions {
  apiKey: string;
  baseUrl?: string;
  fetch: Fetch;
  signal: AbortSignal;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** The wait before the first retry of a 429 or 5xx without `retry-after` (default 2 s). */
  backoffMs?: number;
  /** Tries per request (default 4). */
  attempts?: number;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export class ComplianceApi {
  private readonly base: string;

  constructor(private readonly options: ComplianceApiOptions) {
    this.base = (options.baseUrl ?? COMPLIANCE_API_URL).replace(/\/+$/, "");
  }

  private async get(path: string, query: [string, string][]): Promise<Record<string, unknown>> {
    const url = new URL(`${this.base}${path}`);
    for (const [key, value] of query) url.searchParams.append(key, value);
    const attempts = this.options.attempts ?? 4;
    let wait = this.options.backoffMs ?? 2_000;
    for (let attempt = 1; ; attempt++) {
      const response = await this.options.fetch(url.toString(), {
        headers: {
          "x-api-key": this.options.apiKey,
          "anthropic-version": COMPLIANCE_API_VERSION,
          accept: "application/json",
        },
        signal: this.options.signal,
      });
      if (response.ok) {
        const body = (await response.json()) as unknown;
        if (!isObject(body))
          throw new ComplianceApiError(response.status, `${path}: not a JSON object`);
        return body;
      }
      const text = await response.text().catch(() => "");
      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < attempts) {
        // The API's own wait, but never more than a minute: a longer one fails this poll.
        const after = Number(response.headers.get("retry-after"));
        if (Number.isFinite(after) && after > MAX_RETRY_AFTER_S) {
          throw new ComplianceApiError(
            response.status,
            `${path}: ${response.status}, retry after ${after}s`,
          );
        }
        await this.options.sleep(
          Number.isFinite(after) && after > 0 ? after * 1000 : wait,
          this.options.signal,
        );
        wait *= 2;
        continue;
      }
      throw new ComplianceApiError(
        response.status,
        `${path}: ${response.status} ${errorText(text)}`,
      );
    }
  }

  /** Every remote session created at or after `since`, newest first. */
  async listSessions(filter: {
    since: string;
    organizationIds?: readonly string[];
    userIds?: readonly string[];
  }): Promise<RemoteSession[]> {
    const sessions: RemoteSession[] = [];
    let page: string | undefined;
    do {
      const query: [string, string][] = [
        ["created_at.gte", filter.since],
        ["limit", "500"],
      ];
      for (const id of filter.organizationIds ?? []) query.push(["organization_ids[]", id]);
      for (const id of filter.userIds ?? []) query.push(["user_ids[]", id]);
      if (page) query.push(["page", page]);
      const body = await this.get("/v1/compliance/apps/sessions/remote", query);
      for (const item of Array.isArray(body.data) ? body.data : []) {
        if (isObject(item) && typeof item.id === "string")
          sessions.push(item as unknown as RemoteSession);
      }
      page = nextPage(body, page);
    } while (page);
    return sessions;
  }

  /** A session's whole transcript, oldest first, with tool inputs and results up to the API's
   * maximum (about 1 MiB each); undefined when the API has none (pending, deleted). */
  async messages(sessionId: string): Promise<ComplianceMessage[] | undefined> {
    const messages: ComplianceMessage[] = [];
    let page: string | undefined;
    do {
      const query: [string, string][] = [
        ["limit", "1000"],
        ["tool_use_input_max_bytes", "-1"],
        ["tool_result_max_bytes", "-1"],
      ];
      if (page) query.push(["page", page]);
      let body: Record<string, unknown>;
      try {
        body = await this.get(
          `/v1/compliance/apps/sessions/remote/${encodeURIComponent(sessionId)}/messages`,
          query,
        );
      } catch (err) {
        if (err instanceof ComplianceApiError && err.status === 404) return undefined;
        throw err;
      }
      for (const item of Array.isArray(body.data) ? body.data : []) {
        if (isObject(item) && typeof item.id === "string") {
          messages.push(item as unknown as ComplianceMessage);
        }
      }
      page = nextPage(body, page);
    } while (page);
    return messages;
  }
}

const MAX_RETRY_AFTER_S = 60;

/** The page after this one; a page that names itself again is the last, never a loop. */
function nextPage(body: Record<string, unknown>, current: string | undefined): string | undefined {
  const next = body.next_page;
  if (typeof next !== "string" || next === "") return undefined;
  if (next === current) throw new ComplianceApiError(200, `the API named page ${next} again`);
  return next;
}

/** The API's error message, never more than a line of it. */
function errorText(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") return parsed.error.message.slice(0, 300);
  } catch {
    // not JSON
  }
  return text.slice(0, 300);
}
