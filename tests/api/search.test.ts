/** Search end to end (F10): sessions written through the API by several kinds of caller, the
 * indexer over the change feed, and `GET /v1/search` through `@seshi/client`, checking that
 * every caller finds exactly what it may read (F10.4) and that the instance's job keeps the
 * index current. */

import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type App, createApp } from "@seshi/api";
import { Auth } from "@seshi/auth";
import { HttpSeshi, ServerError } from "@seshi/client";
import type { Instance } from "@seshi/instance";
import { lanceIndex } from "@seshi/lance";
import type { SearchResults, Trace } from "@seshi/model";
import { StoreSeshi } from "@seshi/pipeline";
import { SearchService } from "@seshi/search";
import { FsStore } from "@seshi/store";
import { buildFormats } from "seshi/integrations";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testInstance } from "../tooling/instance";

const FORMATS = buildFormats();
const line = (record: Record<string, unknown>) => `${JSON.stringify(record)}\n`;
const ts = "2026-11-01T10:00:00Z";
function log(prompt: string, when = ts): string {
  return (
    line({ role: "meta", source: "trajectory" }) +
    line({ role: "user", content: `${prompt} ${"context ".repeat(260)}`, timestamp: when }) +
    line({ role: "assistant", content: "on it", timestamp: when })
  );
}

let dir: string;
let store: FsStore;
let auth: Auth;
let instance: Instance;
let app: App;
let orgKey: string;
let adminToken: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "seshi-search-api-"));
  store = new FsStore(join(dir, "bucket"));
  auth = new Auth(
    {
      staticTokens: [],
      orgKey: true,
      admins: [],
      aliases: { "old-alice": "alice" },
      sessionKeys: { k1: "k".repeat(32) },
    },
    { store, deployment: "test" },
  );
  instance = testInstance({ store, storage: { url: store.url }, auth });
  app = createApp(instance);
  const init = await auth.initAdmin({ owner: "ops" });
  orgKey = init.org_key?.token as string;
  adminToken = init.admin?.token as string;
});

afterEach(async () => {
  await instance.close();
  rmSync(dir, { recursive: true, force: true });
});

function client(token: string, user?: string): HttpSeshi {
  return new HttpSeshi({
    server: "http://seshi.test",
    token,
    ...(user ? { user } : {}),
    fetch: (url, init) => app.fetch(new Request(url, init)),
  });
}

const ids = (r: SearchResults) => r.results.map((x) => `${x.owner}/${x.session_id}`).sort();

async function seed(): Promise<void> {
  const alice = client(orgKey, "alice");
  const bob = client(orgKey, "bob");
  await alice.ingest({
    format: "trajectory",
    session_id: "pay",
    transcript: log("deploy the payments service"),
    repo: "github.com/acme/payments",
    branch: "main",
    labels: { "dosu.project": "github.com/acme/payments", team: "platform" },
  });
  await alice.ingest({
    format: "trajectory",
    session_id: "rot",
    transcript: log("deploy the secret rotation", "2026-10-01T10:00:00Z"),
    visibility: "owner",
  });
  await bob.ingest({
    format: "trajectory",
    session_id: "docs",
    transcript: log("deploy the docs site"),
    repo: "github.com/acme/docs",
    labels: { team: "platform" },
  });
  // Written under alice's old owner id, which [auth.owner_aliases] folds into hers (X5.8).
  await new StoreSeshi({ store, owner: "old-alice", formats: FORMATS }).ingest({
    format: "trajectory",
    session_id: "legacy",
    transcript: log("deploy the legacy cron"),
    visibility: "owner",
  });
  await instance.search?.catchUp();
}

describe("GET /v1/search (F10)", () => {
  it("finds for each caller exactly what it may read (F10.4)", async () => {
    await seed();
    expect(ids(await client(orgKey, "alice").search({ q: "deploy" }))).toEqual([
      "alice/pay",
      "alice/rot",
      "bob/docs",
      "old-alice/legacy",
    ]);
    expect(ids(await client(orgKey, "bob").search({ q: "deploy" }))).toEqual([
      "alice/pay",
      "bob/docs",
    ]);
    expect(ids(await client(orgKey, "carol").search({ q: "secret OR legacy" }))).toEqual([]);
    expect((await client(adminToken).search({ q: "deploy" })).total).toBe(4);
    const service = await auth.issue(
      { kind: "service", service: "sync", scopes: ["sessions:read", "search"] },
      await auth.authenticate(adminToken),
    );
    expect(ids(await client(service.token).search({ q: "deploy" }))).toHaveLength(4);
    // Asking for someone's sessions narrows what the caller may see; it never widens it.
    expect(ids(await client(orgKey, "bob").search({ q: "deploy", owner: "alice" }))).toEqual([
      "alice/pay",
    ]);
  });

  it("lets a credential without the search scope search only its own sessions (X5.10)", async () => {
    await seed();
    const issuer = await auth.authenticate(adminToken);
    const device = await auth.issue({ kind: "device", owner: "alice" }, issuer);
    const alice = client(device.token);
    // Its own, private ones and those under its old owner id too; never bob's shared one.
    expect(ids(await alice.search({ q: "deploy" }))).toEqual([
      "alice/pay",
      "alice/rot",
      "old-alice/legacy",
    ]);
    expect(ids(await alice.search({ q: "deploy", owner: "old-alice" }))).toEqual([
      "alice/pay",
      "alice/rot",
      "old-alice/legacy",
    ]);
    // A malformed owner is a bad query, as for any caller, before it is anyone's.
    await expect(alice.search({ q: "deploy", owner: "a/b" })).rejects.toThrow(
      "owner is not an owner id",
    );
    await expect(alice.search({ q: "deploy", owner: "bob" })).rejects.toThrow(
      "this credential reads only its own sessions: another owner's need the search scope",
    );
    // A service that only writes is a service, yet finds nothing but what it wrote.
    const writer = await auth.issue(
      { kind: "service", service: "otlp", scopes: ["sessions:write"] },
      issuer,
    );
    expect(ids(await client(writer.token).search({ q: "deploy" }))).toEqual([]);
  });

  it("filters by owner (aliases folded), repo, agent, branch, source and time", async () => {
    await seed();
    const admin = client(adminToken);
    expect(ids(await admin.search({ q: "deploy", owner: "alice" }))).toEqual([
      "alice/pay",
      "alice/rot",
      "old-alice/legacy",
    ]);
    expect(ids(await admin.search({ q: "deploy", repo: "payments" }))).toEqual(["alice/pay"]);
    expect(ids(await admin.search({ q: "deploy", branch: "main" }))).toEqual(["alice/pay"]);
    expect(ids(await admin.search({ q: "deploy", agent: "claude-code" }))).toEqual([]);
    expect((await admin.search({ q: "deploy", agent: "trajectory" })).total).toBe(4);
    expect((await admin.search({ q: "deploy", source: "upload" })).total).toBe(4);
    expect(ids(await admin.search({ q: "deploy", until: "2026-10-15T00:00:00Z" }))).toEqual([
      "alice/rot",
    ]);
    const page = await admin.search({ q: "deploy", limit: 3, matches: 1, sort: "recent" });
    expect(page.results).toHaveLength(3);
    expect(page.cursor).toBe("3");
    expect(page.results.every((r) => r.matches.length === 1)).toBe(true);
    const rest = await admin.search({ q: "deploy", limit: 3, cursor: page.cursor });
    expect(rest.results).toHaveLength(1);
  });

  it("records and filters by where a session ran and with what (repo, harness, model)", async () => {
    const alice = client(orgKey, "alice");
    await alice.ingest({
      format: "trajectory",
      session_id: "api",
      transcript: log("deploy the api").replace(
        '{"role":"meta","source":"trajectory"}',
        '{"role":"meta","source":"trajectory","model":"gpt-9"}',
      ),
      project: "api",
      repo: "github.com/acme/api",
      commit: "a".repeat(40),
      path_in_repo: "services/api",
      client: "seshi/0.15.0 linux-x64",
    });
    await alice.ingest({
      format: "trajectory",
      session_id: "web",
      transcript: log("deploy the web app"),
      project: "web",
      repo: "gitlab.com/acme/web",
      model: "hinted-model",
    });
    await instance.search?.catchUp();
    const admin = client(adminToken);
    expect(ids(await admin.search({ q: "deploy", repo: "acme/api" }))).toEqual(["alice/api"]);
    expect(ids(await admin.search({ q: "deploy", repo: "gitlab.com/acme/web" }))).toEqual([
      "alice/web",
    ]);
    expect(ids(await admin.search({ q: "deploy", model: "gpt-9" }))).toEqual(["alice/api"]);
    expect(ids(await admin.search({ q: "deploy", model: "hinted-model" }))).toEqual(["alice/web"]);
    expect((await admin.search({ q: "deploy", harness: "trajectory" })).total).toBe(2);
    expect((await admin.search({ q: "deploy", harness: "codex" })).total).toBe(0);
    const [hit] = (await admin.search({ q: "deploy", repo: "api" })).results;
    expect(hit).toMatchObject({
      project: "api",
      repo: "github.com/acme/api",
      harness: "trajectory",
      models: ["gpt-9"],
    });
    const session = await admin.getSession("trajectory", "api", { owner: "alice" });
    expect(session).toMatchObject({ repo: "github.com/acme/api", models: ["gpt-9"] });
    const trace = await admin.getTrace("trajectory", "api", undefined, undefined, {
      owner: "alice",
    });
    expect((trace as Trace | null)?.metadata).toMatchObject({
      commit: "a".repeat(40),
      path_in_repo: "services/api",
      client: "seshi/0.15.0 linux-x64",
    });
    // A repo with credentials never reaches the store; the session does.
    await alice.ingest({
      format: "trajectory",
      session_id: "leak",
      transcript: log("deploy the leak"),
      repo: "user:ghp_token@github.com/acme/api",
    });
    const leak = await admin.getSession("trajectory", "leak", { owner: "alice" });
    expect(leak?.status).toBe("stored");
    expect(leak).not.toHaveProperty("repo");
  });

  it("filters by labels (label=key=value, repeatable), and returns them", async () => {
    await seed();
    const admin = client(adminToken);
    expect(ids(await admin.search({ q: "deploy", labels: { team: "platform" } }))).toEqual([
      "alice/pay",
      "bob/docs",
    ]);
    const both = await admin.search({
      q: "deploy",
      labels: { team: "platform", "dosu.project": "github.com/acme/payments" },
    });
    expect(ids(both)).toEqual(["alice/pay"]);
    expect(both.results[0]?.labels).toEqual({
      "dosu.project": "github.com/acme/payments",
      team: "platform",
    });
    const raw = async (query: string) =>
      app.fetch(
        new Request(`http://seshi.test/v1/search?q=deploy&${query}`, {
          headers: { authorization: `Bearer ${adminToken}` },
        }),
      );
    const direct = await raw("label=team%3Dplatform&label=dosu.project%3Dgithub.com%2Facme%2Fdocs");
    expect(ids((await direct.json()) as SearchResults)).toEqual([]);
    for (const [query, why] of [
      ["label=team", "label: 'team' is not key=value"],
      ["label=Team%3Dx", "label key 'Team'"],
      ["label=team%3Da&label=team%3Db", "label: team is given twice"],
    ] as const) {
      const res = await raw(query);
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain(why);
    }
  });

  it("searches only the roles asked for (role=a,b)", async () => {
    await seed();
    const admin = client(adminToken);
    const all = ids(await admin.search({ q: "deploy" }));
    expect(all.length).toBeGreaterThan(0);
    expect(ids(await admin.search({ q: "deploy", role: ["user", "tool_result"] }))).toEqual(all);
    expect(ids(await admin.search({ q: "deploy", role: ["assistant"] }))).toEqual([]);
    expect(ids(await admin.search({ q: "on", role: ["assistant"] }))).toEqual(all);
    const res = await app.fetch(
      new Request("http://seshi.test/v1/search?q=deploy&role=user,tool_output", {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("role must be one or more of");
  });

  it("points each match at its trace and event, with a snippet", async () => {
    await seed();
    const alice = client(orgKey, "alice");
    const [hit] = (await alice.search({ q: '"payments service"' })).results;
    const match = hit?.matches[0];
    if (!match) throw new Error("no match");
    expect(match).toMatchObject({ role: "user", event_index: 0, seq: 0 });
    const trace = await alice.getTrace("trajectory", "pay", match.content_hash);
    const event = (trace as { events: { index: number; text: string }[] }).events[
      match.event_index
    ];
    expect(event?.text).toContain("deploy the payments service");
    const [start, end] = match.highlights[0] as [number, number];
    // A phrase is one match.
    expect(match.snippet.slice(start, end)).toBe("payments service");
  });

  it("hides a session made private or deleted at once, before the indexer runs", async () => {
    await seed();
    const bob = client(orgKey, "bob");
    expect(ids(await bob.search({ q: "payments" }))).toEqual(["alice/pay"]);
    const changed = await app.fetch(
      new Request("http://seshi.test/v1/sessions/trajectory/pay", {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${orgKey}`,
          "x-seshi-user": "alice",
          "content-type": "application/json",
        },
        body: JSON.stringify({ visibility: "owner" }),
      }),
    );
    expect(changed.status).toBe(200);
    expect(ids(await bob.search({ q: "payments" }))).toEqual([]);
    expect(await client(adminToken).tombstone("trajectory", "docs")).toBeNull();
    const removed = await app.fetch(
      new Request("http://seshi.test/v1/sessions/trajectory/docs?owner=bob", {
        method: "DELETE",
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(removed.status).toBe(200);
    expect(ids(await bob.search({ q: "docs" }))).toEqual([]);
    // Once the indexer has read those entries, the index agrees.
    await instance.search?.run();
    expect((await bob.search({ q: "payments" })).total).toBe(0);
    expect((await client(adminToken).search({ q: "docs" })).total).toBe(0);
  });

  it("answers 503 with Retry-After until the index has caught up, and 400 for a bad query", async () => {
    const waiting = await app.fetch(
      new Request("http://seshi.test/v1/search?q=x", {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(waiting.status).toBe(503);
    expect(waiting.headers.get("retry-after")).toBe("5");
    await expect(client(adminToken).search({ q: "x" })).rejects.toMatchObject({
      status: 503,
      code: "index_building",
    });
    await instance.search?.catchUp();
    const bad = client(adminToken).search({ q: '"" --' });
    await expect(bad).rejects.toBeInstanceOf(ServerError);
    await expect(bad).rejects.toMatchObject({ status: 400, code: "bad_query" });
  });

  it("holds a search sent while the index builds for search.ready_wait, and answers once it has caught up", async () => {
    await client(orgKey, "alice").ingest({
      format: "trajectory",
      session_id: "pay",
      transcript: log("payment retries"),
    });
    const building = testInstance({
      store,
      storage: { url: store.url },
      auth,
      config: '[search]\nready_wait = "10s"\n',
    });
    const buildingApp = createApp(building);
    const request = (signal?: AbortSignal) =>
      buildingApp.fetch(
        new Request("http://seshi.test/v1/search?q=payment", {
          headers: { authorization: `Bearer ${adminToken}` },
          ...(signal ? { signal } : {}),
        }),
      );
    try {
      const held = request();
      await new Promise((resolve) => setTimeout(resolve, 50));
      await building.search?.catchUp();
      const answered = await held;
      expect(answered.status).toBe(200);
      expect(await answered.json()).toMatchObject({ total: 1 });
    } finally {
      await building.close();
    }

    // A client that goes away stops the wait: it gets the 503 at once, not after ten seconds.
    const again = testInstance({
      store,
      storage: { url: store.url },
      auth,
      config: '[search]\nready_wait = "10s"\n',
    });
    try {
      const gone = new AbortController();
      const started = Date.now();
      const abandoned = createApp(again).fetch(
        new Request("http://seshi.test/v1/search?q=payment", {
          headers: { authorization: `Bearer ${adminToken}` },
          signal: gone.signal,
        }),
      );
      setTimeout(() => gone.abort(), 50);
      expect((await abandoned).status).toBe(503);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      await again.close();
    }
  });

  it("says when search is turned off", async () => {
    const off = createApp(
      testInstance({
        store,
        storage: { url: store.url },
        auth,
        config: "[search]\nenabled = false",
      }),
    );
    const response = await off.fetch(
      new Request("http://seshi.test/v1/search?q=x", {
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    );
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "search_disabled" } });
  });
});

describe("GET /readyz", () => {
  const EVENTS = ["user", "assistant"] as const;
  /** `/readyz` on an API instance over `search`, as a kubelet asks: no credential. */
  async function readyz(search: SearchService): Promise<Response> {
    const probed = testInstance({ store, storage: { url: store.url }, auth, search });
    try {
      return await createApp(probed).fetch(new Request("http://seshi.test/readyz"));
    } finally {
      await probed.close();
    }
  }

  it("answers 503 index_unavailable for an index file it cannot open", async () => {
    const path = join(dir, "damaged.sqlite");
    writeFileSync(path, "not a SQLite database, and longer than its 100-byte header ".repeat(4));
    const search = new SearchService({
      store,
      deployment: "test",
      settings: { events: EVENTS, path },
    });
    const res = await readyz(search);
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.json()).toMatchObject({ ok: false, reason: "index_unavailable" });
  });

  it("answers 503 index_unavailable once a table of the live LanceDB generation is gone", async () => {
    await client(orgKey, "alice").ingest({
      format: "trajectory",
      session_id: "pay",
      transcript: log("payment retries"),
    });
    const uri = join(dir, "lance");
    const lance = (readOnly: boolean) =>
      new SearchService({
        store,
        deployment: "test",
        settings: { events: EVENTS },
        open: lanceIndex({ uri, readConsistency: 0 }),
        shared: true,
        readOnly,
      });
    const writer = lance(false);
    await writer.catchUp();
    await writer.close();
    expect((await readyz(lance(true))).status).toBe(200);

    const live = readdirSync(uri).find((f) => !f.endsWith(".lance")) as string;
    rmSync(join(uri, live, "events.lance"), { recursive: true, force: true });
    const res = await readyz(lance(true));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, reason: "index_unavailable" });
  });
});

describe("the indexer job (F10.2, X7)", () => {
  it("runs on an api instance and keeps the index current", async () => {
    const live = testInstance({
      store,
      storage: { url: store.url },
      auth,
      config: "[search]\ninterval = 30\n",
      roles: ["api"],
    });
    const liveApp = createApp(live);
    const alice = new HttpSeshi({
      server: "http://seshi.test",
      token: orgKey,
      user: "alice",
      fetch: (url, init) => liveApp.fetch(new Request(url, init)),
    });
    live.start();
    try {
      const until = async (q: string, n: number) => {
        for (let i = 0; i < 200; i++) {
          try {
            if ((await alice.search({ q })).total === n) return;
          } catch (err) {
            if (!(err instanceof ServerError && err.status === 503)) throw err;
          }
          await Bun.sleep(20);
        }
        throw new Error(`never found ${n} for ${q}: ${JSON.stringify((await live.status()).jobs)}`);
      };
      await alice.ingest({
        format: "trajectory",
        session_id: "j1",
        transcript: log("zebra crossing"),
      });
      await until("zebra", 1);
      await alice.ingest({
        format: "trajectory",
        session_id: "j2",
        transcript: log("zebra stripes"),
      });
      await until("zebra", 2);
      const status = await live.status();
      const job = status.jobs.find((j) => j.name === "search-index");
      expect(job?.backlog).toMatchObject({ ready: 1, sessions: 2 });
      expect(job?.last?.last_outcome).toBe("ok");
    } finally {
      await live.close();
    }
  });

  it("is not on a worker-only instance, nor in local mode", () => {
    const names = (roles: ("api" | "worker")[]) =>
      testInstance({ store, storage: { url: store.url }, auth, roles })
        .jobs.list()
        .map((j) => j.name);
    expect(names(["worker"])).not.toContain("search-index");
    expect(names([])).not.toContain("search-index");
    expect(names(["api", "worker"])).toContain("search-index");
  });
});
