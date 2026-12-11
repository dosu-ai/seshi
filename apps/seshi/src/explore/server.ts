import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { EventRole } from "@seshi/model";
import { checkInsightFilter, type InsightFilter } from "@seshi/search";
import type { ExploreApi } from "./api";
import type { Assets } from "./assets";
import type { BrowseApi } from "./browse";
import type { InsightsApi } from "./insights";
import { INSIGHT_DAYS, type RowFilter } from "./types";

export const TOKEN_HEADER = "x-seshi-token";
const cookieNameForPort = (port: number) => `seshi_explore_${port}`;
const pageCookieSecret = (token: string, port: number) =>
  createHash("sha256").update(`explore-page:${port}:${token}`, "utf8").digest("base64url");

export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "font-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": CSP,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
};

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

export function sameToken(given: string | null | undefined, token: string): boolean {
  if (typeof given !== "string") return false;
  return timingSafeEqual(digest(given), digest(token));
}

export function withToken(html: string, token: string): string {
  return html.replace(
    /\b(src|href)="(\/(?!\/)[^"?#]*)"/g,
    (_, attr: string, path: string) => `${attr}="${path}?token=${encodeURIComponent(token)}"`,
  );
}

function respond(body: BodyInit | null, status: number, type?: string, extra = {}): Response {
  return new Response(body, {
    status,
    headers: { ...HEADERS, ...(type ? { "content-type": type } : {}), ...extra },
  });
}

const text = (status: number, message: string, extra = {}) =>
  respond(`${message}\n`, status, "text/plain; charset=utf-8", extra);

const json = (status: number, value: unknown) =>
  respond(JSON.stringify(value), status, "application/json; charset=utf-8");

export type ExploreHandler = Pick<ExploreApi, "list" | "detail" | "records">;
export type InsightsHandler = Pick<InsightsApi, "insights">;
export type BrowseHandler = Pick<BrowseApi, "list" | "events">;

export interface ExploreServerOptions {
  api: ExploreHandler;
  /** The Insights page's data; without it `/api/insights` is not found. */
  insights?: InsightsHandler;
  browse?: BrowseHandler;
  assets: Assets;
  port?: number;
  token?: string;
}

export interface ExploreServer {
  port: number;
  token: string;
  url: string;
  stop(): Promise<void>;
}

const FILTERS: ReadonlySet<string> = new Set(["all", "mismatch", "redacted", "local", "stored"]);

function int(value: string | null): number | undefined {
  if (value === null || !/^\d{1,9}$/.test(value)) return undefined;
  return Number(value);
}

function refuseForeignHost(request: Request, allowed: readonly string[]): Response | undefined {
  const host = request.headers.get("host");
  if (!host || !allowed.includes(host.toLowerCase())) {
    return text(403, "seshi explore: this server answers only http://127.0.0.1 on its port");
  }
  return undefined;
}

function refuseCrossOrigin(request: Request, allowed: readonly string[]): Response | undefined {
  const origin = request.headers.get("origin");
  if (origin !== null && !allowed.some((h) => origin.toLowerCase() === `http://${h}`)) {
    return text(403, "seshi explore: cross-origin requests are refused");
  }
  return undefined;
}

function cookieToken(request: Request, cookieName: string): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === cookieName) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export function exploreHandler(
  options: {
    api: ExploreHandler;
    insights?: InsightsHandler;
    browse?: BrowseHandler;
    assets: Assets;
    token: string;
  },
  port: () => number,
): (request: Request) => Promise<Response> {
  const { api, insights, browse, assets, token } = options;
  return async (request) => {
    const p = port();
    const allowed = [`127.0.0.1:${p}`, `localhost:${p}`];
    const refused = refuseForeignHost(request, allowed) ?? refuseCrossOrigin(request, allowed);
    if (refused) return refused;
    if (request.method !== "GET") {
      return text(405, "seshi explore is read-only: GET only", { allow: "GET" });
    }
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith("/api/")) {
      if (!sameToken(request.headers.get(TOKEN_HEADER), token)) {
        return json(401, { error: "unauthorized", message: "the token is missing or wrong" });
      }
      try {
        if (path === "/api/insights") return await insightsRoute(insights, url.searchParams);
        if (path === "/api/browse") return await browseRoute(browse, url.searchParams);
        if (path.startsWith("/api/archive/")) {
          return await archiveRoute(browse, path, url.searchParams);
        }
        return await route(api, path, url.searchParams);
      } catch (err) {
        return json(500, {
          error: "internal",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const cookieName = cookieNameForPort(p);
    const cookieSecret = pageCookieSecret(token, p);
    const queryTok = url.searchParams.get("token");
    const validQuery = sameToken(queryTok, token);
    const validCookie = !validQuery && sameToken(cookieToken(request, cookieName), cookieSecret);
    if (!validQuery && !validCookie) {
      return text(
        401,
        "seshi explore: open the address `seshi explore` printed; it carries the token",
      );
    }
    const cookieExtra = validQuery
      ? {
          "set-cookie": `${cookieName}=${encodeURIComponent(cookieSecret)}; HttpOnly; SameSite=Strict; Path=/`,
        }
      : {};
    if (path === "/" || path === "/index.html" || path === "/explore" || path === "/explore/") {
      const html = validQuery ? withToken(assets.index, token) : assets.index;
      return respond(html, 200, "text/html; charset=utf-8", cookieExtra);
    }
    const assetPath = path.startsWith("/explore/") ? path.slice("/explore".length) : path;
    const file = assets.files.get(assetPath);
    if (file) return respond(file.body, 200, file.type);
    return text(404, "not found");
  };
}

async function route(api: ExploreHandler, path: string, query: URLSearchParams) {
  const parts = path.slice("/api/".length).split("/");
  if (parts[0] !== "sessions") return json(404, { error: "not_found" });
  if (parts.length === 1) return json(200, api.list({ refresh: query.get("refresh") === "1" }));
  let agent: string;
  let id: string;
  try {
    agent = decodeURIComponent(parts[1] ?? "");
    id = decodeURIComponent(parts[2] ?? "");
  } catch {
    return json(400, { error: "bad_request", message: "a malformed session path" });
  }
  if (!agent || !id) return json(404, { error: "not_found" });
  const fresh = query.get("fresh") === "1";
  if (parts.length === 3) {
    const detail = await api.detail(agent, id, { fresh });
    return detail ? json(200, detail) : json(404, notSeen(agent, id));
  }
  if (parts.length === 4 && parts[3] === "records") {
    const filter = query.get("filter") ?? "all";
    if (!FILTERS.has(filter)) return json(400, { error: "bad_request", message: "unknown filter" });
    const offset = int(query.get("offset"));
    const limit = int(query.get("limit"));
    const view = await api.records(agent, id, {
      filter: filter as RowFilter,
      fresh,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return view ? json(200, view) : json(404, notSeen(agent, id));
  }
  return json(404, { error: "not_found" });
}

async function insightsRoute(insights: InsightsHandler | undefined, query: URLSearchParams) {
  if (!insights) return json(404, { error: "not_found" });
  const days = Number(query.get("days") ?? "30");
  if (!(INSIGHT_DAYS as readonly number[]).includes(days)) {
    return json(400, {
      error: "bad_request",
      message: `days is one of ${INSIGHT_DAYS.join(", ")}`,
    });
  }
  const filter: InsightFilter = { days };
  for (const name of ["agent", "repo"] as const) {
    const value = query.get(name);
    if (value) filter[name] = value;
  }
  try {
    checkInsightFilter(filter);
  } catch (err) {
    return json(400, { error: "bad_request", message: (err as Error).message });
  }
  return json(200, await insights.insights(filter));
}

async function browseRoute(browse: BrowseHandler | undefined, query: URLSearchParams) {
  if (!browse) return json(404, { error: "not_found" });
  const limit = int(query.get("limit"));
  const q = query.get("q") ?? undefined;
  const agent = query.get("agent") ?? undefined;
  const repo = query.get("repo") ?? undefined;
  const since = query.get("since") ?? undefined;
  const after = query.get("after") ?? undefined;
  return json(
    200,
    await browse.list({
      ...(q ? { q } : {}),
      ...(agent ? { agent } : {}),
      ...(repo ? { repo } : {}),
      ...(since ? { since } : {}),
      ...(after ? { after } : {}),
      ...(limit !== undefined ? { limit } : {}),
    }),
  );
}

const VALID_ROLES: ReadonlySet<string> = new Set([
  "user",
  "assistant",
  "reasoning",
  "tool_call",
  "tool_result",
  "system",
]);

async function archiveRoute(
  browse: BrowseHandler | undefined,
  path: string,
  query: URLSearchParams,
) {
  if (!browse) return json(404, { error: "not_found" });
  const parts = path.slice("/api/archive/".length).split("/");
  if (parts.length !== 4 || parts[3] !== "events") return json(404, { error: "not_found" });
  const kind = parts[0];
  let first: string;
  let second: string;
  try {
    first = decodeURIComponent(parts[1] ?? "");
    second = decodeURIComponent(parts[2] ?? "");
  } catch {
    return json(400, { error: "bad_request", message: "malformed archive session path" });
  }
  if (!first || !second) return json(404, { error: "not_found" });
  const from = int(query.get("from"));
  const to = int(query.get("to"));
  const rolesRaw = query.get("roles");
  let roles: EventRole[] | undefined;
  if (rolesRaw) {
    roles = rolesRaw
      .split(",")
      .map((r) => r.trim())
      .filter((r) => VALID_ROLES.has(r)) as EventRole[];
  }
  const ref =
    kind === "o"
      ? { owner: first, archiveId: second }
      : kind === "s"
        ? {
            format: first,
            sessionId: second,
            ...(query.get("owner") ? { owner: query.get("owner") as string } : {}),
          }
        : undefined;
  if (!ref) return json(404, { error: "not_found" });
  const events = await browse.events(ref, {
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(roles && roles.length > 0 ? { roles } : {}),
  });
  return events
    ? json(200, events)
    : json(404, { error: "not_found", message: `session ${first}/${second} not found` });
}

const notSeen = (agent: string, id: string) => ({
  error: "not_found",
  message: `this machine has not seen ${agent} session ${id}`,
});

export function startExploreServer(options: ExploreServerOptions): ExploreServer {
  const token = options.token ?? newToken();
  let port = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    development: false,
    reusePort: false,
    fetch: exploreHandler(
      {
        api: options.api,
        ...(options.insights ? { insights: options.insights } : {}),
        ...(options.browse ? { browse: options.browse } : {}),
        assets: options.assets,
        token,
      },
      () => port,
    ),
    error: () => text(500, "seshi explore: internal error"),
  });
  port = server.port as number;
  return {
    port,
    token,
    url: `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    async stop() {
      await server.stop(true);
    },
  };
}
