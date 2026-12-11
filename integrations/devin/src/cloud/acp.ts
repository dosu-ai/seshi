/** Devin Cloud through Devin's ACP endpoint (`wss://api.devin.ai/acp/live`, ACP v2 over a
 * WebSocket, a personal access token), and the one REST call the source needs (`/v3/self`).
 * Devin calls the endpoint unstable; `_cognition.ai/resource/load` is Devin's own extension,
 * which its web app uses to read a command's full output and an edited file. */

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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
    /** The JSON-RPC error code, when Devin answered with one. */
    readonly code?: number,
  ) {
    super(message);
    this.name = "DevinAcpError";
  }
}

/** A refused token (401, 403): it fails the poll, as a refused key does for other sources. */
export class DevinAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DevinAuthError";
  }
}

/** Who the token is (`GET /v3/self`, principal type `pat_user`). */
export interface DevinSelf {
  user_id: string;
  user_name?: string;
}

/** The base URL's ACP WebSocket: `https://api.devin.ai` gives `wss://api.devin.ai/acp/live`. */
export function acpUrl(base: string): string {
  const url = new URL(base);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/acp/live`;
  return url.toString();
}

/** The token's user, from Devin's REST API. Anything but a member's personal access token is
 * refused: the source reads the sessions that member started. */
export async function devinSelf(
  base: string,
  token: string,
  fetcher: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<DevinSelf> {
  const res = await fetcher(`${base.replace(/\/+$/, "")}/v3/self`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401 || res.status === 403) {
    throw new DevinAuthError(`Devin refused the token (${res.status})`);
  }
  if (!res.ok) throw new DevinAcpError(`Devin's /v3/self answered ${res.status}`);
  const body: unknown = await res.json();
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

/** Who started a session (`GET /v3/organizations/{org}/sessions/{id}`'s `user_id`): asked
 * before the source reads a session it has not listed as the member's. Undefined when Devin has
 * no such session in the organization. */
export async function devinSessionOwner(
  base: string,
  token: string,
  orgId: string,
  sessionId: string,
  fetcher: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<string | undefined> {
  const url = `${base.replace(/\/+$/, "")}/v3/organizations/${encodeURIComponent(orgId)}/sessions/${encodeURIComponent(sessionId)}`;
  const res = await fetcher(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new DevinAuthError("Devin refused the token (401)");
  // Not this member's to see (403), or not there (404): either way, not theirs.
  if (res.status === 403 || res.status === 404) return undefined;
  if (!res.ok) throw new DevinAcpError(`Devin's session lookup answered ${res.status}`);
  const body: unknown = await res.json();
  return isObject(body) && typeof body.user_id === "string" ? body.user_id : undefined;
}

/** One entry of `session/list`, with the `_meta` fields the source reads. */
export interface ListedSession {
  sessionId: string;
  updatedAt?: string;
  /** The last real activity: unlike `updatedAt`, Devin's suspensions and web views leave it. */
  sortUpdatedAt?: string;
  creatorUserId?: string;
  orgId?: string;
  statusEnum?: string;
  /** The repositories the listing names: those it was created on, and the one set up. */
  repos: string[];
}

/** A session's history, replayed from its start, and the `session/resume` answer. */
export interface Replay {
  updates: Json[];
  session: Json;
}

const meta = (v: Json): Json => (isObject(v._meta) ? v._meta : {});
const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);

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
  /** How long one request may go unanswered (default 60 s). */
  timeoutMs?: number;
}

/** One connection: requests are answered in turn; a replay's updates are gathered until its
 * `session/resume` is answered, which Devin sends after the last of them. */
export class AcpClient {
  private next = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: Json) => void; reject: (e: Error) => void }
  >();
  private gathering: Json[] | undefined;
  private replaying: string | undefined;
  private closed: Error | undefined;

  private constructor(
    private readonly socket: AcpSocket,
    private readonly timeoutMs: number,
    private readonly signal: AbortSignal,
  ) {}

  static async connect(options: AcpClientOptions): Promise<AcpClient> {
    options.signal.throwIfAborted();
    const socket = (options.socket ?? bunSocket)(options.url, options.token);
    const client = new AcpClient(socket, options.timeoutMs ?? 60_000, options.signal);
    options.signal.throwIfAborted();
    const timeoutMs = options.timeoutMs ?? 60_000;
    // Opened, or given up on: an error, a close, the run's end, or no answer in time.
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
    const init = await client.request("initialize", {
      protocolVersion: 2,
      capabilities: {},
      info: { name: "seshi", version: "1" },
    });
    if (init.protocolVersion !== 2) {
      client.close();
      throw new DevinAcpError(
        `Devin's ACP endpoint speaks protocol ${String(init.protocolVersion)}, not 2`,
      );
    }
    return client;
  }

  /** Every session `filters` names, page after page. */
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

  /** The session's whole history (`replayFrom: start`). Replays leave a suspended session
   * suspended and add nothing to it. */
  async replay(sessionId: string): Promise<Replay> {
    this.gathering = [];
    this.replaying = sessionId;
    try {
      const session = await this.request("session/resume", {
        sessionId,
        cwd: "/",
        replayFrom: { type: "start" },
      });
      return { updates: this.gathering, session };
    } finally {
      this.gathering = undefined;
      this.replaying = undefined;
    }
  }

  /** Signed URLs for stored contents (`_cognition.ai/resource/load`), one per key, in order:
   * undefined where Devin gave none. */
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

  private request(method: string, params: Json): Promise<Json> {
    if (this.closed) return Promise.reject(this.closed);
    this.signal.throwIfAborted();
    const id = this.next++;
    return new Promise<Json>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DevinAcpError(`Devin did not answer ${method} within ${this.timeoutMs} ms`));
      }, this.timeoutMs);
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
