/** The Cloud Agents API calls the Cursor Cloud poller makes (F7): list agents, list a run's
 * agent's runs, read a run and its usage, and replay a run's event stream. */

import type { CursorStreamEvent } from "./format";

export const CURSOR_API_URL = "https://api.cursor.com";

export class CursorApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "CursorApiError";
  }
}

/** The run's events are past Cursor's retention (`410`): they cannot be had any more. */
export class StreamExpired extends CursorApiError {
  constructor() {
    super("the run's events are past Cursor's retention (410)", 410);
    this.name = "StreamExpired";
  }
}

/** No run stream can be opened now: the caller's budget for them is spent for longer than a poll
 * waits (`MAX_STREAM_WAIT_MS`), or Cursor still answers `429` after waiting it out. */
export class StreamsLimited extends CursorApiError {
  constructor(message: string) {
    super(message, 429);
    this.name = "StreamsLimited";
  }
}

/** Cursor's limits on opening a run's stream (`GET …/runs/{runId}/stream`), as its API overview
 * gives them (Dec 2026): 20 a minute and 600 an hour. They belong to the caller, not the key:
 * every key of one user, or of one service account, shares them. */
export const STREAM_LIMITS: readonly { opens: number; ms: number }[] = [
  { opens: 20, ms: 60_000 },
  { opens: 600, ms: 3_600_000 },
];

/** The longest one stream open waits for room, in all: the shorter window. A longer wait (the
 * hour's opens are spent, or Cursor asks for more) ends the poll's stream opens instead. */
export const MAX_STREAM_WAIT_MS = 60_000;

/** One caller's run-stream opens, kept across polls, so that no minute and no hour holds more
 * than `STREAM_LIMITS` allow, wherever Cursor's own windows start. Each open takes its slot when
 * it asks, so callers waiting at once (two sources on one key) wait for different slots. Cursor
 * also counts what the caller opens elsewhere (a script or another tool with a key of the same
 * member): a `429` that leaves blocks the pacer for as long as Cursor asks. */
export class StreamPacer {
  /** The slots taken, oldest first; one can lie ahead of now while its caller waits for it. */
  private slots: number[] = [];
  /** Cursor asked for no open before this (a `429`). */
  blockedUntil = 0;

  constructor(readonly limits: readonly { opens: number; ms: number }[] = STREAM_LIMITS) {}

  /** The limits, as a sentence says them: "20 a minute and 600 an hour". */
  describe(): string {
    const per = (ms: number) =>
      ms === 60_000 ? "a minute" : ms === 3_600_000 ? "an hour" : `in ${ms / 1000} s`;
    return this.limits.map((l) => `${l.opens} ${per(l.ms)}`).join(" and ");
  }

  /** When the next open can be, from `now`: after every slot taken, after any block, and where
   * each window ending there holds no more opens than its limit. */
  next(now: number): number {
    const longest = Math.max(...this.limits.map((l) => l.ms));
    this.slots = this.slots.filter((t) => t > now - longest);
    let at = Math.max(now, this.blockedUntil, this.slots.at(-1) ?? now);
    for (const { opens, ms } of this.limits) {
      const nth = this.slots[this.slots.length - opens];
      if (nth !== undefined) at = Math.max(at, nth + ms);
    }
    return at;
  }

  /** Takes the next slot: how long from `now` until it. */
  take(now: number): number {
    const at = this.next(now);
    this.slots.push(at);
    return at - now;
  }

  /** Gives back a slot taken and not used (a block came while its caller waited for it, or the
   * wait was stopped). */
  release(at: number): void {
    const i = this.slots.lastIndexOf(at);
    if (i >= 0) this.slots.splice(i, 1);
  }

  /** The open taken for `at` happens at `actual`, later (its wait woke late): counts it then.
   * False, and nothing changed, when a window would then hold more than its limit (a later slot
   * was taken counting on `at`). */
  shift(at: number, actual: number): boolean {
    const i = this.slots.lastIndexOf(at);
    if (i < 0) return false;
    const moved = this.slots.filter((_, j) => j !== i);
    let k = moved.length;
    while (k > 0 && (moved[k - 1] as number) > actual) k--;
    moved.splice(k, 0, actual);
    for (const { opens, ms } of this.limits) {
      for (let j = 0; j + opens < moved.length; j++) {
        if ((moved[j + opens] as number) - (moved[j] as number) < ms) return false;
      }
    }
    this.slots = moved;
    return true;
  }

  /** Cursor refused an open (`429`): none before `until`. */
  block(until: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, until);
  }
}

/** Who the key belongs to, as `GET /v1/me` says: a member's key names its user; a service
 * account's names none. */
export interface CursorKeyOwner {
  apiKeyName?: string;
  /** A number, as Cursor documents it; a string is taken too. */
  userId?: number | string;
  userEmail?: string;
  userFirstName?: string;
  userLastName?: string;
}

export interface CursorAgent {
  id: string;
  name?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  latestRunId?: string;
  repos?: { url?: string }[];
  [key: string]: unknown;
}

export interface CursorRun {
  id: string;
  agentId?: string;
  status?: string;
  createdAt?: string;
  updatedAt?: string;
  durationMs?: number;
  git?: unknown;
  [key: string]: unknown;
}

/** Runs that have ended: their streams end too. */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "FINISHED",
  "ERROR",
  "CANCELLED",
  "EXPIRED",
]);

export interface CursorApiOptions {
  apiKey: string;
  baseUrl?: string;
  fetch(input: string, init: RequestInit): Promise<Response>;
  signal: AbortSignal;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** How many times a 429 or 5xx is tried again (default 2). */
  retries?: number;
  /** The wait before a retry when Cursor names none (default 2 s, doubling). */
  backoffMs?: number;
  /** How long a stream may send nothing before it counts as stalled (default 60 s). */
  readTimeoutMs?: number;
  /** Paces run-stream opens to Cursor's limits (`STREAM_LIMITS`); one per caller, shared by
   * every poll. Without one, opens are not paced. */
  pacer?: StreamPacer;
  /** The clock the pacer reads, in milliseconds (default `Date.now`). */
  now?: () => number;
}

const PAGE = 100;
/** Pages read for one listing: 20,000 items. Past it the listing fails rather than leave the
 * rest out unsaid. */
const MAX_PAGES = 200;
const MAX_WAIT_MS = 60_000;

/** How long a `429` to a stream open asks to wait, uncapped: `Retry-After` (seconds until
 * Cursor's window resets, or a date), else until `X-RateLimit-Reset` (Unix seconds), else
 * `fallback`. */
function limitedFor(response: Response, now: number, fallback: number): number {
  const header = response.headers.get("retry-after")?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  const reset = Number(response.headers.get("x-ratelimit-reset") ?? Number.NaN);
  if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - now);
  return fallback;
}

function retryAfter(response: Response, fallback: number): number {
  const header = response.headers.get("retry-after");
  const seconds = header !== null ? Number(header) : Number.NaN;
  return Math.min(
    Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : fallback,
    MAX_WAIT_MS,
  );
}

export class CursorApi {
  private readonly base: string;

  constructor(private readonly options: CursorApiOptions) {
    this.base = (options.baseUrl ?? CURSOR_API_URL).replace(/\/+$/, "");
  }

  /** Takes `pacer`'s next slot and waits for it; throws `StreamsLimited`, holding no slot, once
   * the wait comes to more than a poll waits (`MAX_STREAM_WAIT_MS`, in all). A block set while
   * it waited (another caller's `429`) is honoured: the slot goes back and a later one is
   * taken. */
  private async pace(pacer: StreamPacer): Promise<void> {
    const clock = this.options.now ?? Date.now;
    let waited = 0;
    for (;;) {
      const now = clock();
      const at = pacer.next(now);
      if (waited + (at - now) > MAX_STREAM_WAIT_MS) {
        const s = Math.ceil((at - now) / 1000);
        throw new StreamsLimited(
          at === pacer.blockedUntil
            ? `Cursor asked for no run stream before ${new Date(at).toISOString()} (in ${s} s)`
            : `Cursor allows ${pacer.describe()} run streams per caller; the next opens in ${s} s`,
        );
      }
      const wait = pacer.take(now);
      if (wait <= 0) return;
      try {
        await this.options.sleep(wait, this.options.signal);
      } catch (err) {
        pacer.release(at); // the poll was stopped: this open will not happen
        throw err;
      }
      waited += wait;
      const woke = clock();
      // A block that ends by this slot was counted when it was taken. A wake past the slot counts
      // the open when it happens, unless a later slot was taken counting on this one.
      if (pacer.blockedUntil <= at && (woke <= at || pacer.shift(at, woke))) return;
      pacer.release(at);
    }
  }

  /** `pacer`, for a run's stream: each try is paced, and a `429` blocks the pacer for as long as
   * Cursor asks (`Retry-After`, however long), else for its shorter window, a minute. */
  private async request(path: string, accept: string, pacer?: StreamPacer): Promise<Response> {
    const retries = this.options.retries ?? 2;
    let wait = this.options.backoffMs ?? 2000;
    for (let attempt = 0; ; attempt++) {
      if (pacer) await this.pace(pacer);
      let response: Response;
      try {
        response = await this.options.fetch(`${this.base}${path}`, {
          headers: { Authorization: `Bearer ${this.options.apiKey}`, Accept: accept },
          signal: this.options.signal,
        });
      } catch (err) {
        if (this.options.signal.aborted) throw err;
        throw new CursorApiError(`Cursor could not be reached (${(err as Error).name})`);
      }
      if (pacer && response.status === 429) {
        await response.body?.cancel();
        const now = (this.options.now ?? Date.now)();
        pacer.block(now + limitedFor(response, now, MAX_WAIT_MS));
        if (attempt < retries) continue;
        throw new StreamsLimited(
          `Cursor answered 429 to ${attempt + 1} run stream opens in a row (it allows ${pacer.describe()} per caller, the caller's other keys included)`,
        );
      }
      if ((response.status === 429 || response.status >= 500) && attempt < retries) {
        await response.body?.cancel();
        await this.options.sleep(retryAfter(response, wait), this.options.signal);
        wait *= 2;
        continue;
      }
      return response;
    }
  }

  private async json<T>(path: string): Promise<T> {
    const response = await this.request(path, "application/json");
    if (!response.ok) throw await failure(response);
    try {
      return (await response.json()) as T;
    } catch {
      throw new CursorApiError(`Cursor's answer to ${path} is not JSON`, response.status);
    }
  }

  /** Who the key belongs to. */
  async me(): Promise<CursorKeyOwner> {
    return this.json<CursorKeyOwner>("/v1/me");
  }

  /** Every agent the key can see, archived ones too, newest first. */
  async listAgents(): Promise<CursorAgent[]> {
    return this.pages<CursorAgent>("/v1/agents");
  }

  /** The agent's runs, oldest first. */
  async listRuns(agentId: string): Promise<CursorRun[]> {
    const runs = await this.pages<CursorRun>(`/v1/agents/${encodeURIComponent(agentId)}/runs`);
    return runs.sort((a, b) =>
      (a.createdAt ?? "") === (b.createdAt ?? "")
        ? a.id.localeCompare(b.id)
        : (a.createdAt ?? "").localeCompare(b.createdAt ?? ""),
    );
  }

  async getRun(agentId: string, runId: string): Promise<CursorRun> {
    return this.json<CursorRun>(
      `/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}`,
    );
  }

  /** The run's entry of the agent's usage, or undefined when Cursor has none for it. */
  async runUsage(agentId: string, runId: string): Promise<Record<string, unknown> | undefined> {
    const answer = await this.json<{ runs?: { id?: string }[] }>(
      `/v1/agents/${encodeURIComponent(agentId)}/usage?runId=${encodeURIComponent(runId)}`,
    );
    const entry = (answer.runs ?? []).find((r) => r?.id === runId);
    return entry as Record<string, unknown> | undefined;
  }

  /** Every event of the run, replayed from its start, without heartbeats. Ends at `done`, or
   * where Cursor closed the stream. */
  async stream(agentId: string, runId: string): Promise<CursorStreamEvent[]> {
    const response = await this.request(
      `/v1/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(runId)}/stream`,
      "text/event-stream",
      this.options.pacer,
    );
    if (response.status === 410) {
      await response.body?.cancel();
      throw new StreamExpired();
    }
    if (!response.ok) throw await failure(response);
    return this.readEvents(response, runId);
  }

  /** The stream's events as they arrive, up to `done`. Cursor closes the stream after `done`,
   * but the read does not wait for that, and a stream that sends nothing (not even a
   * heartbeat) for `readTimeoutMs` counts as stalled. */
  private async readEvents(response: Response, runId: string): Promise<CursorStreamEvent[]> {
    const events: CursorStreamEvent[] = [];
    if (!response.body) return events;
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    const timeout = this.options.readTimeoutMs ?? 60_000;
    let buffer = "";
    const take = (text: string): boolean => {
      for (const event of parseSse(text)) {
        if (event.event === "heartbeat") continue;
        events.push(event);
        if (event.event === "done") return true;
      }
      return false;
    };
    try {
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stalled = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new CursorApiError(
                  `Cursor's stream for ${runId} sent nothing for ${timeout / 1000} s`,
                ),
              ),
            timeout,
          );
        });
        let chunk: Awaited<ReturnType<typeof reader.read>>;
        try {
          chunk = await Promise.race([reader.read(), stalled]);
        } finally {
          clearTimeout(timer);
        }
        if (chunk.done) break;
        buffer = (buffer + chunk.value).replace(/\r\n/g, "\n");
        const cut = buffer.lastIndexOf("\n\n");
        if (cut === -1) continue;
        if (take(buffer.slice(0, cut + 2))) return events;
        buffer = buffer.slice(cut + 2);
      }
      take(buffer);
      return events;
    } catch (err) {
      if (this.options.signal.aborted || err instanceof CursorApiError) throw err;
      throw new CursorApiError(`Cursor's stream broke off (${(err as Error).name})`);
    } finally {
      reader.cancel().catch(() => {});
    }
  }

  private async pages<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ limit: String(PAGE) });
      if (cursor) query.set("cursor", cursor);
      const answer = await this.json<{ items?: T[]; nextCursor?: string }>(`${path}?${query}`);
      items.push(...(answer.items ?? []));
      cursor = answer.nextCursor;
      if (!cursor) return items;
    }
    throw new CursorApiError(
      `${path} lists more than ${MAX_PAGES * PAGE} items; seshi reads at most that many`,
    );
  }
}

async function failure(response: Response): Promise<CursorApiError> {
  let detail = "";
  try {
    const body = (await response.json()) as { error?: { message?: unknown } | unknown };
    const message =
      typeof body === "object" && body !== null && "error" in body
        ? (body.error as { message?: unknown })?.message
        : undefined;
    if (typeof message === "string") detail = `: ${message.slice(0, 200)}`;
  } catch {
    // no JSON body
  }
  if (response.status === 401 || response.status === 403) {
    return new CursorApiError(
      `Cursor refused the API key (${response.status})${detail}`,
      response.status,
    );
  }
  return new CursorApiError(`Cursor answered ${response.status}${detail}`, response.status);
}

/** Server-sent events as Cursor sends them: an `id:`, an `event:` and a JSON `data:` per event,
 * events separated by a blank line. An event whose data is not a JSON object keeps `{}`. */
export function parseSse(body: string): CursorStreamEvent[] {
  const events: CursorStreamEvent[] = [];
  let event = "message";
  let id: string | undefined;
  let data: string[] = [];
  const flush = () => {
    if (data.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.join("\n"));
      } catch {
        parsed = undefined;
      }
      const value =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      events.push({ ...(id !== undefined ? { id } : {}), event, data: value });
    }
    event = "message";
    id = undefined;
    data = [];
  };
  for (const raw of body.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const name = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (name === "event") event = value;
    else if (name === "id") id = value;
    else if (name === "data") data.push(value);
  }
  flush();
  return events;
}
