/** Devin Cloud over Devin's ACP endpoint (ACP v2 on a WebSocket), and the REST calls the source
 * needs. Devin calls the endpoint unstable, and `_cognition.ai/resource/load` (what its web app
 * reads full outputs with) is not in its published API. */

import { isObject, type Json, meta, str } from "./json";

/** The base URL without its trailing slashes. */
const trimBase = (base: string) => base.replace(/\/+$/, "");

/** The part of a WebSocket the client uses, so tests can stand one in. */
export interface AcpSocket {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "close" | "error",
    listener: (event: unknown) => void,
  ): void;
}

export type SocketFactory = (url: string, token: string) => AcpSocket;

/** Bun's WebSocket, which takes the token as a header on the upgrade. */
export const bunSocket: SocketFactory = (url, token) =>
  new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` },
  } as unknown as string[]) as unknown as AcpSocket;

export class DevinAcpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
    this.name = "DevinAcpError";
  }
}

/** Devin went quiet: a request's answer, or a replay's stream, stopped coming. */
export class DevinTimeoutError extends DevinAcpError {
  constructor(message: string) {
    super(message);
    this.name = "DevinTimeoutError";
  }
}

/** A refused token, which fails the poll. */
export class DevinAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevinAuthError";
  }
}

export interface DevinSelf {
  user_id: string;
  user_name?: string;
}

/** The base URL's ACP WebSocket: `https://api.devin.ai` gives `wss://api.devin.ai/acp/live`. */
/** `path` under `base`'s own path, keeping any query it has. */
export function restUrl(base: string, path: string): string {
  const url = new URL(base);
  url.pathname = `${trimBase(url.pathname)}${path}`;
  return url.toString();
}

export function acpUrl(base: string): string {
  const url = new URL(restUrl(base, "/acp/live"));
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.toString();
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Runs an HTTP exchange, given up once it goes `timeoutMs` without calling `alive`: `signal`
 * then aborts it. */
export function quietFor<T>(
  timeoutMs: number,
  what: string,
  work: (signal: AbortSignal, alive: () => void) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stall: (err: Error) => void = () => {};
  const stalled = new Promise<never>((_, reject) => {
    stall = reject;
  });
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const err = new DevinAcpError(`${what} sent nothing for ${timeoutMs} ms`);
      controller.abort(err);
      stall(err);
    }, timeoutMs);
  };
  alive();
  return Promise.race([work(controller.signal, alive), stalled]).finally(() => clearTimeout(timer));
}

/** The token's member: anything but a member's personal access token is refused. */
export async function devinSelf(
  base: string,
  token: string,
  fetcher: Fetcher,
  timeoutMs = 60_000,
): Promise<DevinSelf> {
  const body = await quietFor(timeoutMs, "Devin's /v3/self", async (signal) => {
    const res = await fetcher(restUrl(base, "/v3/self"), {
      headers: { Authorization: `Bearer ${token}` },
      signal,
    });
    if (res.status === 401 || res.status === 403) {
      throw new DevinAuthError(`Devin refused the token (${res.status})`);
    }
    if (!res.ok) throw new DevinAcpError(`Devin's /v3/self answered ${res.status}`);
    return (await res.json()) as unknown;
  });
  if (!isObject(body) || body.principal_type !== "pat_user" || typeof body.user_id !== "string") {
    throw new DevinAuthError(
      "the token is not a member's personal access token (/v3/self names no pat_user)",
    );
  }
  return {
    user_id: body.user_id,
    ...(typeof body.user_name === "string" && body.user_name !== ""
      ? { user_name: body.user_name }
      : {}),
  };
}

/** Who started a session, asked before reading one not listed as the member's. */
export async function devinSessionOwner(
  base: string,
  token: string,
  orgId: string,
  sessionId: string,
  fetcher: Fetcher,
  timeoutMs = 60_000,
): Promise<string | undefined> {
  const url = restUrl(
    base,
    `/v3/organizations/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}`,
  );
  return quietFor(timeoutMs, "Devin's session lookup", async (signal) => {
    const res = await fetcher(url, { headers: { Authorization: `Bearer ${token}` }, signal });
    if (res.status === 401) throw new DevinAuthError("Devin refused the token (401)");
    // Not this member's to see (403), or not there (404): either way, not theirs.
    if (res.status === 403 || res.status === 404) return undefined;
    if (!res.ok) throw new DevinAcpError(`Devin's session lookup answered ${res.status}`);
    const body: unknown = await res.json();
    return isObject(body) && typeof body.user_id === "string" ? body.user_id : undefined;
  });
}

export interface ListedSession {
  sessionId: string;
  updatedAt?: string;
  /** The last real activity: unlike `updatedAt`, Devin's suspensions and web views leave it. */
  sortUpdatedAt?: string;
  creatorUserId?: string;
  orgId?: string;
  statusEnum?: string;
  repos: string[];
}

export interface Replay {
  updates: Json[];
  session: Json;
}

function listed(raw: unknown): ListedSession | undefined {
  if (!isObject(raw) || typeof raw.sessionId !== "string") return undefined;
  const m = meta(raw);
  const created = Array.isArray(m["cognition.ai/creationRepos"])
    ? m["cognition.ai/creationRepos"]
    : [];
  const entry: ListedSession = {
    sessionId: raw.sessionId,
    repos: [...created, m["cognition.ai/setupModeRepo"]].filter(
      (r): r is string => typeof r === "string" && r !== "",
    ),
  };
  const fields: [keyof ListedSession, unknown][] = [
    ["updatedAt", raw.updatedAt],
    ["sortUpdatedAt", m["cognition.ai/sortUpdatedAt"]],
    ["creatorUserId", m["cognition.ai/creatorUserId"]],
    ["orgId", m["cognition.ai/orgId"]],
    ["statusEnum", m["cognition.ai/statusEnum"]],
  ];
  for (const [key, value] of fields) {
    const text = str(value);
    if (text !== undefined) (entry as unknown as Json)[key] = text;
  }
  return entry;
}

export interface AcpClientOptions {
  url: string;
  token: string;
  signal: AbortSignal;
  socket?: SocketFactory;
  /** How long one request may go unanswered, or a replay send nothing (default 60 s). */
  timeoutMs?: number;
}

/** One connection. A replay's updates all arrive before its `session/resume` answer. */
export class AcpClient {
  private next = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: Json) => void; reject: (e: Error) => void }
  >();
  private gathering: Json[] | undefined;
  private replaying: string | undefined;
  /** Restarts the replay's timer: a long session streams for longer than one timeout. */
  private rearm: (() => void) | undefined;
  private closed: Error | undefined;

  private constructor(
    private readonly socket: AcpSocket,
    private readonly timeoutMs: number,
    private readonly signal: AbortSignal,
  ) {}

  static async connect(options: AcpClientOptions): Promise<AcpClient> {
    options.signal.throwIfAborted();
    const socket = (options.socket ?? bunSocket)(options.url, options.token);
    const timeoutMs = options.timeoutMs ?? 60_000;
    const client = new AcpClient(socket, timeoutMs, options.signal);
    options.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      let done = false;
      const settle = (error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal.removeEventListener("abort", onAbort);
        if (!error) return resolve();
        try {
          socket.close();
        } catch {
          // never opened
        }
        reject(error);
      };
      const refused = () =>
        settle(
          new DevinAcpError("Devin's ACP endpoint could not be reached, or refused the token"),
        );
      const onAbort = () => settle(options.signal.reason as Error);
      const timer = setTimeout(
        () => settle(new DevinAcpError(`Devin's ACP endpoint did not open within ${timeoutMs} ms`)),
        timeoutMs,
      );
      options.signal.addEventListener("abort", onAbort, { once: true });
      socket.addEventListener("open", () => settle());
      socket.addEventListener("error", refused);
      socket.addEventListener("close", refused);
    });
    socket.addEventListener("message", (event) => client.receive(event));
    socket.addEventListener("close", () =>
      client.fail(new DevinAcpError("Devin closed the ACP connection")),
    );
    options.signal.addEventListener("abort", () => client.close(), { once: true });
    try {
      const init = await client.request("initialize", {
        protocolVersion: 2,
        capabilities: {},
        info: { name: "seshi", version: "1" },
      });
      if (init.protocolVersion !== 2) {
        throw new DevinAcpError(
          `Devin's ACP endpoint speaks protocol ${String(init.protocolVersion)}, not 2`,
        );
      }
    } catch (err) {
      client.close();
      throw err;
    }
    return client;
  }

  /** False once either side closed the connection: every request then fails at once. */
  get open(): boolean {
    return this.closed === undefined;
  }

  async listSessions(filters: Json): Promise<ListedSession[]> {
    const out: ListedSession[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 500; page++) {
      const result = await this.request("session/list", {
        ...(cursor !== undefined ? { cursor } : {}),
        _meta: filters,
      });
      const sessions = Array.isArray(result.sessions) ? result.sessions : [];
      for (const raw of sessions) {
        const entry = listed(raw);
        if (entry) out.push(entry);
      }
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      if (cursor === undefined) return out;
    }
    throw new DevinAcpError("Devin's session list did not end after 500 pages");
  }

  /** A replay leaves a suspended session suspended and adds nothing to it. */
  async replay(sessionId: string): Promise<Replay> {
    this.gathering = [];
    this.replaying = sessionId;
    try {
      const session = await this.request(
        "session/resume",
        { sessionId, cwd: "/", replayFrom: { type: "start" } },
        true,
      );
      return { updates: this.gathering, session };
    } finally {
      this.gathering = undefined;
      this.replaying = undefined;
      this.rearm = undefined;
    }
  }

  /** Signed URLs for stored contents, in the keys' order. */
  async resourceUrls(
    sessionId: string,
    keys: readonly string[],
  ): Promise<{ url: string | undefined; headers: Record<string, string> }[]> {
    if (keys.length === 0) return [];
    const result = await this.request("_cognition.ai/resource/load", {
      s3_key_list: keys,
      session_id: sessionId,
    });
    const urls = Array.isArray(result.urls_list) ? result.urls_list : [];
    const headers = Array.isArray(result.headers_list) ? result.headers_list : [];
    return keys.map((_, i) => ({
      url: str(urls[i]),
      headers: isObject(headers[i])
        ? (Object.fromEntries(
            Object.entries(headers[i] as Json).filter(([, v]) => typeof v === "string"),
          ) as Record<string, string>)
        : {},
    }));
  }

  close(): void {
    this.fail(new DevinAcpError("the ACP connection was closed"));
    try {
      this.socket.close();
    } catch {
      // already closed
    }
  }

  /** `streaming`: the timer restarts with each update gathered, so it times silence. */
  private request(method: string, params: Json, streaming = false): Promise<Json> {
    if (this.closed) return Promise.reject(this.closed);
    this.signal.throwIfAborted();
    const id = this.next++;
    return new Promise<Json>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(
            new DevinTimeoutError(
              streaming
                ? `Devin sent nothing of ${method} for ${this.timeoutMs} ms`
                : `Devin did not answer ${method} within ${this.timeoutMs} ms`,
            ),
          );
        }, this.timeoutMs);
      };
      arm();
      if (streaming) this.rearm = arm;
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private receive(event: unknown): void {
    const data = isObject(event) ? event.data : undefined;
    let msg: unknown;
    try {
      msg = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!isObject(msg)) return;
    if (msg.method === undefined && typeof msg.id === "number") {
      const waiting = this.pending.get(msg.id);
      if (!waiting) return;
      this.pending.delete(msg.id);
      if (isObject(msg.error)) {
        const code = typeof msg.error.code === "number" ? msg.error.code : undefined;
        waiting.reject(
          new DevinAcpError(String(msg.error.message ?? "Devin answered an error"), code),
        );
      } else waiting.resolve(isObject(msg.result) ? msg.result : {});
      return;
    }
    if (msg.method === "session/update") {
      // Only the replayed session's: Devin may push another session's live updates meanwhile.
      const params = msg.params;
      if (
        this.gathering &&
        isObject(params) &&
        (params.sessionId === undefined || params.sessionId === this.replaying)
      ) {
        this.gathering.push(params);
        this.rearm?.();
      }
      return;
    }
    // A request from Devin: permissions are refused, anything else is not supported here.
    if (msg.id !== undefined) {
      const reply =
        msg.method === "session/request_permission"
          ? { result: { outcome: { outcome: "cancelled" } } }
          : { error: { code: -32601, message: "not supported by this client" } };
      this.socket.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...reply }));
    }
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = error;
    for (const waiting of this.pending.values()) waiting.reject(error);
    this.pending.clear();
  }
}
